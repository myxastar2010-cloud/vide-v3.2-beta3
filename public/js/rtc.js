'use strict';

/*
 * WebRTC mesh: голос, камеры и трансляция экрана.
 * На каждую пару участников — один RTCPeerConnection («perfect
 * negotiation»). У каждой роли (mic / cam / screen / screenAudio) свой
 * выделенный односторонний транзивер; принимающая сторона определяет роль
 * пришедшей дорожки по карте mid -> label, которая шлётся вместе с SDP.
 *
 * Звук участников играет через обычные <audio>-элементы (в видимом, не
 * display:none, контейнере) — это надёжно работает на iOS/Android.
 * Звук демонстрации — через отдельный <audio> в app.js. WebAudio тут —
 * только для индикации речи и усиления громкости свыше 100%.
 */

const RTC = (() => {
  // iOS особенный: WebAudio для УДАЛЁННЫХ потоков молчит, а element.volume
  // игнорируется. Поэтому усиление >100% и громкую связь там не применяем —
  // только базовое воспроизведение через сам <audio> (вкл/выкл).
  const IS_IOS = /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

  // целевой джиттер-буфер приёма демки (мс): сглаживает рывки сети без
  // ощутимого «лага» для фильма; одинаков для видео и звука → синхрон A/V
  const SCREEN_JITTER_MS = 200;

  // Несколько STUN от разных провайдеров: Google иногда придушен в части
  // сетей (в т.ч. РФ), Cloudflare/Twilio обычно доступны — берётся первый
  // ответивший, поэтому разнообразие повышает шанс пробить NAT без VPN.
  let iceServers = [{ urls: [
    'stun:stun.l.google.com:19302',
    'stun:stun.cloudflare.com:3478',
  ] }];
  // Единая конфигурация соединений: max-bundle сводит всё медиа на один
  // транспорт (меньше ICE-проверок и портов → быстрее и надёжнее связь,
  // особенно за строгим NAT); пул кандидатов гасит задержку на старте.
  function rtcConfig() {
    return { iceServers, iceCandidatePoolSize: 4, bundlePolicy: 'max-bundle', rtcpMuxPolicy: 'require' };
  }
  // Гонка: соединения могут создаться раньше ответа /ice (тогда без TURN).
  // Поэтому при получении конфигурации применяем её ко ВСЕМ уже созданным
  // соединениям через setConfiguration — чтобы TURN заработал и для них.
  fetch('/ice').then((r) => r.json()).then((j) => {
    if (j && Array.isArray(j.iceServers) && j.iceServers.length) {
      iceServers = j.iceServers;
      for (const p of peers.values()) {
        try { p.pc.setConfiguration(rtcConfig()); } catch {}
      }
    }
  }).catch(() => {});

  const peers = new Map(); // socketId -> peer
  const local = { mic: null, cam: null, screen: null, screenAudio: null };
  // постоянный контейнер исходящей трансляции: стабильный stream id
  // гарантирует, что у зрителей видео и звук всегда попадают в один поток,
  // даже после остановки и повторного запуска демонстрации
  const screenWire = new MediaStream();

  let deafened = false;
  let loudMode = false;     // «громкая связь»: голоса через WebAudio с усилением
  let analyserCtx = null;   // WebAudio: индикация речи + усиление громкой связи
  let selfAnalyser = null;
  let selfSrcNode = null;

  /* Контейнер для аудио-элементов. ВАЖНО: НЕ display:none — на iOS и части
     Android медиа в скрытом через display:none контейнере не проигрывается
     (на ПК играет, поэтому баг и был незаметен). Прячем визуально, но
     оставляем элемент «отрисованным». */
  let audioDock = null;
  function dockEl(el) {
    if (!audioDock) {
      audioDock = document.createElement('div');
      audioDock.style.cssText = 'position:fixed;left:0;bottom:0;width:1px;height:1px;overflow:hidden;opacity:0;pointer-events:none;z-index:-1;';
      document.body.appendChild(audioDock);
    }
    el.setAttribute('playsinline', '');
    el.playsInline = true;
    audioDock.appendChild(el);
  }

  /* элементы, которым браузер не дал заиграть до жеста пользователя */
  const pendingPlay = new Set();
  function tryPlay(el) {
    const p = el.play();
    if (p) p.then(() => pendingPlay.delete(el)).catch(() => pendingPlay.add(el));
  }
  function flushPending() {
    for (const el of Array.from(pendingPlay)) tryPlay(el);
  }

  /* Разблокировка звука по жесту пользователя. На телефонах звук не
     запускается без касания. На iOS НЕ трогаем AudioContext (см. ниже) —
     просто доигрываем элементы. На остальных: будим AudioContext + «тихий
     буфер». Дёшево — можно на каждый жест. */
  let silentArmed = false;
  function unlockAudio() {
    if (!IS_IOS) {
      ensureAnalyserCtx();
      resumeCtx();
      if (analyserCtx && !silentArmed) {
        try {
          const b = analyserCtx.createBuffer(1, 1, 22050);
          const s = analyserCtx.createBufferSource();
          s.buffer = b;
          s.connect(analyserCtx.destination);
          s.start(0);
          silentArmed = true;
        } catch {}
      }
    }
    flushPending();
  }

  /* колбэки наружу */
  const api = {
    onCam: () => {},          // (peerId, stream|null)
    onScreen: () => {},       // (peerId, stream)
    onSpeaking: () => {},     // (peerId | 'self', bool)
    onScreenEnded: () => {},  // локальная трансляция прервана пользователем
    onPeerState: () => {},    // (peerId, 'connected' | 'failed')
    onFile: () => {},         // (peerId, {id,name,mime,size,blob}) — принят файл по P2P
    onFileProgress: () => {}, // (peerId, {id,name,mime,size,received}) — идёт приём
  };

  function send(to, data) {
    if (App.socket) App.socket.emit('rtc:signal', { to, data });
  }

  /* ---------- Анализ речи (не влияет на воспроизведение) ---------- */

  function ensureAnalyserCtx() {
    // КЛЮЧЕВОЕ (iOS): на iOS вообще НЕ создаём AudioContext. Активный
    // AudioContext с выводом переводит аудио-сессию Safari в режим
    // «воспроизведение», где системное эхоподавление микрофона ОТКЛЮЧАЕТСЯ —
    // и собеседник в наушниках слышит себя (звук из <audio> ловится его
    // микрофоном без AEC). Без AudioContext сессия остаётся в режиме
    // voice-processing, и эхо гасится самим iOS. Звук участников на iOS
    // играет через обычные <audio> (надёжно), индикация речи — через getStats.
    if (IS_IOS) return;
    if (analyserCtx) return;
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    try { analyserCtx = new AC(); } catch {}
  }

  function resumeCtx() {
    if (analyserCtx && analyserCtx.state === 'suspended') analyserCtx.resume().catch(() => {});
  }
  ['pointerdown', 'touchstart', 'touchend', 'click', 'keydown'].forEach((ev) =>
    document.addEventListener(ev, unlockAudio, { capture: true, passive: true }));
  // при возврате на вкладку — будим контекст и перезапускаем индикацию речи
  // (иначе после сворачивания кольцо «говорит» могло переставать загораться)
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') { resumeCtx(); kickSpeak(); }
  });

  function makeAnalyser(stream) {
    ensureAnalyserCtx();
    if (!analyserCtx) return { src: null, analyser: null };
    try {
      const src = analyserCtx.createMediaStreamSource(stream);
      const analyser = analyserCtx.createAnalyser();
      analyser.fftSize = 512;
      src.connect(analyser);
      return { src, analyser };
    } catch { return { src: null, analyser: null }; }
  }

  /* ---------- Воспроизведение голоса ---------- */

  function attachMicAudio(peer, stream) {
    detachMicAudio(peer);
    peer.audioEl = new Audio();
    peer.audioEl.autoplay = true;
    peer.audioEl.srcObject = stream;
    dockEl(peer.audioEl);
    // ВАЖНО (iOS): НЕ подключаем удалённый поток к WebAudio на iOS. Известный
    // баг Safari: createMediaStreamSource на удалённом потоке дублирует звук,
    // и эта копия просачивается в микрофон устройства → собеседник слышит
    // СЕБЯ дважды (даже в наушниках). На iOS индикацию речи берём из getStats.
    // На остальных платформах WebAudio-анализ безопасен (нужен и для усиления).
    if (!IS_IOS) {
      const a = makeAnalyser(stream);
      peer.srcNode = a.src;
      peer.analyser = a.analyser;
    }
    applyOutput(peer);
    tryPlay(peer.audioEl);
    resumeCtx();
    kickSpeak();
  }

  /* Маршрутизация голоса. КЛЮЧЕВОЕ правило: звук участника играет РОВНО
     через ОДИН путь, иначе две копии одного сигнала с микрозадержкой дают
     «робота»/эхо и эффект «слышу дважды».
       • обычный режим (≤100%, без громкой связи) — через сам <audio>
         (element.volume). Надёжно везде, в т.ч. iOS.
       • усиление >100% или громкая связь — ПОЛНОСТЬЮ через WebAudio-gain,
         а сам <audio> при этом ГЛУШИМ (element.muted = true), чтобы сигнал
         не сложился сам с собой. На iOS WebAudio для удалённых потоков
         молчит, поэтому там остаёмся на element и выше 100% не поднимаем. */
  function applyOutput(peer) {
    const el = peer.audioEl;
    if (!el) return;
    const vol = Math.min(2, Math.max(0, peer.volume));

    if (deafened) {
      el.muted = true;
      if (peer.boost) peer.boost.gain.value = 0;
      return;
    }

    const wantWebAudio = !IS_IOS && peer.srcNode && analyserCtx && (vol > 1.001 || loudMode);
    if (wantWebAudio) {
      if (!peer.boost) {
        try {
          peer.boost = analyserCtx.createGain();
          peer.srcNode.connect(peer.boost);
          peer.boost.connect(analyserCtx.destination);
        } catch { peer.boost = null; }
      }
      if (peer.boost) {
        // весь звук — через WebAudio; сам элемент молчит (без удвоения)
        el.muted = true;
        // Кривая усиления: до 100% линейно (как element.volume), а ВЫШЕ 100%
        // — заметно громче (200% ≈ ×4, +12 дБ), чтобы «200%» реально было
        // намного громче, а не чуть-чуть.
        let g = vol <= 1 ? vol : 1 + (vol - 1) * 3;
        // громкая связь усиливает, но НЕ «оживляет» заглушённого (0%)
        if (loudMode && vol > 0) g = Math.max(g, 1) * 1.8;
        peer.boost.gain.value = g;
        resumeCtx();
        return;
      }
    }

    // обычный путь — только сам <audio>
    if (peer.boost) peer.boost.gain.value = 0;
    el.muted = false;
    el.volume = Math.min(1, vol);
  }

  /* ---------- Канал данных: пинг и файлы ---------- */

  const FILE_CHUNK = 16 * 1024;             // размер чанка (надёжно для DataChannel)
  const DC_HIGH_WATER = 4 * 1024 * 1024;    // порог буфера для backpressure
  const DC_LOW_WATER = 256 * 1024;
  const MAX_DC_FILE = 100 * 1024 * 1024;    // потолок размера P2P-файла (100 МБ)

  function setupDc(p, ch) {
    p.dc = ch;
    ch.binaryType = 'arraybuffer';
    ch.onopen = () => { startDcPing(p); flushFileQueue(p); };
    ch.onclose = () => stopDcPing(p);
    ch.onmessage = (e) => onDcMessage(p, e.data);
  }

  function startDcPing(p) {
    stopDcPing(p);
    const tick = () => {
      if (!p.dc || p.dc.readyState !== 'open') return;
      try {
        p.dcPingSent = performance.now();
        p.dc.send(JSON.stringify({ t: 'pi', s: p.dcPingSent }));
      } catch {}
      p.dcPingTimer = setTimeout(tick, 2000);
    };
    tick();
  }
  function stopDcPing(p) { clearTimeout(p.dcPingTimer); p.dcPingTimer = null; }

  function onDcMessage(p, data) {
    if (typeof data === 'string') {
      let m; try { m = JSON.parse(data); } catch { return; }
      if (m.t === 'pi') { try { p.dc.send(JSON.stringify({ t: 'po', s: m.s })); } catch {} return; }
      if (m.t === 'po') {
        const rtt = performance.now() - m.s;
        // сглаживаем, чтобы цифра не дёргалась
        p.dcPing = p.dcPing == null ? rtt : p.dcPing * 0.6 + rtt * 0.4;
        p.dcPingAt = Date.now();
        return;
      }
      if (m.t === 'fm') {                     // начало приёма файла
        if (typeof m.size !== 'number' || m.size > MAX_DC_FILE) return;
        p.rxFiles.set(m.id, { meta: m, chunks: [], received: 0, lastProg: 0 });
        p.rxCurrent = m.id;
        // показываем получателю «приём…» сразу
        api.onFileProgress(p.id, { id: m.id, name: m.name, mime: m.mime, size: m.size, received: 0 });
        return;
      }
      if (m.t === 'fe') {                      // конец приёма — собираем файл
        const rec = p.rxFiles.get(m.id);
        p.rxFiles.delete(m.id);
        if (p.rxCurrent === m.id) p.rxCurrent = null;
        if (!rec) return;
        const blob = new Blob(rec.chunks, { type: rec.meta.mime || 'application/octet-stream' });
        api.onFile(p.id, { id: rec.meta.id, name: rec.meta.name, mime: rec.meta.mime, size: rec.meta.size, blob });
        return;
      }
      return;
    }
    // бинарный чанк → текущему принимаемому файлу
    const rec = p.rxCurrent && p.rxFiles.get(p.rxCurrent);
    if (!rec) return;
    rec.chunks.push(data);
    rec.received += data.byteLength || 0;
    // прогресс приёма — не чаще ~раз в 120мс, чтобы не дёргать DOM
    const now = performance.now();
    if (now - rec.lastProg > 120) {
      rec.lastProg = now;
      api.onFileProgress(p.id, { id: rec.meta.id, name: rec.meta.name, mime: rec.meta.mime, size: rec.meta.size, received: rec.received });
    }
    if (rec.received > MAX_DC_FILE + 4096) {   // защита от переполнения
      p.rxFiles.delete(p.rxCurrent);
      p.rxCurrent = null;
    }
  }

  function flushFileQueue(p) {
    const q = p.fileQueue.splice(0);
    for (const item of q) sendFileToPeer(p, item.f, item.onProg);
  }

  // отправка одного файла одному участнику с контролем переполнения буфера
  async function sendFileToPeer(p, f, onProg) {
    if (!p.dc || p.dc.readyState !== 'open') { p.fileQueue.push({ f, onProg }); return; }
    const dc = p.dc;
    try {
      dc.bufferedAmountLowThreshold = DC_LOW_WATER;
      dc.send(JSON.stringify({ t: 'fm', id: f.id, name: f.name, mime: f.mime, size: f.size }));
      const buf = f.buffer;
      const total = buf.byteLength;
      let off = 0;
      while (off < total) {
        if (dc.readyState !== 'open') return;
        // backpressure: ждём, пока браузер разгребёт исходящий буфер,
        // иначе на большом файле канал переполнится и оборвётся
        if (dc.bufferedAmount > DC_HIGH_WATER) {
          await new Promise((res) => {
            // подстраховка: если событие не придёт (канал закрылся) — не виснем
            const done = () => { dc.removeEventListener('bufferedamountlow', h); clearTimeout(to); res(); };
            const h = done;
            const to = setTimeout(done, 4000);
            dc.addEventListener('bufferedamountlow', h);
          });
          continue;
        }
        const end = Math.min(off + FILE_CHUNK, total);
        dc.send(buf.slice(off, end));
        off = end;
        if (onProg) onProg(off, total);
      }
      dc.send(JSON.stringify({ t: 'fe', id: f.id }));
    } catch (e) { console.warn('sendFile', e); }
  }

  // разослать файл ВСЕМ участникам (P2P, мимо сервера). onProgress(0..1).
  async function broadcastFile(file, onProgress) {
    const buffer = await file.arrayBuffer();
    const f = {
      id: 'f' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      name: file.name || 'файл',
      mime: file.type || 'application/octet-stream',
      size: buffer.byteLength,
      buffer,
    };
    const targets = Array.from(peers.values());
    if (!targets.length) return { id: f.id, sent: false };
    const prog = new Map();
    const tick = () => {
      if (!onProgress) return;
      let s = 0; for (const v of prog.values()) s += v;
      onProgress(Math.min(1, s / (f.size * targets.length || 1)));
    };
    await Promise.all(targets.map((p) => sendFileToPeer(p, f, (sent) => { prog.set(p.id, sent); tick(); })));
    return { id: f.id, sent: true, name: f.name, mime: f.mime, size: f.size };
  }

  /* Пинг до участника (мс). Самый точный путь — реальный round-trip по
     каналу данных (минует особенности STUN-замеров и корректен через TURN).
     Если канал ещё не открыт — запасной путь: ВЫБРАННАЯ пара кандидатов
     (selectedCandidatePairId), её RTT; если current==0 — усредняем
     totalRoundTripTime/responsesReceived. Везде — экспоненциальное
     сглаживание, чтобы цифра не прыгала. */
  async function getPing(id) {
    const p = peers.get(id);
    if (!p) return null;
    // точный замер по каналу данных (если есть свежий)
    if (p.dcPing != null && p.dcPingAt && Date.now() - p.dcPingAt < 8000) {
      return Math.round(p.dcPing);
    }
    try {
      const stats = await p.pc.getStats();
      let selectedId = null;
      const pairs = new Map();
      stats.forEach((r) => {
        if (r.type === 'transport' && r.selectedCandidatePairId) selectedId = r.selectedCandidatePairId;
        if (r.type === 'candidate-pair') pairs.set(r.id, r);
      });
      const pick = (r) => {
        if (!r) return null;
        if (typeof r.currentRoundTripTime === 'number' && r.currentRoundTripTime > 0) return r.currentRoundTripTime;
        if (typeof r.totalRoundTripTime === 'number' && r.responsesReceived > 0) return r.totalRoundTripTime / r.responsesReceived;
        return null;
      };
      let rtt = selectedId ? pick(pairs.get(selectedId)) : null;
      if (rtt == null) {
        // запасной путь: лучшая пара со «succeeded»/nominated
        for (const r of pairs.values()) {
          if (r.nominated || r.state === 'succeeded') {
            const v = pick(r);
            if (v != null && (rtt == null || v < rtt)) rtt = v;
          }
        }
      }
      if (rtt == null) return null;
      const ms = rtt * 1000;
      // экспоненциальное сглаживание (меньше скачков в меню)
      p.pingSmooth = p.pingSmooth == null ? ms : p.pingSmooth * 0.6 + ms * 0.4;
      return Math.round(p.pingSmooth);
    } catch { return null; }
  }

  function detachMicAudio(peer) {
    if (peer.boost) { try { peer.boost.disconnect(); } catch {} peer.boost = null; }
    if (peer.srcNode) { try { peer.srcNode.disconnect(); } catch {} peer.srcNode = null; }
    peer.analyser = null;
    if (peer.audioEl) {
      pendingPlay.delete(peer.audioEl);
      peer.audioEl.srcObject = null;
      peer.audioEl.remove();
      peer.audioEl = null;
    }
    // снять индикатор «говорит», иначе кольцо может «залипнуть» после mute
    const st = speakState.get(peer.id);
    if (st) st.on = false;
    api.onSpeaking(peer.id, false);
  }

  /* ---------- Индикация речи ---------- */

  const speakState = new Map(); // id -> {on, lastLoud}
  const buf = new Uint8Array(512);

  function rms(analyser) {
    analyser.getByteTimeDomainData(buf);
    let sum = 0;
    for (let i = 0; i < buf.length; i++) {
      const v = (buf[i] - 128) / 128;
      sum += v * v;
    }
    return Math.sqrt(sum / buf.length);
  }

  // Обновление состояния «говорит» с гистерезисом (чтобы не мигало).
  function applyLevel(id, loud, now) {
    let st = speakState.get(id);
    if (!st) { st = { on: false, lastLoud: 0 }; speakState.set(id, st); }
    if (loud) st.lastLoud = now;
    const next = loud || (st.on && now - st.lastLoud < 350);
    if (next !== st.on) { st.on = next; api.onSpeaking(id, next); }
  }

  // Уровень удалённого участника без WebAudio-анализатора (iOS) — из getStats.
  async function statsLevel(p, now) {
    try {
      const stats = await p.pc.getStats();
      let lvl = 0;
      stats.forEach((r) => {
        if ((r.type === 'inbound-rtp' && r.kind === 'audio') || r.type === 'track') {
          if (typeof r.audioLevel === 'number') lvl = Math.max(lvl, r.audioLevel);
        }
      });
      applyLevel(p.id, lvl > 0.006, now);
    } catch {}
  }

  // Цикл индикации речи крутится, только когда есть кого слушать.
  let speakTimer = null;
  function hasWork() {
    if (selfAnalyser) return true;
    for (const p of peers.values()) {
      if (p.analyser) return true;
      if (IS_IOS && p.audioEl) return true;
    }
    return false;
  }
  function speakTick() {
    const now = Date.now();
    // КЛЮЧЕВОЕ для «обводка иногда не загорается»: если AudioContext усыпился
    // (после переключения вкладки или до жеста), анализатор читает тишину и
    // кольцо «говорит» не загорается. Будим контекст в каждом тике.
    if (analyserCtx && analyserCtx.state === 'suspended') analyserCtx.resume().catch(() => {});
    // порог чуть ниже (0.04) — обычная речь временами проседает и не
    // определялась; гистерезис (350 мс) гасит мерцание
    if (selfAnalyser) applyLevel('self', rms(selfAnalyser) > 0.04, now);
    for (const p of peers.values()) {
      if (p.analyser) applyLevel(p.id, rms(p.analyser) > 0.035, now);
      else if (IS_IOS && p.audioEl) statsLevel(p, now); // iOS: без тапа на удалённый поток
    }
    speakTimer = hasWork() ? setTimeout(speakTick, 120) : null;
  }
  function kickSpeak() { if (!speakTimer) speakTick(); }

  /* ---------- Peer ---------- */

  function currentMidLabels(p) {
    const map = {};
    for (const t of p.pc.getTransceivers()) {
      if (t.mid === null) continue;
      for (const [label, sender] of Object.entries(p.senders)) {
        if (sender && t.sender === sender) map[t.mid] = label;
      }
    }
    return map;
  }

  /* SDP отправляем БЕЗ ручных правок: модификация параметров Opus
     ломала установку соединения в строгих браузерах (Safari, планшеты) —
     отказ на этом этапе убивает и голос, и демку разом. Стандартные
     настройки Opus дают отличное качество без риска. */
  function plainSdp(desc) {
    return { type: desc.type, sdp: desc.sdp };
  }

  function ensurePeer(id) {
    if (id === state.selfId) return null;
    let p = peers.get(id);
    if (p) return p;
    const pc = new RTCPeerConnection(rtcConfig());
    p = {
      id, pc,
      polite: String(state.selfId) > String(id),
      makingOffer: false,
      ignoreOffer: false,
      settingRemoteAnswer: false,
      midLabels: new Map(),
      senders: { mic: null, cam: null, screen: null, screenAudio: null },
      volume: 1,
      audioEl: null, srcNode: null, analyser: null,
      pendingIce: [],
      // канал данных: точный пинг (реальный round-trip) + передача файлов
      dc: null, dcPing: null, dcPingAt: 0, dcPingSent: 0, dcPingTimer: null,
      rxFiles: new Map(),  // fileId -> { meta, chunks[], received }
      rxCurrent: null,      // id принимаемого сейчас файла
      fileQueue: [],        // файлы, ждущие открытия канала
    };
    peers.set(id, p);

    pc.onnegotiationneeded = async () => {
      try {
        p.makingOffer = true;
        await pc.setLocalDescription();
        send(id, { description: plainSdp(pc.localDescription), midLabels: currentMidLabels(p) });
      } catch (e) { console.warn('negotiation', e); }
      finally { p.makingOffer = false; }
    };
    pc.onicecandidate = ({ candidate }) => send(id, { candidate });
    pc.oniceconnectionstatechange = () => {
      if (pc.iceConnectionState === 'failed') pc.restartIce();
    };
    pc.onconnectionstatechange = () => {
      api.onPeerState(id, pc.connectionState);
      if (pc.connectionState === 'failed') {
        try { pc.restartIce(); } catch {}
      }
    };
    pc.ontrack = (ev) => handleTrack(p, ev);

    // Канал данных (надёжный, упорядоченный). Двойная польза: 1) ТОЧНЫЙ замер
    // пинга — реальный round-trip между людьми (корректнее STUN-оценок и
    // адекватен через TURN); 2) ПРЯМАЯ передача файлов P2P, минуя сервер.
    // Создаёт ОДНА сторона (impolite), вторая принимает через ondatachannel —
    // иначе образовалось бы два канала. Создаём ДО транзиверов, чтобы канал
    // попал в первый же offer без лишнего раунда согласования.
    if (!p.polite) {
      try { setupDc(p, pc.createDataChannel('vibe', { ordered: true })); } catch {}
    }
    pc.ondatachannel = (e) => setupDc(p, e.channel);

    // КЛЮЧЕВОЙ момент. Каждой роли — свой выделенный ИСХОДЯЩИЙ транзивер
    // (sendonly), созданный заранее в фиксированном порядке. Без этого
    // addTrack переиспользовал входящий транзивер собеседника, и одна
    // m-линия начинала нести РАЗНЫЕ роли в разные стороны — из-за чего
    // голос/камера/демка отвечающей стороны приходили «не туда» или
    // терялись (получатель видел чёрный экран и не слышал собеседника).
    // Отдельные транзиверы гарантируют: одна m-линия = одна роль, одно
    // направление. Они же сразу поднимают соединение (тёплый канал).
    for (const label of ['mic', 'screenAudio', 'cam', 'screen']) {
      const kind = (label === 'cam' || label === 'screen') ? 'video' : 'audio';
      const init = { direction: 'sendonly' };
      // видео и звук демки кладём в один поток — получатель соберёт их
      // в одну дорожку для сцены (картинка + звук вместе)
      if (label === 'screen' || label === 'screenAudio') init.streams = [screenWire];
      const tr = pc.addTransceiver(kind, init);
      p.senders[label] = tr.sender;
    }

    // вставляем уже включённые у нас дорожки
    if (local.mic) { addOrReplace(p, 'mic', local.mic); tuneMicAudio(p); }
    if (local.cam) addOrReplace(p, 'cam', local.cam);
    if (local.screen) {
      addOrReplace(p, 'screen', local.screen);
      if (local.screenAudio) { addOrReplace(p, 'screenAudio', local.screenAudio); tuneScreenAudio(p); }
      tuneScreenSender(p);
    }
    return p;
  }

  // дорожки всегда подменяются на готовых выделенных отправителях —
  // никаких addTrack, чтобы не переиспользовать чужие транзиверы
  function addOrReplace(p, label, track) {
    const sender = p.senders[label];
    if (sender) sender.replaceTrack(track).catch((e) => console.warn('replaceTrack', e));
  }

  /* Голос: поднимаем потолок битрейта Opus до 64 кбит/с (дефолт ~24–32) —
     речь звучит чище и разборчивее. Это потолок, а не пол: на слабом канале
     браузер всё равно снизит. Не правка SDP — безопасно. */
  async function tuneMicAudio(p) {
    const sender = p.senders.mic;
    if (!sender) return;
    try {
      const params = sender.getParameters();
      if (!params.encodings || !params.encodings.length) params.encodings = [{}];
      params.encodings[0].maxBitrate = 64000;
      await sender.setParameters(params);
    } catch {}
  }

  /* Кодек оставляем по умолчанию (VP8/VP9): принудительный H.264
     на многих видеокартах даёт чёрный экран при захвате экрана —
     это известная особенность Chrome. */
  async function tuneScreenSender(p) {
    const sender = p.senders.screen;
    if (!sender) return;
    try {
      const params = sender.getParameters();
      if (!params.encodings || !params.encodings.length) params.encodings = [{}];
      const n = Math.max(1, peers.size);
      // Потолок битрейта на ЗРИТЕЛЯ. База 8 Мбит/с (один зритель) даёт резкий
      // 1080p60 без пикселизации на сильном канале; делитель √n мягко снижает
      // суммарную отдачу шарера при росте зрителей, а контроль перегрузки на
      // КАЖДОМ соединении сам урежет битрейт слабому приёмнику. Пол 2.5 Мбит/с
      // — чтобы даже при многих зрителях картинка не превращалась в «кашу».
      params.encodings[0].maxBitrate = Math.max(2500000, Math.floor(8000000 / Math.sqrt(n)));
      params.encodings[0].maxFramerate = 60;
      // Для фильма приоритет — плавность без фризов: при нехватке ресурсов
      // браузер мягко снижает разрешение, удерживая 60 fps, а не «замораживает».
      params.degradationPreference = 'balanced';
      await sender.setParameters(params);
    } catch {}
  }

  /* Звук демонстрации (музыка/фильм) — поднимаем потолок битрейта Opus
     через setParameters (НЕ правка SDP, безопасно для Safari). Дефолтные
     ~32 кбит/с дают «бубнящий» звук на музыке; ~128 кбит/с звучит чисто. */
  async function tuneScreenAudio(p) {
    const sender = p.senders.screenAudio;
    if (!sender) return;
    try {
      const params = sender.getParameters();
      if (!params.encodings || !params.encodings.length) params.encodings = [{}];
      // 256 кбит/с стерео Opus — звук фильма/музыки чистый и «полный», без
      // бубнящих низов на дефолтных ~32–64к. Это потолок: на слабом канале
      // браузер снизит сам.
      params.encodings[0].maxBitrate = 256000;
      await sender.setParameters(params);
    } catch {}
  }

  function retuneAll() {
    if (!local.screen) return;
    for (const p of peers.values()) tuneScreenSender(p);
  }

  function handleTrack(p, ev) {
    const label = p.midLabels.get(ev.transceiver.mid) || (ev.track.kind === 'audio' ? 'mic' : 'cam');
    const stream = (ev.streams && ev.streams[0]) || new MediaStream([ev.track]);

    if (label === 'mic') {
      attachMicAudio(p, stream);
      stream.onremovetrack = () => detachMicAudio(p);
    } else if (label === 'cam') {
      api.onCam(p.id, stream);
      stream.onremovetrack = () => api.onCam(p.id, null);
    } else if (label === 'screen' || label === 'screenAudio') {
      // Целевой джиттер-буфер на ПРИЁМЕ демки. Фильм не интерактивен —
      // постоянная задержка незаметна, а буфер сглаживает рывки сети (дальние
      // расстояния, мобильный интернет): меньше фризов и «подвисаний». Главное
      // — ОДИНАКОВЫЙ буфер для картинки и звука: тогда они не расходятся
      // (звук перестаёт «убегать» вперёд видео). Свойство новое — где не
      // поддержано (Safari/часть Android), просто игнорируется.
      try { if ('jitterBufferTarget' in ev.receiver) ev.receiver.jitterBufferTarget = SCREEN_JITTER_MS; } catch {}
      // оба трека приходят в одном потоке (стабильный stream id);
      // уведомляем при каждом изменении
      api.onScreen(p.id, stream);
      stream.onaddtrack = () => api.onScreen(p.id, stream);
    }
  }

  async function handleSignal(from, data) {
    const p = ensurePeer(from);
    if (!p) return;
    const pc = p.pc;
    try {
      if (data.midLabels) {
        for (const [mid, label] of Object.entries(data.midLabels)) p.midLabels.set(mid, label);
      }
      if (data.description) {
        const desc = data.description;
        const readyForOffer = !p.makingOffer && (pc.signalingState === 'stable' || p.settingRemoteAnswer);
        const collision = desc.type === 'offer' && !readyForOffer;
        p.ignoreOffer = !p.polite && collision;
        if (p.ignoreOffer) return;
        p.settingRemoteAnswer = desc.type === 'answer';
        await pc.setRemoteDescription(desc);
        p.settingRemoteAnswer = false;
        // кандидаты, пришедшие раньше описания, применяем теперь
        while (p.pendingIce.length) {
          const c = p.pendingIce.shift();
          try { await pc.addIceCandidate(c); } catch {}
        }
        if (desc.type === 'offer') {
          await pc.setLocalDescription();
          send(from, { description: plainSdp(pc.localDescription), midLabels: currentMidLabels(p) });
        }
      } else if (data.candidate) {
        if (!pc.remoteDescription) {
          p.pendingIce.push(data.candidate);
        } else {
          try { await pc.addIceCandidate(data.candidate); }
          catch (e) { if (!p.ignoreOffer) console.warn('ice', e); }
        }
      }
    } catch (e) { console.warn('signal', e); }
  }

  function closePeer(id) {
    const p = peers.get(id);
    if (!p) return;
    detachMicAudio(p);
    stopDcPing(p);
    try { if (p.dc) p.dc.close(); } catch {}
    try { p.pc.close(); } catch {}
    peers.delete(id);
    speakState.delete(id);
    retuneAll();
  }

  function closeAll() {
    for (const id of Array.from(peers.keys())) closePeer(id);
  }

  /* ---------- Локальные медиа ---------- */

  function setMic(track) {
    local.mic = track;
    for (const p of peers.values()) { addOrReplace(p, 'mic', track); if (track) tuneMicAudio(p); }
    // собственный индикатор речи
    if (selfSrcNode) { try { selfSrcNode.disconnect(); } catch {} selfSrcNode = null; selfAnalyser = null; }
    if (track) {
      const a = makeAnalyser(new MediaStream([track]));
      selfSrcNode = a.src;
      selfAnalyser = a.analyser;
      resumeCtx();
      kickSpeak();
    } else {
      api.onSpeaking('self', false);
      const st = speakState.get('self');
      if (st) st.on = false;
    }
  }

  function setCam(track) {
    local.cam = track;
    for (const p of peers.values()) addOrReplace(p, 'cam', track);
  }

  function setScreen(stream) {
    if (stream) {
      const v = stream.getVideoTracks()[0] || null;
      const a = stream.getAudioTracks()[0] || null;
      if (v) { try { v.contentHint = 'motion'; } catch {} }
      if (a) { try { a.contentHint = 'music'; } catch {} }
      local.screen = v;
      local.screenAudio = a;
      // перекладываем дорожки в стабильный контейнер
      screenWire.getTracks().forEach((t) => screenWire.removeTrack(t));
      if (v) screenWire.addTrack(v);
      if (a) screenWire.addTrack(a);
      for (const p of peers.values()) {
        if (v) addOrReplace(p, 'screen', v);
        if (a) addOrReplace(p, 'screenAudio', a);
        tuneScreenSender(p);
        if (a) tuneScreenAudio(p);
      }
      if (v) v.addEventListener('ended', () => api.onScreenEnded());
    } else {
      if (local.screen) { try { local.screen.stop(); } catch {} }
      if (local.screenAudio) { try { local.screenAudio.stop(); } catch {} }
      local.screen = null;
      local.screenAudio = null;
      screenWire.getTracks().forEach((t) => screenWire.removeTrack(t));
      for (const p of peers.values()) {
        addOrReplace(p, 'screen', null);
        addOrReplace(p, 'screenAudio', null);
      }
    }
  }

  function setVolume(id, v) {
    const p = peers.get(id);
    if (!p) return;
    p.volume = Math.min(2, Math.max(0, v)); // 0–200%, как в Discord
    applyOutput(p);
  }

  function setDeafened(b) {
    deafened = b;
    for (const p of peers.values()) applyOutput(p);
  }

  function setLoud(b) {
    loudMode = b;
    ensureAnalyserCtx();
    resumeCtx();
    for (const p of peers.values()) applyOutput(p);
  }

  /* прогрев аудио по жесту пользователя */
  function warmup() {
    unlockAudio();
  }

  return {
    ensurePeer, handleSignal, closePeer, closeAll,
    setMic, setCam, setScreen, setVolume, setDeafened, setLoud, warmup,
    retuneAll, getPing, sendFile: broadcastFile,
    get peerCount() { return peers.size; },
    set onCam(fn) { api.onCam = fn; },
    set onScreen(fn) { api.onScreen = fn; },
    set onSpeaking(fn) { api.onSpeaking = fn; },
    set onScreenEnded(fn) { api.onScreenEnded = fn; },
    set onPeerState(fn) { api.onPeerState = fn; },
    set onFile(fn) { api.onFile = fn; },
    set onFileProgress(fn) { api.onFileProgress = fn; },
  };
})();
