'use strict';

/* Главный модуль: подключение, участники, медиа, сцена */

(() => {
  const socket = io({ transports: ['websocket', 'polling'] });
  App.socket = socket;

  /* потоки */
  let micStream = null;
  let camStream = null;
  let screenStream = null;          // локальная трансляция
  let liveScreen = null;            // поток демки, принятый через LiveKit (SFU)
  let liveViewError = false;        // не удалось подключиться к демке через LiveKit
  const remoteScreens = new Map();  // peerId -> stream (живёт, пока жив peer)
  const camStreams = new Map();     // peerId -> stream
  const speaking = new Set();       // кто сейчас говорит (id или 'self')

  let uiHideTimer = null;
  let micFlashTimer = null;
  let pseudoFs = false;
  let micBusy = false;
  let camBusy = false;

  const IS_TOUCH = window.matchMedia('(pointer: coarse)').matches;
  const IS_IOS = /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

  /* ============================================================
     ВХОД И ВЫХОД
     ============================================================ */

  function profilePayload() {
    return { name: state.name || 'Гость', avatar: state.avatar, tag: state.tag, uid: state.uid, secret: state.secret };
  }

  function enterRoom(snapshot) {
    state.joined = true;
    state.code = snapshot.code;
    state.selfId = snapshot.selfId;
    state.hostId = snapshot.hostId;
    state.members = new Map(snapshot.members.map((m) => [m.id, m]));
    state.screenSharerId = snapshot.screenSharerId;
    state.screenVia = snapshot.screenVia || 'p2p';
    state.activeExt = snapshot.activeExt || null;
    state.pinnedId = snapshot.pinnedId || null;

    $('#codeText').textContent = state.code;
    history.replaceState(null, '', '?room=' + state.code);
    document.body.classList.remove('on-home');

    $('#home').classList.add('hidden');
    $('#room').classList.remove('hidden');
    setMobileTab('view');

    Chat.reset(snapshot.messages);
    renderMembers();
    syncExtMount();   // если зашли при активном расширении — монтируем его
    renderStage();
    updateControls();
    // если зашли при активной демке через LiveKit — подключаем просмотр
    updateLiveView();

    // соединяемся со всеми, кто уже в комнате
    for (const m of state.members.values()) {
      if (m.id !== state.selfId) RTC.ensurePeer(m.id);
    }
  }

  /* LiveKit-просмотр: подключаемся к SFU и подписываемся на демку шарера,
     когда демонстрация идёт через LiveKit; иначе отключаемся (P2P-путь
     рисует сцену сам через RTC.onScreen). */
  function updateLiveView() {
    const sharerId = state.screenSharerId;
    const live = sharerId && sharerId !== state.selfId &&
      state.screenVia === 'livekit' && LiveKitSFU.available();
    if (live) {
      const sharer = state.members.get(sharerId);
      if (sharer && sharer.uid) {
        liveViewError = false; // новая попытка подключения
        LiveKitSFU.view(state.code, state.uid, state.name, sharer.uid);
        return;
      }
    }
    if (liveScreen) liveScreen = null;
    liveViewError = false;
    LiveKitSFU.leaveView();
  }

  function resetToHome(message) {
    state.joined = false;
    RTC.closeAll();
    stopMicTracks();
    try { Denoise.destroy(); } catch {} // освобождаем аудио-контекст шумоподавления
    stopCamTracks();
    stopShareLocal(false);
    remoteScreens.clear();
    camStreams.clear();
    clearCamBoxes();
    speaking.clear();
    peerConnState.clear();
    warnedPeers.clear();
    state.members.clear();
    state.msgs.clear();
    state.msgOrder = [];
    state.micOn = false;
    state.camOn = false;
    state.deafened = false;
    RTC.setDeafened(false);
    state.screenSharerId = null;
    state.screenVia = 'p2p';
    state.activeExt = null;
    unmountExt();        // снять активное расширение и освободить ресурсы
    liveScreen = null;
    try { LiveKitSFU.leaveView(); LiveKitSFU.unpublish(); } catch {}
    state.code = null;
    state.pinnedId = null;
    Chat.cancelEdit();
    closeCamViewer();
    camViewerFollow = false;
    exitFs();
    setMembersBottom(false); // вернуть блок участников на место
    $('#chatList').textContent = '';
    $('#typingRow').textContent = '';
    $('#membersList').textContent = '';
    $('#fsToasts').textContent = '';
    $('#room').classList.add('hidden');
    $('#home').classList.remove('hidden');
    document.body.classList.add('on-home');
    history.replaceState(null, '', location.pathname);
    updateControls();
    renderStage();
    if (message) toast(message);
  }

  function join(kind, code) {
    if (!state.name) {
      const v = $('#homeName').value.trim().slice(0, 24);
      if (v) { state.name = v; LS.set('name', v); }
    }
    if (!state.name) {
      toast('Введите ваше имя', true);
      $('#homeName').focus();
      return;
    }
    RTC.warmup();
    const payload = profilePayload();
    if (kind === 'create') {
      socket.emit('room:create', payload, onJoinAck);
    } else {
      socket.emit('room:join', { ...payload, code }, onJoinAck);
    }
  }

  function onJoinAck(res) {
    if (!res) return toast('Нет ответа от сервера', true);
    if (res.error) return toast(res.error, true);
    enterRoom(res);
  }

  /* ============================================================
     УЧАСТНИКИ
     ============================================================ */

  function roleBadge(m) {
    const out = [];
    if (m.id === state.hostId) {
      const b = el('span', 'badge badge-host');
      b.appendChild(icon('crown', true));
      b.title = 'Админ комнаты';
      out.push(b);
    }
    if (hasEasterTag(m.name)) {
      const t = el('span', 'badge badge-tag', m.tag || 'особенная');
      out.push(t);
    }
    return out;
  }

  function statusIcons(m) {
    const box = el('span', 'm-icons');
    if (m.deafened) {
      const d = icon('deafen-off', true);
      d.classList.add('deaf-ic');
      d.setAttribute('title', 'Не слышит участников');
      box.appendChild(d);
    }
    const mic = icon(m.micOn ? 'mic' : 'mic-off', true);
    if (!m.micOn) mic.classList.add('mic-off');
    box.appendChild(mic);
    return box;
  }

  function nameLine(m) {
    const line = el('span', 'm-name');
    line.appendChild(el('span', '', m.name));
    if (m.id === state.selfId) line.appendChild(el('span', 'm-you', '(вы)'));
    for (const b of roleBadge(m)) line.appendChild(b);
    return line;
  }

  /* цветная точка соединения: зелёная — связь есть (голос/видео идут),
     жёлтая — устанавливается, красная — не удалось (нужен TURN/перезаход).
     у себя не показываем — соединения с самим собой нет */
  const peerConnState = new Map(); // id -> RTCPeerConnectionState
  function connDot(m) {
    if (m.id === state.selfId) return null;
    const st = peerConnState.get(m.id) || 'new';
    let cls = 'pending', title = 'Соединение устанавливается…';
    if (st === 'connected' || st === 'completed') { cls = 'ok'; title = 'Связь установлена'; }
    else if (st === 'failed' || st === 'disconnected' || st === 'closed') { cls = 'bad'; title = 'Нет прямой связи — голос и видео могут не доходить'; }
    const dot = el('span', 'conn-dot conn-' + cls);
    dot.title = title;
    return dot;
  }

  function memberRow(m) {
    const row = el('div', 'member-row');
    row.dataset.id = m.id;
    const wrap = el('div', 'avatar-wrap');
    if (speaking.has(m.id === state.selfId ? 'self' : m.id)) wrap.classList.add('speaking');
    const av = avatarNode(m.avatar, m.name);
    makeAvatarClickable(av, m.avatar, m.name, m.uid);
    wrap.appendChild(av);
    row.appendChild(wrap);
    row.appendChild(nameLine(m));
    const icons = statusIcons(m);
    const dot = connDot(m);
    if (dot) icons.insertBefore(dot, icons.firstChild);
    row.appendChild(icons);
    bindMemberMenu(row, m);
    // тап по строке (не по аватару) — крупный просмотр участника (Zoom-стиль)
    row.addEventListener('click', (e) => {
      if (e.target.closest('.avatar-wrap')) return;     // аватар → просмотр фото
      if (!$('#menu').classList.contains('hidden')) return;
      openCamViewer(m.id, row);
    });
    return row;
  }

  /* «коробка камеры»: фон — растянутая размытая копия (заполняет рамки красиво,
     вместо чёрных полос у вертикального видео), поверх — ПОЛНЫЙ кадр (contain),
     ничего не обрезается. Оба видео делят один поток (декод общий). Кэшируется. */
  const camBoxes = new Map(); // memberId -> .cam-box
  function camBox(id, stream) {
    let box = camBoxes.get(id);
    if (!box) {
      box = el('div', 'cam-box');
      const bg = document.createElement('video');
      const fg = document.createElement('video');
      for (const v of [bg, fg]) { v.autoplay = true; v.playsInline = true; v.muted = true; }
      bg.className = 'cam-bg'; fg.className = 'cam-fg';
      box.appendChild(bg); box.appendChild(fg);
      box._bg = bg; box._fg = fg;
      camBoxes.set(id, box);
    }
    for (const v of [box._bg, box._fg]) {
      if (v.srcObject !== stream) { try { v.srcObject = stream; } catch {} }
      else if (v.paused || v.ended || v.readyState === 0) { try { v.srcObject = null; v.srcObject = stream; } catch {} }
      const p = v.play(); if (p) p.catch(() => {});
    }
    return box;
  }
  function releaseCamBox(id) {
    const box = camBoxes.get(id);
    if (box) { try { box._bg.srcObject = null; box._fg.srcObject = null; } catch {} camBoxes.delete(id); }
  }
  function clearCamBoxes() {
    for (const id of Array.from(camBoxes.keys())) releaseCamBox(id);
  }

  function memberTile(m, stream, mini) {
    const tile = el('div', 'member-tile' + (stream ? '' : ' avatar-tile'));
    tile.dataset.id = m.id;
    if (speaking.has(m.id === state.selfId ? 'self' : m.id)) tile.classList.add('speaking');
    if (stream) {
      tile.appendChild(camBox(m.id, stream));
    } else {
      // плитка без камеры (нижний режим) — крупный аватар той же высоты
      const big = avatarNode(m.avatar, m.name, 'tile-avatar');
      makeAvatarClickable(big, m.avatar, m.name, m.uid);
      tile.appendChild(big);
    }
    const chip = el('div', 'tile-name');
    if (stream) {
      const av = avatarNode(m.avatar, m.name);
      av.style.width = '20px';
      av.style.height = '20px';
      av.style.fontSize = '9px';
      makeAvatarClickable(av, m.avatar, m.name, m.uid);
      chip.appendChild(av);
    }
    const nm = el('span', '', m.name + (m.id === state.selfId ? ' (вы)' : ''));
    chip.appendChild(nm);
    if (m.deafened) {
      const d = icon('deafen-off', true);
      d.classList.add('deaf-ic');
      chip.appendChild(d);
    }
    const mic = icon(m.micOn ? 'mic' : 'mic-off', true);
    if (!m.micOn) mic.classList.add('mic-off');
    chip.appendChild(mic);
    const dot = connDot(m);
    if (dot) chip.appendChild(dot);
    tile.appendChild(chip);
    if (!mini) {
      bindMemberMenu(tile, m);
      // тап по плитке — крупный просмотр камеры/участника (Zoom-стиль).
      // Если открыто контекстное меню (после долгого нажатия) — не мешаем.
      tile.addEventListener('click', (e) => {
        if (e.target.closest && e.target.closest('.tile-name .avatar')) return; // мелкий аватар → своё
        if (!$('#menu').classList.contains('hidden')) return;
        openCamViewer(m.id, tile);
      });
    }
    return tile;
  }

  function streamFor(m) {
    if (m.id === state.selfId) return state.camOn ? camStream : null;
    return camStreams.get(m.id) || null;
  }

  function renderMembers() {
    const listNode = $('#membersList');
    listNode.textContent = '';

    const members = Array.from(state.members.values());
    // админ всегда сверху
    members.sort((a, b) => (a.id === state.hostId ? -1 : 0) - (b.id === state.hostId ? -1 : 0));

    const bottom = membersBottom;
    let camCount = 0;

    if (bottom) {
      // нижний режим: ВСЕ плитками одной высоты (камера или аватар), лента вправо
      for (const m of members) {
        const cs = (m.camOn && streamFor(m)) ? streamFor(m) : null;
        if (cs) camCount++;
        listNode.appendChild(memberTile(m, cs));
      }
    } else {
      // обычный режим: камеры — в СЕТКУ (Discord-стиль). Блок растёт только до
      // 2 камер; при 3-4 камеры просто перестраиваются в 2 столбца внутри той
      // же высоты, без роста. Остальные участники — строками под сеткой.
      const camMembers = [], rowMembers = [];
      for (const m of members) {
        const cs = (m.camOn && streamFor(m)) ? streamFor(m) : null;
        if (cs) camMembers.push([m, cs]); else rowMembers.push(m);
      }
      camCount = camMembers.length;
      if (camMembers.length) {
        const grid = el('div', 'cam-grid cg-' + Math.min(camMembers.length, 4));
        for (const [m, cs] of camMembers) grid.appendChild(memberTile(m, cs));
        listNode.appendChild(grid);
      }
      for (const m of rowMembers) listNode.appendChild(memberRow(m));
    }
    // в обычном режиме блок выше, когда есть камеры
    $('#membersCard').classList.toggle('grown', !bottom && camCount > 0);

    renderFsStrip();
    syncCamViewer();
  }

  /* переключатель «участники снизу» (ПК/планшет): блок переезжает под сцену
     горизонтальной лентой, сцена немного ужимается, а чат занимает
     освободившийся правый столбец */
  let membersBottom = false;
  function setMembersBottom(on) {
    if (membersBottom === on) return;
    membersBottom = on;
    const card = $('#membersCard');
    $('#room').classList.toggle('members-bottom', on);
    if (on) $('#membersDock').appendChild(card);
    else $('#panel').insertBefore(card, $('#chatCard'));
    renderMembers();
  }
  // доступ из настроек: переключить и узнать текущее положение блока
  App.toggleMembersBottom = () => setMembersBottom(!membersBottom);
  App.isMembersBottom = () => membersBottom;

  /* меню блока участников (ПКМ на ПК, долгое нажатие на сенсорных).
     Только ПК/планшет — на телефоне раскладка вкладочная, режим не нужен. */
  function openMembersBlockMenu(x, y) {
    if (window.matchMedia('(max-width: 600px)').matches) return;
    showMenu([{
      label: membersBottom ? 'Вернуть участников вверх' : 'Переместить участников вниз',
      icon: 'chevron-down',
      onClick: () => setMembersBottom(!membersBottom),
    }], x, y);
  }

  function bindBlockMenu(node) {
    const onMember = (t) => t && t.closest && t.closest('.member-row, .member-tile');
    node.addEventListener('contextmenu', (e) => {
      if (onMember(e.target)) return; // там своё меню участника
      e.preventDefault();
      openMembersBlockMenu(e.clientX, e.clientY);
    });
    // долгое нажатие по пустой области блока (планшеты)
    let timer = null, sx = 0, sy = 0;
    node.addEventListener('touchstart', (e) => {
      if (onMember(e.target)) return;
      const t = e.touches[0]; sx = t.clientX; sy = t.clientY;
      timer = setTimeout(() => { timer = null; openMembersBlockMenu(sx, sy); }, 480);
    }, { passive: true });
    const cancel = () => { if (timer) { clearTimeout(timer); timer = null; } };
    node.addEventListener('touchmove', (e) => {
      const t = e.touches[0];
      if (Math.abs(t.clientX - sx) > 12 || Math.abs(t.clientY - sy) > 12) cancel();
    }, { passive: true });
    node.addEventListener('touchend', cancel);
    node.addEventListener('touchcancel', cancel);
  }

  /* ---------- Контекстное меню участника ---------- */

  function bindMemberMenu(node, m) {
    const open = (x, y) => openMemberMenu(m.id, x, y);
    // ПКМ на десктопе, долгое нажатие на мобильных. Обычный левый клик
    // меню НЕ открывает (это было неожиданно для пользователя).
    node.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      open(e.clientX, e.clientY);
    });
    attachLongPress(node, open);
  }

  function selfPing() {
    return new Promise((resolve) => {
      const t = performance.now();
      let done = false;
      try {
        socket.emit('rtt', () => { done = true; resolve(Math.round(performance.now() - t)); });
      } catch { resolve(null); return; }
      setTimeout(() => { if (!done) resolve(null); }, 2000);
    });
  }

  function openMemberMenu(id, x, y) {
    const m = state.members.get(id);
    if (!m) return;
    const items = [];
    const self = id === state.selfId;

    /* пинг — показываем для любого участника, в т.ч. для себя
       (свой пинг = задержка до сервера, чужой = задержка прямого канала) */
    const pingRow = el('div', 'menu-ping');
    const bars = el('span', 'sig-bars');
    bars.appendChild(el('i')); bars.appendChild(el('i')); bars.appendChild(el('i'));
    pingRow.appendChild(bars);
    const pingVal = el('span', '', 'Пинг: измеряем…');
    pingRow.appendChild(pingVal);
    items.push({ custom: pingRow });
    (async () => {
      const ms = self ? await selfPing() : await RTC.getPing(id);
      const text = ms == null ? (self ? 'нет данных' : 'связь устанавливается') : ms + ' мс';
      pingVal.textContent = 'Пинг: ' + text;
      // качество: 3 полоски зелёные (<80мс), 2 жёлтые (<200мс), 1 красная (хуже/нет)
      let q = 0;
      if (ms != null) q = ms <= 80 ? 3 : ms <= 200 ? 2 : 1;
      bars.classList.remove('q1', 'q2', 'q3');
      if (q) bars.classList.add('q' + q);
    })();

    /* громкость участника — индивидуально для меня:
       0–200%, по умолчанию 100% ровно посередине, как в Discord */
    if (!self) {
      const vol = el('div', 'menu-vol');
      const label = el('div', 'menu-vol-label');
      const cur = Math.round(Math.min(2, Math.max(0, state.volumes.get(m.uid) ?? 1)) * 100);
      label.appendChild(el('span', '', 'Громкость'));
      const valSpan = el('span', '', cur + '%');
      label.appendChild(valSpan);
      vol.appendChild(label);
      const range = document.createElement('input');
      range.type = 'range';
      range.min = '0'; range.max = '200'; range.step = '5'; range.value = String(cur);
      range.className = 'vol-range';
      range.addEventListener('input', () => {
        const v = parseInt(range.value, 10) / 100;
        valSpan.textContent = range.value + '%';
        state.volumes.set(m.uid, v);
        RTC.setVolume(id, v);
      });
      range.addEventListener('dblclick', () => {
        range.value = '100';
        range.dispatchEvent(new Event('input'));
      });
      vol.appendChild(range);
      items.push({ custom: vol });
    }

    if (!self && isSelfHost()) {
      items.push({ sep: true });
      items.push({
        label: 'Сделать администратором', icon: 'crown',
        onClick: async () => {
          if (await confirmDlg(
            `Назначить ${m.name} администратором? Вы перестанете быть админом: больше нельзя будет вести трансляцию и управлять комнатой.`,
            'Назначить')) {
            socket.emit('admin:transfer', { id });
          }
        },
      });
      items.push({
        label: 'Исключить из комнаты', icon: 'kick', danger: true,
        onClick: async () => {
          if (await confirmDlg(`Исключить ${m.name} из комнаты?`, 'Исключить')) {
            socket.emit('admin:kick', { id });
          }
        },
      });
    }
    if (!items.length) return;
    showMenu(items, x, y);
  }

  /* ---------- Просмотр аватара (увеличение + скачивание) ---------- */

  /* делаем аватар кликабельным: по нажатию открывается крупно, рядом —
     кнопка скачать (как у фото в чате) */
  function makeAvatarClickable(node, avatar, name, uid) {
    node.classList.add('av-clickable');
    node.addEventListener('click', (e) => {
      e.stopPropagation();
      openAvatarViewer(avatar, name, uid);
    });
  }
  App.makeAvatarClickable = makeAvatarClickable;

  /* готовим картинку для скачивания: фото — как есть; нарисованный градиент —
     рендерим в PNG (диагональный градиент + буква имени) */
  function avatarDownload(avatar, name) {
    avatar = avatarBase(avatar); // скачиваем чистую базу (без суффикса ~смайлик)
    const safe = (name || 'avatar').replace(/[^\p{L}\p{N}_-]+/gu, '_').slice(0, 32) || 'avatar';
    if (typeof avatar === 'string' && avatar.startsWith('data:image/')) {
      const ext = avatar.slice(11, 14).includes('png') ? 'png' : 'jpg';
      return { url: avatar, filename: 'avatar_' + safe + '.' + ext };
    }
    try {
      const css = (typeof avatar === 'string' && avatar.startsWith('g:'))
        ? GRADIENTS[(parseInt(avatar.slice(2), 10) || 0) % GRADIENTS.length]
        : GRADIENTS[hashStr(name || '?') % GRADIENTS.length];
      const cols = (css.match(/#[0-9a-fA-F]{3,8}/g) || ['#5b6cff', '#8a5bff']);
      const c1 = cols[cols.length - 2] || '#5b6cff';
      const c2 = cols[cols.length - 1] || '#8a5bff';
      const S = 512;
      const cv = document.createElement('canvas');
      cv.width = S; cv.height = S;
      const ctx = cv.getContext('2d');
      const g = ctx.createLinearGradient(0, 0, S, S);
      g.addColorStop(0, c1); g.addColorStop(1, c2);
      ctx.fillStyle = g; ctx.fillRect(0, 0, S, S);
      // по умолчанию аватар пустой (без буквы имени) — рисуем только градиент
      return { url: cv.toDataURL('image/png'), filename: 'avatar_' + safe + '.png' };
    } catch {
      return null;
    }
  }

  /* Просмотр аватара с листалкой: если кликнули по аватару участника, стрелками
     можно листать аватарки всех участников комнаты (галерея друзей). Если автор
     не в комнате (старое сообщение) — показываем один без стрелок. */
  let avViewList = [];   // участники для листания (объекты member)
  let avViewIdx = 0;

  function avShowRaw(avatar, name) {
    const big = $('#avBig');
    // своё фото показываем/скачиваем в полном качестве (по сети уходит сжатая версия)
    const hi = (avatar === state.avatar && state.avatarFull) ? state.avatarFull : avatar;
    fillAvatar(big, hi, name);
    $('#avName').textContent = name || '';
    const dl = $('#avDownload');
    const info = avatarDownload(hi, name);
    if (info) { dl.classList.remove('hidden'); dl.href = info.url; dl.setAttribute('download', info.filename); }
    else dl.classList.add('hidden');
  }
  function avShowMember() {
    const m = avViewList[avViewIdx];
    if (!m) { closeAvatarViewer(); return; }
    avShowRaw(m.avatar, m.name);
  }

  function openAvatarViewer(avatar, name, uid) {
    const m = uid ? memberByUid(uid) : null;
    if (m) {
      avViewList = Array.from(state.members.values())
        .sort((a, b) => (a.id === state.hostId ? -1 : 0) - (b.id === state.hostId ? -1 : 0));
      avViewIdx = Math.max(0, avViewList.findIndex((x) => x.uid === m.uid));
      avShowMember();
    } else {
      avViewList = [];
      avShowRaw(avatar, name);
    }
    const single = avViewList.length < 2;
    $('#avPrev').classList.toggle('hidden', single);
    $('#avNext').classList.toggle('hidden', single);
    $('#avatarViewer').classList.remove('hidden');
  }
  function avStep(dir) {
    if (avViewList.length < 2) return;
    avViewIdx = (avViewIdx + dir + avViewList.length) % avViewList.length;
    avShowMember();
    haptic();
  }
  App.avStep = avStep;
  function closeAvatarViewer() { $('#avatarViewer').classList.add('hidden'); avViewList = []; }
  App.closeAvatarViewer = closeAvatarViewer;

  /* ============================================================
     ПРОСМОТР КАМЕРЫ/УЧАСТНИКА (Zoom-стиль): крупно, стрелки, слежка
     ============================================================ */
  let camViewerId = null;       // чью камеру/аватар смотрим
  let camViewerFollow = false;  // авто-переключение на говорящего
  let cvBox = null;             // переиспользуемая «коробка» крупного вида (блюр-фон + кадр)

  function orderedMemberIds() {
    const ids = Array.from(state.members.keys());
    ids.sort((a, b) => (a === state.hostId ? -1 : 0) - (b === state.hostId ? -1 : 0));
    return ids;
  }

  // Размер крупного вида ПОД ПРОПОРЦИИ камеры: крупно, но не во весь экран.
  // Если кадр вертикальный (телефон) — карточка тоже вертикальная и заполняется
  // целиком (без чёрных полос). Если горизонтальный — широкая.
  function fitCvStage(arW, arH) {
    const stage = $('#cvStage');
    const ar = (arW && arH) ? arW / arH : 16 / 9;
    const maxW = Math.min(1100, window.innerWidth * 0.92);
    const maxH = window.innerHeight * 0.74;
    let w = maxW, h = w / ar;
    if (h > maxH) { h = maxH; w = h * ar; }
    stage.style.width = Math.round(w) + 'px';
    stage.style.height = Math.round(h) + 'px';
  }
  // Аватар (камера выключена) — приятная квадратная карточка по центру.
  function sizeCvAvatar() {
    const stage = $('#cvStage');
    const s = Math.round(Math.min(460, window.innerWidth * 0.86, window.innerHeight * 0.6));
    stage.style.width = s + 'px';
    stage.style.height = s + 'px';
  }
  // Пересчитать размер при изменении окна/поворота, пока вьюер открыт.
  function refitCvStage() {
    if ($('#camViewer').classList.contains('hidden')) return;
    const stage = $('#cvStage');
    if (stage.classList.contains('cv-avatar')) sizeCvAvatar();
    else if (cvBox && cvBox._fg.videoWidth) fitCvStage(cvBox._fg.videoWidth, cvBox._fg.videoHeight);
    else fitCvStage(16, 9);
  }

  // отдельная «коробка камеры» для крупного вида (блюр-фон + полный кадр)
  function cvMedia(stream) {
    if (!cvBox) {
      cvBox = el('div', 'cam-box');
      const bg = document.createElement('video');
      const fg = document.createElement('video');
      for (const v of [bg, fg]) { v.autoplay = true; v.playsInline = true; v.muted = true; }
      bg.className = 'cam-bg'; fg.className = 'cam-fg';
      cvBox.appendChild(bg); cvBox.appendChild(fg);
      cvBox._bg = bg; cvBox._fg = fg;
      // как только узнаём реальные пропорции кадра — подгоняем карточку
      const refit = () => {
        if ($('#camViewer').classList.contains('hidden')) return;
        if ($('#cvStage').classList.contains('cv-avatar')) return;
        if (fg.videoWidth && fg.videoHeight) fitCvStage(fg.videoWidth, fg.videoHeight);
      };
      fg.addEventListener('loadedmetadata', refit);
      fg.addEventListener('resize', refit);
    }
    for (const v of [cvBox._bg, cvBox._fg]) {
      if (v.srcObject !== stream) { try { v.srcObject = stream; } catch {} }
      else if (v.paused || v.ended || v.readyState === 0) { try { v.srcObject = null; v.srcObject = stream; } catch {} }
      const p = v.play(); if (p) p.catch(() => {});
    }
    return cvBox;
  }

  function openCamViewer(id, srcEl) {
    if (!state.members.has(id)) return;
    camViewerId = id;
    $('#camViewer').classList.remove('hidden');
    renderCamViewer();
    if (srcEl) flipFromTile(srcEl);   // FaceTime: вырастание из миниатюры
  }

  // анимация «вырастания» крупного вида из миниатюры (FLIP + блюр, как в FaceTime)
  function flipFromTile(srcEl) {
    const stage = $('#cvStage');
    // снять анимацию размера и применить целевой размер НЕМЕДЛЕННО, чтобы
    // FLIP считал «куда расти» от финальной карточки, а не от старого размера
    stage.style.transition = 'none';
    void stage.offsetWidth;
    const from = srcEl.getBoundingClientRect();
    const to = stage.getBoundingClientRect();
    if (!from.width || !to.width) return;
    const sx = from.width / to.width, sy = from.height / to.height;
    const dx = (from.left + from.width / 2) - (to.left + to.width / 2);
    const dy = (from.top + from.height / 2) - (to.top + to.height / 2);
    stage.style.transformOrigin = 'center';
    stage.style.transition = 'none';
    stage.style.transform = `translate(${dx}px,${dy}px) scale(${sx},${sy})`;
    stage.style.filter = 'blur(10px)';
    void stage.offsetWidth; // фиксируем стартовое состояние (надёжнее rAF)
    stage.style.transition = 'transform .44s cubic-bezier(.2,.9,.3,1.04), filter .44s ease';
    stage.style.transform = 'none';
    stage.style.filter = 'none';
    // по завершении вернуть штатный transition (плавная подгонка размера потом)
    stage.addEventListener('transitionend', () => { stage.style.transition = ''; }, { once: true });
  }

  function closeCamViewer() {
    $('#camViewer').classList.add('hidden');
    camViewerId = null;
    if (cvBox) { try { cvBox._bg.srcObject = null; cvBox._fg.srcObject = null; } catch {} }
  }
  App.closeCamViewer = closeCamViewer;

  function renderCamViewer() {
    if ($('#camViewer').classList.contains('hidden')) return;
    const m = camViewerId && state.members.get(camViewerId);
    if (!m) { closeCamViewer(); return; }
    const stage = $('#cvStage');
    const stream = (m.camOn && streamFor(m)) ? streamFor(m) : null;
    if (stream) {
      const box = cvMedia(stream);
      if (stage.firstChild !== box) { stage.textContent = ''; stage.appendChild(box); }
      stage.classList.remove('cv-avatar');
      // размер под пропорции кадра. Берём из метаданных видео, а если их ещё
      // нет — из настроек трека (доступны сразу), иначе дефолт 16:9.
      const v = cvBox._fg;
      let aw = 0, ah = 0;
      if (v.videoWidth && v.videoHeight) { aw = v.videoWidth; ah = v.videoHeight; }
      else {
        const tr = stream.getVideoTracks && stream.getVideoTracks()[0];
        const st = tr && tr.getSettings && tr.getSettings();
        if (st && st.width && st.height) { aw = st.width; ah = st.height; }
      }
      if (aw && ah) fitCvStage(aw, ah); else fitCvStage(16, 9);
    } else {
      stage.textContent = '';
      const big = avatarNode(m.avatar, m.name, 'cv-big-avatar');
      stage.appendChild(big);
      stage.classList.add('cv-avatar');
      sizeCvAvatar();
    }
    $('#cvName').textContent = m.name + (m.id === state.selfId ? ' (вы)' : '') + (m.camOn && stream ? '' : ' · камера выключена');
    $('#cvFollow').classList.toggle('active', camViewerFollow);
    // кнопка «развернуть камеру» — только для своей включённой камеры
    $('#cvFlip').classList.toggle('hidden', !(m.id === state.selfId && m.camOn && stream));
    // стрелки прячем, если участник один
    const single = state.members.size < 2;
    $('#cvPrev').classList.toggle('hidden', single);
    $('#cvNext').classList.toggle('hidden', single);
  }

  function cvStep(dir) {
    const ids = orderedMemberIds();
    if (!ids.length) return;
    let i = ids.indexOf(camViewerId);
    if (i === -1) i = 0;
    camViewerId = ids[(i + dir + ids.length) % ids.length];
    renderCamViewer();
  }

  // держим вьюер актуальным при перерисовке участников (вкл/выкл камеры, выход)
  function syncCamViewer() {
    if ($('#camViewer').classList.contains('hidden')) return;
    if (!camViewerId || !state.members.has(camViewerId)) { closeCamViewer(); return; }
    renderCamViewer();
  }

  /* ============================================================
     МИКРОФОН / КАМЕРА / ЗВУК
     ============================================================ */

  function stopMicTracks() {
    if (micStream) { micStream.getTracks().forEach((t) => t.stop()); micStream = null; }
    RTC.setMic(null);
  }

  function stopCamTracks() {
    if (camStream) { camStream.getTracks().forEach((t) => t.stop()); camStream = null; }
    RTC.setCam(null);
  }

  function mediaErrorText(e, kind) {
    const what = kind === 'mic' ? 'микрофону' : 'камере';
    if (e && (e.name === 'NotAllowedError' || e.name === 'SecurityError')) {
      return `Доступ к ${what} запрещён — разрешите его в настройках браузера`;
    }
    if (e && (e.name === 'NotFoundError' || e.name === 'OverconstrainedError')) {
      return kind === 'mic' ? 'Микрофон не найден' : 'Камера не найдена';
    }
    if (e && e.name === 'NotReadableError') {
      return kind === 'mic' ? 'Микрофон занят другим приложением' : 'Камера занята другим приложением';
    }
    return `Нет доступа к ${what}`;
  }

  async function getMic(useDenoise) {
    // Эхоподавление и АРУ — всегда системные (надёжно, в т.ч. iOS). Системное
    // шумоподавление отключаем, когда работает RNNoise (иначе двойная обработка
    // «съедает» голос); если RNNoise недоступен — оставляем системное.
    const base = { echoCancellation: true, autoGainControl: true, noiseSuppression: !useDenoise };
    if (state.devices.micId) {
      try {
        return await navigator.mediaDevices.getUserMedia({ audio: { ...base, deviceId: { exact: state.devices.micId } } });
      } catch {
        // выбранное устройство пропало — пробуем любое
      }
    }
    return navigator.mediaDevices.getUserMedia({ audio: base });
  }

  /* Дорожка микрофона для отправки участникам: захват + (на ПК/Android) прогон
     через RNNoise. На iOS и при недоступности RNNoise — системное подавление. */
  async function acquireMicTrack() {
    const useDenoise = Denoise.supported() && await Denoise.ensure();
    micStream = await getMic(useDenoise);
    const raw = micStream.getAudioTracks()[0];
    if (useDenoise) {
      const processed = await Denoise.process(raw);
      if (processed) return processed;
    }
    return raw;
  }

  let camFacing = 'user';   // фронтальная/тыловая (кнопка «развернуть камеру»)
  let camFlipped = false;   // пользователь перевернул камеру → идём по facingMode
  async function getCam() {
    const base = { width: { ideal: 1280 }, height: { ideal: 720 } };
    // явный выбор камеры в настройках уважаем, ПОКА не переворачивали фронт/тыл
    if (state.devices.camId && !camFlipped) {
      try {
        return await navigator.mediaDevices.getUserMedia({ video: { ...base, deviceId: { exact: state.devices.camId } } });
      } catch {
        // выбранное устройство пропало — пробуем по facingMode
      }
    }
    // по facingMode (на телефоне это фронталка/тыловая)
    try {
      return await navigator.mediaDevices.getUserMedia({ video: { ...base, facingMode: camFacing } });
    } catch {
      return navigator.mediaDevices.getUserMedia({ video: base });
    }
  }

  /* «развернуть камеру» — переключить фронтальную/тыловую (телефон/планшет).
     НЕ стираем выбор устройства из настроек — просто временно идём по facingMode. */
  async function flipCamera() {
    if (!state.camOn) return;
    camFacing = camFacing === 'user' ? 'environment' : 'user';
    camFlipped = true;
    haptic();
    await restartCam();
    renderCamViewer();
  }
  App.flipCamera = flipCamera;
  // явный выбор камеры в настройках отменяет «переворот» фронт/тыл
  App.clearCamFlip = () => { camFlipped = false; };

  /* Микрофон/камера с КОАЛЕСИНГОМ быстрых нажатий: getUserMedia небыстрый
     (~0.5–1 с), и раньше клики во время операции просто терялись. Теперь
     запоминаем ЖЕЛАЕМОЕ состояние (последний клик), а после завершения
     операции догоняем его — «последний клик побеждает», без застреваний.
     Кнопка «пружинит» мгновенно на каждое нажатие (визуальный отклик). */
  let micWant = false, micWantSet = false;
  let camWant = false, camWantSet = false;

  async function applyMic(want) {
    if (want) {
      RTC.warmup();
      stopMicTracks();
      RTC.setMic(await acquireMicTrack());
      state.micOn = true;
    } else {
      state.micOn = false;
      Denoise.stop();
      stopMicTracks();
    }
    socket.emit('media:state', { micOn: state.micOn });
    patchSelf({ micOn: state.micOn });
    updateControls();
    renderMembers();
    flashMic();
  }

  async function toggleMic() {
    popBtn($('#btnMic'));
    haptic();
    micWant = !(micWantSet ? micWant : state.micOn);
    micWantSet = true;
    if (micBusy) return;
    micBusy = true;
    try {
      while (micWantSet && micWant !== state.micOn) {
        const want = micWant; micWantSet = false;
        try { await applyMic(want); }
        catch (e) { toast(mediaErrorText(e, 'mic'), true); micWantSet = false; break; }
      }
    } finally { micBusy = false; }
  }

  async function applyCam(want) {
    if (want) {
      RTC.warmup();
      stopCamTracks();
      camStream = await getCam();
      RTC.setCam(camStream.getVideoTracks()[0]);
      state.camOn = true;
    } else {
      state.camOn = false;
      stopCamTracks();
    }
    socket.emit('media:state', { camOn: state.camOn });
    patchSelf({ camOn: state.camOn });
    updateControls();
    renderMembers();
  }

  async function toggleCam() {
    popBtn($('#btnCam'));
    haptic();
    camWant = !(camWantSet ? camWant : state.camOn);
    camWantSet = true;
    if (camBusy) return;
    camBusy = true;
    try {
      while (camWantSet && camWant !== state.camOn) {
        const want = camWant; camWantSet = false;
        try { await applyCam(want); }
        catch (e) { toast(mediaErrorText(e, 'cam'), true); camWantSet = false; break; }
      }
    } finally { camBusy = false; }
  }

  // глушение участников — мгновенное; защищаемся от спама уведомлений
  let deafenToastTimer = null;
  function toggleDeafen() {
    popBtn($('#btnDeafen'));
    haptic();
    state.deafened = !state.deafened;
    RTC.setDeafened(state.deafened);
    socket.emit('media:state', { deafened: state.deafened });
    patchSelf({ deafened: state.deafened });
    updateControls();
    renderMembers();
    clearTimeout(deafenToastTimer);
    deafenToastTimer = setTimeout(() => {
      toast(state.deafened ? 'Звук участников выключен' : 'Звук участников включён');
    }, 250);
  }

  async function restartMic() {
    if (!state.micOn) return;
    Denoise.stop();
    if (micStream) micStream.getTracks().forEach((t) => t.stop());
    try {
      RTC.setMic(await acquireMicTrack());
    } catch { toast('Не удалось переключить микрофон', true); }
  }

  async function restartCam() {
    if (!state.camOn) return;
    if (camStream) camStream.getTracks().forEach((t) => t.stop());
    try {
      camStream = await getCam();
      RTC.setCam(camStream.getVideoTracks()[0]);
      renderMembers();
    } catch { toast('Не удалось переключить камеру', true); }
  }

  App.restartMic = restartMic;
  App.restartCam = restartCam;
  App.renderMembers = renderMembers;

  function patchSelf(patch) {
    const me = state.members.get(state.selfId);
    if (me) Object.assign(me, patch);
  }

  function setBtnIcon(btn, name) {
    const use = btn.querySelector('use');
    if (use) use.setAttribute('href', '#i-' + name);
  }

  /* анимация-«пружинка» как в Telegram */
  function popBtn(btn) {
    if (!btn) return;
    btn.classList.remove('pop');
    void btn.offsetWidth;
    btn.classList.add('pop');
  }

  function updateControls() {
    // включён — акцентный цвет; выключен — СЕРАЯ кнопка с красной палочкой
    // перечёркивания в иконке (а не целиком красная кнопка)
    const mic = $('#btnMic');
    mic.classList.toggle('on', state.micOn);
    mic.classList.toggle('slash-off', !state.micOn);
    setBtnIcon(mic, state.micOn ? 'mic' : 'mic-off');

    const cam = $('#btnCam');
    cam.classList.toggle('on', state.camOn);
    cam.classList.toggle('slash-off', !state.camOn);
    setBtnIcon(cam, state.camOn ? 'cam' : 'cam-off');

    const deaf = $('#btnDeafen');
    deaf.classList.toggle('danger-on', state.deafened);
    setBtnIcon(deaf, state.deafened ? 'deafen-off' : 'deafen');
  }

  function flashMic() {
    const flash = $('#micFlash');
    setBtnIcon(flash, state.micOn ? 'mic' : 'mic-off');
    flash.querySelector('span').textContent = state.micOn ? 'Микрофон включён' : 'Микрофон выключен';
    flash.classList.toggle('off', !state.micOn);
    flash.classList.remove('hidden', 'fade');
    clearTimeout(micFlashTimer);
    micFlashTimer = setTimeout(() => {
      flash.classList.add('fade');
      setTimeout(() => flash.classList.add('hidden'), 400);
    }, 1500);
  }

  /* ============================================================
     СЦЕНА И ТРАНСЛЯЦИЯ
     ============================================================ */

  function activeScreenStream() {
    if (state.sharing && screenStream) return screenStream;
    if (state.screenSharerId && state.screenSharerId !== state.selfId) {
      // демка через LiveKit (SFU) — приоритетна; иначе поток из P2P-mesh
      if (liveScreen) return liveScreen;
      return remoteScreens.get(state.screenSharerId) || null;
    }
    return null;
  }

  /* ---------- Звук трансляции через отдельный <audio> ----------
     Звук демки играет НЕ через видео-элемент, а через скрытый <audio>
     в DOM. Зачем: 1) на телефонах видео-элемент глушится, когда его
     контейнер скрыт (например, переключение вкладок), а отдельный
     аудио-элемент в «отрисованном» контейнере играет надёжно;
     2) видео — только картинка (всегда muted), звук развязан от него. */
  let stageAudioEl = null;
  let stageCtx = null, stageSrc = null, stageGain = null, stageSrcKey = null, stageAudioKey = null;
  // звук временно идёт через сам видео-элемент (для PiP и нативного полного
  // экрана на iPhone — там звук должен быть «внутри» видео)
  let stageAudioToVideo = false;

  function ensureStageAudio() {
    if (stageAudioEl) return stageAudioEl;
    stageAudioEl = document.createElement('audio');
    stageAudioEl.autoplay = true;
    stageAudioEl.setAttribute('playsinline', '');
    stageAudioEl.playsInline = true;
    stageAudioEl.style.cssText = 'position:fixed;left:0;bottom:0;width:1px;height:1px;opacity:0;pointer-events:none;z-index:-1;';
    document.body.appendChild(stageAudioEl);
    return stageAudioEl;
  }

  function attachStageAudio(stream) {
    const el = ensureStageAudio();
    // свою трансляцию не слушаем; берём только аудио-дорожку потока
    const aTracks = (!state.sharing && stream) ? stream.getAudioTracks() : [];
    if (!aTracks.length) {
      el.srcObject = null;
      stageAudioKey = null;
      $('#stageUnmute').classList.add('hidden');
      return;
    }
    const key = aTracks.map((t) => t.id).join('|');
    if (stageAudioKey !== key) {
      el.srcObject = new MediaStream(aTracks);
      stageAudioKey = key;
    }
    applyStageVolume();
    const p = el.play();
    if (p) p.then(() => $('#stageUnmute').classList.add('hidden'))
           .catch(() => $('#stageUnmute').classList.remove('hidden'));
  }

  function applyStageVolume() {
    const video = $('#stageVideo');
    const vol = Math.min(2, Math.max(0, state.stageVolume));
    const muted = vol === 0; // ВАЖНО: на iPhone volume=0 игнорируется, глушим через .muted

    if (stageAudioToVideo) {
      // звук идёт через сам видео-элемент (PiP / нативный полный экран iOS)
      if (stageAudioEl) stageAudioEl.muted = true;
      if (stageGain) stageGain.gain.value = 0;
      video.muted = state.sharing ? true : muted;
      if (!state.sharing) { try { video.volume = Math.min(1, vol); } catch {} }
      return;
    }

    // обычный режим — звук через отдельный <audio>, видео без звука.
    // Как и с голосом: либо element, либо WebAudio — НИКОГДА оба сразу,
    // иначе две копии дают «робота»/эхо.
    video.muted = true;
    if (!stageAudioEl) return;
    const stream = stageAudioEl.srcObject;
    const wantWebAudio = !IS_IOS && stream && !muted && vol > 1.001; // >100%
    if (wantWebAudio) {
      try {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (AC && !stageCtx) stageCtx = new AC();
        if (stageCtx && stageSrcKey !== stageAudioKey) {
          if (stageSrc) { try { stageSrc.disconnect(); } catch {} }
          stageSrc = stageCtx.createMediaStreamSource(stream);
          stageGain = stageCtx.createGain();
          stageSrc.connect(stageGain);
          stageGain.connect(stageCtx.destination);
          stageSrcKey = stageAudioKey;
        }
        if (stageGain) {
          stageAudioEl.muted = true;      // весь звук через WebAudio — без удвоения
          stageGain.gain.value = vol;     // полная громкость (до 200%) через gain
          stageCtx.resume().catch(() => {});
          return;
        }
      } catch {}
    }
    // базовый путь — только сам <audio> (надёжно везде, в т.ч. iOS)
    if (stageGain) stageGain.gain.value = 0;
    stageAudioEl.muted = muted;
    stageAudioEl.volume = Math.min(1, vol);
  }
  App.applyStageVolume = applyStageVolume;

  /* переключение источника звука демки: видео-элемент (для PiP/fullscreen iOS)
     или отдельный <audio> (обычный режим) */
  function routeStageAudio(toVideo) {
    stageAudioToVideo = toVideo;
    applyStageVolume();
    if (!toVideo && stageAudioEl && stageAudioEl.srcObject && state.stageVolume > 0) {
      const p = stageAudioEl.play(); if (p) p.catch(() => {});
    }
  }

  /* Подключение картинки к видео-элементу (звук — отдельно). */
  function attachStage(video, stream) {
    const key = stream.getTracks().map((t) => t.id).join('|');
    if (video.srcObject !== stream) {
      video.srcObject = stream;
      video.dataset.tracksKey = key;
    } else if (video.dataset.tracksKey !== key) {
      video.srcObject = null;
      video.srcObject = stream;
      video.dataset.tracksKey = key;
    }
  }

  /* видео — картинка (в обычном режиме без звука) */
  let stagePlayToken = 0;
  async function playStage(video) {
    const token = ++stagePlayToken;
    if (!stageAudioToVideo) video.muted = true;
    try { await video.play(); }
    catch {
      if (token !== stagePlayToken) return;
      try { await video.play(); } catch {}
    }
  }

  /* жест зрителя — разблокировать звук демки и доиграть видео */
  function stageGesture() {
    if (state.sharing) return;
    const v = $('#stageVideo');
    if (v.srcObject && v.paused) v.play().catch(() => {});
    const a = stageAudioEl;
    if (a && a.srcObject) {
      a.muted = state.stageVolume === 0; // уважаем выключенный звук
      const p = a.play();
      if (p) p.then(() => $('#stageUnmute').classList.add('hidden')).catch(() => {});
    }
  }

  /* ============================================================
     РАСШИРЕНИЯ (vibeExtensions)
     Глобальные расширения в зоне сцены. Демка — первая «кнопка» лаунчера;
     прочие (доска) живут в реестре VibeExt. Одновременно активно ОДНО —
     остальные заморожены (монтаж/демонтаж в #extStage). Состояние комнатное
     (state.activeExt), приходит с сервера событием ext:state.
     ============================================================ */
  let mountedExt = null;     // id смонтированного сейчас расширения
  let launcherBuilt = false;

  // демка — первая «кнопка» лаунчера, затем расширения из реестра
  function extEntries() {
    const entries = [{
      id: 'screen', icon: 'cast', title: 'Демонстрация',
      onClick: () => startShare(),
    }];
    for (const e of VibeExt.list()) {
      entries.push({ id: e.id, icon: e.icon, title: e.title, onClick: () => startExt(e.id) });
    }
    return entries;
  }

  function ensureLauncher() {
    if (launcherBuilt) return;
    const box = $('#extLauncher');
    box.textContent = '';
    box.appendChild(VibeExt.buildLauncher(extEntries()));
    launcherBuilt = true;
  }

  // запуск/остановка расширения — только админ, через сервер (рассылка всем)
  function startExt(id) {
    if (!isSelfHost()) { toast('Расширение может запустить только админ', true); return; }
    if (!VibeExt.has(id)) return;
    socket.emit('ext:start', { ext: id }, (res) => { if (res && res.error) toast(res.error, true); });
  }
  function stopActiveExt() {
    if (!isSelfHost()) return;
    socket.emit('ext:stop');
  }

  function mountExt(id) {
    const ext = VibeExt.get(id);
    if (!ext) return;
    const stageEl = $('#extStage');
    stageEl.classList.remove('hidden'); // display:none→flex перезапускает анимацию появления
    try { ext.mount(stageEl, { isAdmin: isSelfHost(), socket, code: state.code }); }
    catch (e) { console.warn('ext mount', e); }
    mountedExt = id;
  }
  function unmountExt() {
    if (!mountedExt) return;
    const ext = VibeExt.get(mountedExt);
    try { if (ext && ext.unmount) ext.unmount(); } catch (e) { console.warn('ext unmount', e); }
    const stageEl = $('#extStage');
    stageEl.classList.add('hidden');
    stageEl.textContent = '';
    mountedExt = null;
  }

  // привести смонтированное расширение в соответствие со state.activeExt
  function syncExtMount() {
    if (mountedExt && mountedExt !== state.activeExt) unmountExt();
    if (state.activeExt && mountedExt !== state.activeExt) mountExt(state.activeExt);
  }
  App.syncExtMount = syncExtMount;
  App.isExtActive = () => !!state.activeExt;

  function renderStage() {
    const video = $('#stageVideo');
    const ph = $('#stagePlaceholder');
    const host = state.joined && isSelfHost();
    const extActive = state.joined && !!state.activeExt;
    // при активном расширении демка заморожена — поток сцены не показываем
    const stream = (state.joined && !extActive) ? activeScreenStream() : null;
    // лаунчер расширений (квадратные кнопки) — у админа, когда ничего не активно
    const showLauncher = host && !stream && !extActive;

    $('#btnNewCode').classList.toggle('hidden', !state.joined || !host);
    $('#btnStopShare').classList.toggle('hidden', !state.sharing);
    $('#btnStopExt').classList.toggle('hidden', !(extActive && host));
    // «Развернуть»: при демке — зрителям; при расширении — всем (вкл. админа на ПК).
    // PiP — только для видео-демки (у расширения видео нет).
    $('#btnFullscreen').classList.toggle('hidden', extActive ? false : (!stream || state.sharing));
    $('#btnPip').classList.toggle('hidden', !stream || state.sharing);
    // громкость трансляции — только зрителям при активном видео-потоке
    $('#stageVolWrap').classList.toggle('hidden', !stream || state.sharing);
    if (!stream || state.sharing) $('#stageVolPop').classList.add('hidden');

    const live = $('#liveChip');
    if (stream) {
      const sharer = state.members.get(state.screenSharerId);
      live.classList.remove('hidden');
      $('#liveName').textContent = state.sharing ? 'Вы в эфире' : 'В эфире · ' + (sharer ? sharer.name : '');
    } else {
      live.classList.add('hidden');
    }

    if (extActive) {
      // режим расширения: холст сцены остаётся, расширение смонтировано в #extStage;
      // видео и плейсхолдер прячем, звук демки глушим
      try { video.autoPictureInPicture = false; } catch {}
      video.srcObject = null;
      video.dataset.tracksKey = '';
      attachStageAudio(null);
      video.classList.add('hidden');
      ph.classList.add('hidden');
      $('#extLauncher').classList.add('hidden');
      $('#stageLoader').classList.add('hidden');
      $('#stageUnmute').classList.add('hidden');
    } else if (stream) {
      ph.classList.add('hidden');
      $('#extLauncher').classList.add('hidden');
      video.classList.remove('hidden');
      attachStage(video, stream);
      playStage(video);
      attachStageAudio(stream);
      // авто-PiP при сворачивании браузера (как в YouTube) — только зрителю
      try { video.autoPictureInPicture = !state.sharing; } catch {}
    } else {
      try { video.autoPictureInPicture = false; } catch {}
      video.srcObject = null;
      video.dataset.tracksKey = '';
      attachStageAudio(null);
      video.classList.add('hidden');
      ph.classList.remove('hidden');
      $('#stageUnmute').classList.add('hidden');
      if (isFs()) exitFs();
      // лаунчер расширений — админу; зрителю — статус ожидания ниже
      if (showLauncher) ensureLauncher();
      $('#extLauncher').classList.toggle('hidden', !showLauncher);
      // зритель ждёт картинку, пока админ в эфире — крутим красивый лоадер
      const connecting = !host && !!state.screenSharerId && !liveViewError;
      $('#stageLoader').classList.toggle('hidden', !connecting);
      $('.ph-icon').classList.toggle('hidden', connecting || showLauncher);
      // у админа — лаунчер расширений; у зрителя — статус показа
      $('#phTitle').classList.toggle('hidden', host);
      $('#phHint').classList.toggle('hidden', host);
      if (!host) {
        if (liveViewError) {
          $('#phTitle').textContent = 'Не удалось подключиться к трансляции';
          $('#phHint').textContent = 'Проверьте интернет или обновите страницу.';
        } else if (state.screenSharerId) {
          $('#phTitle').textContent = 'Подключаемся к трансляции…';
          $('#phHint').textContent = 'Сейчас здесь появится фильм — с картинкой и звуком.';
        } else {
          $('#phTitle').textContent = 'Ожидание трансляции';
          $('#phHint').textContent = 'Админ ещё не начал показ. Здесь появится фильм — с картинкой и звуком.';
        }
      }
    }
    scheduleUiHide();
  }

  async function startShare() {
    // 1) захват экрана: полноценные 1080p/60. Расширенные опции + запасной
    // простой вариант, если браузер их не понял (захват не должен падать).
    const rich = {
      video: {
        frameRate: { ideal: 60 },
        width: { ideal: 1920 },
        height: { ideal: 1080 },
      },
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      },
      selfBrowserSurface: 'exclude', // нельзя захватить нашу же вкладку (петля)
      systemAudio: 'include',        // звук доступен и при показе всего экрана
      surfaceSwitching: 'include',
    };
    let stream;
    try {
      stream = await navigator.mediaDevices.getDisplayMedia(rich);
    } catch (e1) {
      if (e1 && (e1.name === 'NotAllowedError' || e1.name === 'AbortError')) return; // отменено
      try {
        stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
      } catch {
        toast('Браузер не дал доступ к экрану', true);
        return;
      }
    }
    screenStream = stream;

    const aTrack = screenStream.getAudioTracks()[0];
    if (!aTrack) {
      toast('Включите галочку звука в окне выбора, иначе зрители не услышат видео', true);
    } else {
      const vt0 = screenStream.getVideoTracks()[0];
      const surface = vt0 && vt0.getSettings && vt0.getSettings().displaySurface;
      if (surface === 'monitor') {
        toast('Звук всего экрана включает и голоса друзей — они могут услышать себя. Для фильма лучше вкладка');
      }
    }

    // 2) выбираем путь демки: LiveKit (SFU) если подключён, иначе P2P.
    let via = 'p2p';
    if (LiveKitSFU.available()) {
      const ok = await LiveKitSFU.publish(state.code, state.uid, state.name, screenStream);
      if (ok) via = 'livekit';
      else toast('LiveKit недоступен — включаю прямую передачу (P2P)');
    }
    if (via === 'p2p') {
      RTC.setScreen(screenStream);
    } else {
      // LiveKit-путь: P2P-видео-дорожку не шлём, но ловим «Стоп» из браузера
      const vt = screenStream.getVideoTracks()[0];
      if (vt) vt.addEventListener('ended', () => { stopShareLocal(true); renderStage(); });
    }

    // 3) сообщаем серверу/участникам (с указанием пути). Сервер проверит, что
    // мы админ; если нет — откатываем захват.
    socket.emit('screen:start', { via }, (res) => {
      if (res && res.error) { toast(res.error, true); stopShareLocal(false); return; }
      state.sharing = true;
      state.screenVia = via;
      renderStage();
    });
  }

  function stopShareLocal(notify) {
    if (screenStream) {
      screenStream.getTracks().forEach((t) => t.stop());
      screenStream = null;
    }
    // снять публикацию из LiveKit (безопасно вызывать всегда)
    try { LiveKitSFU.unpublish(); } catch {}
    if (state.sharing) {
      state.sharing = false;
      RTC.setScreen(null);
      if (notify) socket.emit('screen:stop');
    }
    state.screenVia = 'p2p';
  }

  RTC.onScreenEnded = () => {
    stopShareLocal(true);
    renderStage();
  };

  /* видео- и аудио-дорожки трансляции приходят с разницей в миллисекунды:
     схлопываем события в одно подключение, иначе два параллельных
     перезапуска обрывали друг друга и зритель видел чёрный экран */
  let stageRefreshTimer = null;
  RTC.onScreen = (peerId, stream) => {
    remoteScreens.set(peerId, stream);
    if (state.screenSharerId !== peerId) return;
    clearTimeout(stageRefreshTimer);
    stageRefreshTimer = setTimeout(renderStage, 60);
  };

  RTC.onCam = (peerId, stream) => {
    if (stream) camStreams.set(peerId, stream);
    else camStreams.delete(peerId);
    renderMembers();
  };

  /* принят большой файл напрямую от участника (P2P, минуя сервер) */
  RTC.onFile = (peerId, f) => {
    try { Chat.addP2PFile(peerId, f); } catch (e) { console.warn('onFile', e); }
  };
  RTC.onFileProgress = (peerId, f) => {
    try { Chat.fileProgress(peerId, f); } catch (e) { console.warn('onFileProgress', e); }
  };

  /* состояние соединения с участником — обновляем точку и предупреждаем */
  const warnedPeers = new Set();
  RTC.onPeerState = (id, st) => {
    peerConnState.set(id, st);
    // точечно перекрашиваем точку без полного перерендера
    const m = state.members.get(id);
    $$(`.member-row[data-id="${id}"] .conn-dot, .member-tile[data-id="${id}"] .conn-dot`).forEach((d) => {
      d.classList.remove('conn-ok', 'conn-bad', 'conn-pending');
      if (st === 'connected' || st === 'completed') d.classList.add('conn-ok');
      else if (st === 'failed' || st === 'disconnected' || st === 'closed') d.classList.add('conn-bad');
      else d.classList.add('conn-pending');
    });
    if (st === 'connected' || st === 'completed') { warnedPeers.delete(id); return; }
    if (st === 'failed' && !warnedPeers.has(id)) {
      warnedPeers.add(id);
      toast('Не удаётся соединиться с ' + (m ? m.name : 'участником') + ' — голос и видео могут не доходить', true);
      // если точки ещё нет в DOM — перерисуем список, чтобы показать красную
      renderMembers();
    }
  };

  RTC.onSpeaking = (id, on) => {
    if (on) speaking.add(id);
    else speaking.delete(id);
    const realId = id === 'self' ? state.selfId : id;
    // точечно обновляем кольца, без полного перерендера
    $$(`.member-row[data-id="${realId}"] .avatar-wrap`).forEach((w) => w.classList.toggle('speaking', on));
    $$(`.member-tile[data-id="${realId}"]`).forEach((t) => t.classList.toggle('speaking', on));
    $$(`.fs-tile[data-id="${realId}"]`).forEach((t) => t.classList.toggle('speaking', on));
    // слежка за говорящим в просмотре камеры (Zoom-стиль)
    if (on && camViewerFollow && realId && realId !== camViewerId &&
        !$('#camViewer').classList.contains('hidden') && state.members.has(realId)) {
      camViewerId = realId;
      renderCamViewer();
    }
  };

  /* ============================================================
     ПОЛНЫЙ ЭКРАН
     ============================================================ */

  function isFs() {
    return document.fullscreenElement === $('#stage') || pseudoFs;
  }
  App.isStageFullscreen = isFs;

  function enterFs() {
    const video = $('#stageVideo');
    // iPhone: нативный полноэкранный видеоплеер — поворачивается в ландшафт
    // и заполняет экран без огромных чёрных рамок. Звук переводим в видео.
    // При активном расширении видео нет — разворачиваем сам холст сцены (ниже).
    if (IS_IOS && !state.activeExt && video.webkitEnterFullscreen && video.srcObject) {
      routeStageAudio(true);
      try { video.webkitEnterFullscreen(); return; }
      catch { routeStageAudio(false); }
    }
    const stage = $('#stage');
    if (stage.requestFullscreen) {
      stage.requestFullscreen().catch(() => enablePseudoFs());
    } else {
      enablePseudoFs();
    }
    onFsChange();
  }

  /* ---------- Картинка в картинке (как в YouTube) ---------- */
  function pipActive() {
    const v = $('#stageVideo');
    return document.pictureInPictureElement === v ||
      (v && v.webkitPresentationMode === 'picture-in-picture');
  }
  async function togglePip() {
    const v = $('#stageVideo');
    if (!v.srcObject) return;
    try {
      if (v.webkitSetPresentationMode) { // iOS Safari
        const on = v.webkitPresentationMode === 'picture-in-picture';
        if (!on) routeStageAudio(true);
        v.webkitSetPresentationMode(on ? 'inline' : 'picture-in-picture');
        return;
      }
      if (document.pictureInPictureElement) {
        await document.exitPictureInPicture();
      } else if (v.requestPictureInPicture) {
        routeStageAudio(true);
        await v.requestPictureInPicture();
      } else {
        toast('Этот браузер не поддерживает «картинку в картинке»', true);
      }
    } catch { routeStageAudio(false); }
  }

  function enablePseudoFs() {
    pseudoFs = true;
    $('#stage').classList.add('fs-fallback');
    onFsChange();
  }

  function exitFs() {
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    if (pseudoFs) {
      pseudoFs = false;
      $('#stage').classList.remove('fs-fallback');
    }
    onFsChange();
  }

  function onFsChange() {
    const fs = isFs();
    setBtnIcon($('#btnFullscreen'), fs ? 'close' : 'full');
    if (fs) renderFsStrip();
    else {
      $('#fsStrip').classList.add('hidden');
      $('#fsStrip').textContent = '';
    }
    showUi();
  }

  function renderFsStrip() {
    if (!isFs()) return;
    const strip = $('#fsStrip');
    // отвязываем потоки от старых видео перед пересборкой — иначе утечка
    strip.querySelectorAll('video').forEach((v) => { try { v.srcObject = null; } catch {} });
    strip.textContent = '';
    for (const m of state.members.values()) {
      const tile = el('div', 'fs-tile');
      tile.dataset.id = m.id;
      if (speaking.has(m.id === state.selfId ? 'self' : m.id)) tile.classList.add('speaking');
      const stream = streamFor(m);
      if (m.camOn && stream) {
        const v = document.createElement('video');
        v.autoplay = true;
        v.playsInline = true;
        v.muted = true;
        v.srcObject = stream;
        tile.appendChild(v);
      } else {
        const wrap = el('div', 'avatar-wrap');
        if (speaking.has(m.id === state.selfId ? 'self' : m.id)) wrap.classList.add('speaking');
        const av = avatarNode(m.avatar, m.name);
        av.style.width = '44px';
        av.style.height = '44px';
        av.style.fontSize = '17px';
        makeAvatarClickable(av, m.avatar, m.name, m.uid);
        wrap.appendChild(av);
        tile.appendChild(wrap);
      }
      tile.appendChild(el('div', 'fs-name', m.name));
      strip.appendChild(tile);
    }
    /* мини-кнопки управления */
    const ctrl = el('div', 'fs-ctrl');
    const micBtn = el('button', 'round-btn' + (state.micOn ? ' on' : ' slash-off'));
    micBtn.type = 'button';
    micBtn.appendChild(icon(state.micOn ? 'mic' : 'mic-off'));
    micBtn.addEventListener('click', () => { toggleMic(); popBtn(micBtn); });
    ctrl.appendChild(micBtn);
    const deafBtn = el('button', 'round-btn' + (state.deafened ? ' danger-on' : ''));
    deafBtn.type = 'button';
    deafBtn.appendChild(icon(state.deafened ? 'deafen-off' : 'deafen'));
    deafBtn.addEventListener('click', () => { toggleDeafen(); popBtn(deafBtn); });
    ctrl.appendChild(deafBtn);
    strip.appendChild(ctrl);
    showUi();
  }

  /* авто-скрытие интерфейса на сцене */
  function showUi() {
    $('#stage').classList.remove('hide-ui');
    if (isFs()) $('#fsStrip').classList.remove('hidden');
    scheduleUiHide();
  }

  function scheduleUiHide() {
    clearTimeout(uiHideTimer);
    // во время расширения интерфейс не прячем — нужны «Остановить» и контролы
    if (state.activeExt) { $('#stage').classList.remove('hide-ui'); return; }
    const hasVideo = !!activeScreenStream();
    if (!hasVideo && !isFs()) return; // без видео панель видна всегда
    uiHideTimer = setTimeout(() => {
      $('#stage').classList.add('hide-ui');
      $('#fsStrip').classList.add('hidden');
    }, 2800);
  }

  /* ============================================================
     СОБЫТИЯ СЕРВЕРА
     ============================================================ */

  socket.on('member:joined', ({ member }) => {
    state.members.set(member.id, member);
    RTC.ensurePeer(member.id);
    const savedVol = state.volumes.get(member.uid);
    if (savedVol !== undefined) RTC.setVolume(member.id, savedVol);
    renderMembers();
  });

  socket.on('member:left', ({ id }) => {
    state.members.delete(id);
    RTC.closePeer(id);
    camStreams.delete(id);
    remoteScreens.delete(id);
    releaseCamBox(id);
    peerConnState.delete(id);
    warnedPeers.delete(id);
    Chat.setTyping(id, false);
    renderMembers();
  });

  socket.on('member:update', ({ id, patch }) => {
    const m = state.members.get(id);
    if (!m) return;
    Object.assign(m, patch);
    renderMembers();
  });

  socket.on('roles:update', ({ hostId }) => {
    const wasHost = isSelfHost();
    state.hostId = hostId;
    renderMembers();
    renderStage();
    if (!wasHost && isSelfHost()) toast('Теперь вы админ комнаты');
  });

  socket.on('room:code', ({ code }) => {
    state.code = code;
    $('#codeText').textContent = code;
    history.replaceState(null, '', '?room=' + code);
    // LiveKit-комната завязана на код — при смене кода переподключаемся
    if (state.screenVia === 'livekit') {
      if (state.sharing && screenStream) {
        LiveKitSFU.publish(state.code, state.uid, state.name, screenStream).catch(() => {});
      } else {
        updateLiveView();
      }
    }
    // текстовое уведомление о смене кода приходит отдельно через chat:system
  });

  socket.on('chat:new', ({ msg }) => Chat.add(msg));
  socket.on('chat:system', (msg) => Chat.addSystem(msg));
  socket.on('ai:typing', ({ on }) => Chat.setAiTyping(!!on));
  socket.on('chat:edit', (d) => Chat.applyEdit(d));
  socket.on('chat:delete', (d) => Chat.applyDelete(d));
  socket.on('chat:react', (d) => Chat.applyReacts(d));
  socket.on('chat:pin', ({ id }) => Chat.setPinned(id));
  socket.on('chat:cleared', () => Chat.clearAll());
  socket.on('typing', ({ id, on }) => Chat.setTyping(id, on));

  socket.on('screen:state', ({ sharerId, via }) => {
    state.screenSharerId = sharerId;
    state.screenVia = via || 'p2p';
    liveViewError = false; // новое состояние трансляции — сбрасываем ошибку
    if (!sharerId && state.sharing) stopShareLocal(false);
    updateLiveView();
    renderStage();
  });

  /* активное расширение сменилось (запущено/остановлено админом) — монтируем
     или снимаем его у всех участников, синхронно */
  socket.on('ext:state', ({ ext }) => {
    const id = ext || null;
    if (state.activeExt === id) { syncExtMount(); renderStage(); return; }
    state.activeExt = id;
    syncExtMount();
    renderStage();
  });

  /* Полный перезапуск комнаты (админ): мягкий сброс к дефолту БЕЗ выхода —
     выключаем медиа, демку, расширения, чистим чат и переустанавливаем все
     WebRTC-соединения. Имена и аватарки участников сохраняются. */
  socket.on('room:restarted', (data) => {
    const by = data && data.by;
    // медиа — выкл
    state.micOn = false; state.camOn = false; state.deafened = false;
    stopMicTracks(); stopCamTracks();
    try { Denoise.stop(); } catch {}
    RTC.setDeafened(false);
    // демка — стоп
    stopShareLocal(false);
    state.screenSharerId = null; state.screenVia = 'p2p';
    liveScreen = null; liveViewError = false;
    try { LiveKitSFU.leaveView(); LiveKitSFU.unpublish(); } catch {}
    // расширение — стоп
    state.activeExt = null; unmountExt();
    // чат — очистить
    Chat.clearAll();
    closeCamViewer();
    // сбросить флаги медиа у всех участников локально (сервер уже сбросил)
    for (const m of state.members.values()) { m.micOn = false; m.camOn = false; m.deafened = false; }
    // переустановить все соединения
    RTC.closeAll();
    camStreams.clear(); clearCamBoxes(); remoteScreens.clear();
    peerConnState.clear(); warnedPeers.clear();
    for (const m of state.members.values()) if (m.id !== state.selfId) RTC.ensurePeer(m.id);
    // перерисовать интерфейс
    updateControls(); renderMembers(); renderStage();
    toast('Комната перезапущена' + (by ? ' · ' + by : ''));
  });

  socket.on('kicked', () => resetToHome('Вас исключили из комнаты'));
  socket.on('room:closed', () => resetToHome('Админ удалил комнату'));

  socket.on('rtc:signal', ({ from, data }) => RTC.handleSignal(from, data));

  socket.on('disconnect', () => {
    if (state.joined) toast('Связь потеряна, переподключение…', true);
  });

  socket.io.on('reconnect', () => {
    if (!state.joined || !state.code) return;
    RTC.closeAll();
    camStreams.clear();
    clearCamBoxes();
    remoteScreens.clear();
    socket.emit('room:join', { ...profilePayload(), code: state.code }, (res) => {
      if (!res || res.error) {
        resetToHome(res && res.error ? res.error : 'Комната закрыта');
        return;
      }
      const wasSharing = state.sharing;
      enterRoom(res);
      socket.emit('media:state', { micOn: state.micOn, camOn: state.camOn, deafened: state.deafened });
      patchSelf({ micOn: state.micOn, camOn: state.camOn, deafened: state.deafened });
      if (wasSharing && screenStream) {
        (async () => {
          // после переподключения заново выбираем путь демки
          let via = 'p2p';
          if (LiveKitSFU.available()) {
            const ok = await LiveKitSFU.publish(state.code, state.uid, state.name, screenStream);
            if (ok) via = 'livekit';
          }
          if (via === 'p2p') RTC.setScreen(screenStream);
          socket.emit('screen:start', { via }, (r) => {
            if (r && r.ok) {
              state.sharing = true;
              state.screenVia = via;
              renderStage();
            } else {
              stopShareLocal(false);
            }
          });
        })();
      }
      renderMembers();
      toast('Соединение восстановлено');
    });
  });

  /* ============================================================
     ИНТЕРФЕЙС
     ============================================================ */

  /* история обновлений (клик по табличке версии). Рамки по палитре:
     3.0-* — синие, 3.1-* — розово-пурпурные (цвет ИИ, ведь это ИИ-обновление). */
  const CHANGELOG = [
    { ver: '3.2 — preview', cls: 'cl-ext', cur: true, text: 'Глобальные расширения: запускайте функции прямо в окне просмотра. Первое расширение — совместная интерактивная доска. Чище звук в голосовом чате (шумо- и эхоподавление) и умнее ИИ.' },
    { ver: '3.1 — preview', cls: 'cl-ai', text: 'Доработали интерфейс и работу, исправили ошибки, добавили новые функции: реакции по-новому, мультивыбор, просмотр камер, удобства на телефоне.' },
    { ver: '3.1 — beta', cls: 'cl-ai', text: 'Интеграция ИИ в чат комнаты; исправление ошибок.' },
    { ver: '3.0 — preview', cls: 'cl-blue', text: 'Исправление ошибок, улучшенная оптимизация, новые функции.' },
    { ver: '3.0 — beta', cls: 'cl-blue', text: 'Глобальное переосмысление проекта; новые функции.' },
  ];
  function renderChangelog() {
    const wrap = $('#clList');
    wrap.textContent = '';
    for (const u of CHANGELOG) {
      const card = el('div', 'cl-card ' + u.cls + (u.cur ? ' cl-cur' : ''));
      const head = el('div', 'cl-head');
      const tag = el('span', 'cl-tag', 'v' + u.ver);
      head.appendChild(tag);
      if (u.cur) head.appendChild(el('span', 'cl-now', 'сейчас'));
      card.appendChild(head);
      card.appendChild(el('div', 'cl-text', u.text));
      wrap.appendChild(card);
    }
  }
  function openChangelog() { renderChangelog(); $('#changelogModal').classList.remove('hidden'); }
  function closeChangelog() { $('#changelogModal').classList.add('hidden'); }

  function initHome() {
    document.body.classList.add('on-home');
    $('#homeName').value = state.name;
    const ver = $('#verTag');
    if (ver) ver.textContent = '· ' + APP_VERSION;
    Settings.refreshPreviews();

    /* история обновлений по клику на табличку версии */
    $('#verPlate').addEventListener('click', openChangelog);
    $('#clClose').addEventListener('click', closeChangelog);
    $('#changelogModal').addEventListener('click', (e) => {
      if (e.target === $('#changelogModal')) closeChangelog();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !$('#changelogModal').classList.contains('hidden')) closeChangelog();
    });

    /* клик по аватарке — меню кастомизации (вкладки Фон / Смайлик) */
    $('#homeAvatar').addEventListener('click', () => Settings.openAvatarMenu($('#homeAvatar')));

    $('#homeName').addEventListener('input', () => {
      state.name = $('#homeName').value.trim().slice(0, 24);
      LS.set('name', state.name);
      Settings.refreshPreviews();
    });

    // код комнаты — только цифры
    $('#joinCode').addEventListener('input', (e) => {
      e.target.value = e.target.value.replace(/\D/g, '');
    });
    $('#btnCreate').addEventListener('click', () => join('create'));
    $('#joinForm').addEventListener('submit', (e) => {
      e.preventDefault();
      const code = $('#joinCode').value.replace(/\D/g, '');
      if (code.length !== 4) return toast('Код комнаты — 4 цифры', true);
      join('join', code);
    });

    /* код из ссылки */
    const fromUrl = new URLSearchParams(location.search).get('room');
    if (fromUrl) {
      $('#joinCode').value = fromUrl.replace(/\D/g, '').slice(0, 4);
      $('#joinCode').focus();
    } else {
      $('#homeName').focus();
    }

    initLogo();
  }

  /* Поведение логотипа:
     • ПК (мышь) — плавный 3D-параллакс за курсором;
     • телефоны/планшеты — вместо параллакса вращение вокруг центра при
       скролле/свайпе по логотипу, с инерцией и доводкой до вертикали;
     • клик по логотипу на всех платформах — динамичный подскок с
       увеличением (как в браузере Arc). */
  function initLogo() {
    const home = $('#home');
    const wrap = $('#logoWrap');
    const img = $('#homeLogo');
    if (!home || !wrap) return;

    // клик — подскок с увеличением (анимируем сам логотип, чтобы не спорить
    // с трансформами параллакса/вращения на контейнере)
    wrap.addEventListener('click', () => {
      const t = img || wrap;
      t.classList.remove('logo-bounce');
      void t.offsetWidth;
      t.classList.add('logo-bounce');
    });

    if (window.matchMedia('(pointer: fine)').matches) {
      // ПК: 3D-параллакс за курсором
      let tx = 0, ty = 0, cx = 0, cy = 0, raf = null;
      const tick = () => {
        cx += (tx - cx) * 0.13;
        cy += (ty - cy) * 0.13;
        wrap.style.transform =
          `rotateY(${cx * 34}deg) rotateX(${-cy * 34}deg) translate3d(${cx * 30}px, ${cy * 30}px, ${(0.5 - Math.abs(cx) - Math.abs(cy)) * 26}px)`;
        if (Math.abs(tx - cx) > 0.0008 || Math.abs(ty - cy) > 0.0008) raf = requestAnimationFrame(tick);
        else raf = null;
      };
      const kick = () => { if (!raf) raf = requestAnimationFrame(tick); };
      home.addEventListener('pointermove', (e) => {
        if (e.pointerType && e.pointerType !== 'mouse') return;
        const r = home.getBoundingClientRect();
        tx = (e.clientX - r.left) / r.width - 0.5;
        ty = (e.clientY - r.top) / r.height - 0.5;
        kick();
      });
      home.addEventListener('pointerleave', () => { tx = 0; ty = 0; kick(); });
      return;
    }

    // Телефоны/планшеты: вращение вокруг центра
    let angle = 0, vel = 0, raf = null;
    const spin = () => {
      angle += vel;
      vel *= 0.94; // трение
      if (Math.abs(vel) <= 0.05) {
        // плавно доводим до вертикали (ближайший полный оборот)
        const target = Math.round(angle / 360) * 360;
        angle += (target - angle) * 0.14;
        if (Math.abs(target - angle) < 0.08) {
          angle = target;
          wrap.style.transform = `rotate(${angle}deg)`;
          raf = null;
          return;
        }
      }
      wrap.style.transform = `rotate(${angle}deg)`;
      raf = requestAnimationFrame(spin);
    };
    const kick = () => { if (!raf) raf = requestAnimationFrame(spin); };
    const push = (d) => { vel = Math.max(-24, Math.min(24, vel + d)); kick(); };

    wrap.addEventListener('wheel', (e) => { e.preventDefault(); push(e.deltaY * 0.06); }, { passive: false });
    let sy = 0, dragging = false;
    wrap.addEventListener('touchstart', (e) => { sy = e.touches[0].clientY; dragging = true; }, { passive: true });
    wrap.addEventListener('touchmove', (e) => {
      if (!dragging) return;
      const y = e.touches[0].clientY;
      push((sy - y) * 0.5);
      sy = y;
    }, { passive: true });
    wrap.addEventListener('touchend', () => { dragging = false; });
  }

  /* ---------- Мобильные вкладки (телефоны) ---------- */
  let mobileTab = 'view';
  /* На телефоне блоки кода/ссылки/«в эфире»/громкости переезжают ИЗ верхнего
     оверлея сцены ПОД экран (вкладка «Просмотр») — чтобы не перекрывать видео.
     Кнопки «на весь экран» и PiP остаются оверлеем (снизу, по тапу). На ПК —
     всё возвращается в верхний оверлей в исходном порядке. */
  let stageControlsMobile = null;
  function layoutStageControls() {
    const mobile = window.matchMedia('(max-width: 600px)').matches;
    if (stageControlsMobile === mobile) return;
    stageControlsMobile = mobile;
    const top = $('#stageTop'), bar = $('#stageMobileBar');
    const code = $('#codeChip'), link = $('#btnCopyLink'), newc = $('#btnNewCode'),
          live = $('#liveChip'), vol = $('#stageVolWrap'), spacer = top.querySelector('.spacer');
    if (mobile) {
      // под экран: громкость (полосой), затем код, ссылка, смена кода, «в эфире»
      [vol, code, link, newc, live].forEach((e) => bar.appendChild(e));
    } else {
      // вернуть в верхний оверлей: код/ссылка/смена/лайв ДО распорки, громкость ПОСЛЕ
      [code, link, newc, live].forEach((e) => top.insertBefore(e, spacer));
      top.insertBefore(vol, spacer.nextSibling);
    }
  }

  function setMobileTab(tab) {
    if (tab === 'settings') { Settings.open(); return; } // настройки — модалкой
    mobileTab = tab;
    $('#room').dataset.tab = tab;
    $$('#mobileTabs .mtab').forEach((b) => b.classList.toggle('active', b.dataset.mtab === tab));
    if (tab === 'chat') $('#chatTabDot').classList.add('hidden');
    if (tab === 'view') {
      // вернулись к просмотру — доиграть видео (на телефоне могло встать)
      const v = $('#stageVideo');
      if (v.srcObject) v.play().catch(() => {});
    }
  }
  // уведомление о новом сообщении, когда чат не открыт (телефон)
  App.notifyChat = () => {
    if (mobileTab !== 'chat') $('#chatTabDot').classList.remove('hidden');
  };

  function initRoomUi() {
    $$('#mobileTabs .mtab').forEach((b) =>
      b.addEventListener('click', () => setMobileTab(b.dataset.mtab)));
    // разложить контролы сцены под текущий размер экрана + следить за поворотом
    layoutStageControls();
    window.addEventListener('resize', layoutStageControls);

    $('#btnLeave').addEventListener('click', async () => {
      // админу даём опцию удалить комнату при выходе (чат пропадёт у всех)
      if (state.joined && isSelfHost()) {
        const res = await confirmDlg('Выйти из комнаты?', 'Выйти',
          { checkbox: 'Удалить комнату' });
        if (res && res.ok) {
          socket.emit('room:leave', { deleteRoom: !!res.checked });
          resetToHome();
        }
        return;
      }
      if (await confirmDlg('Выйти из комнаты?', 'Выйти')) {
        socket.emit('room:leave');
        resetToHome();
      }
    });

    $('#codeChip').addEventListener('click', async () => {
      await copyText(state.code);
      toast('Код скопирован');
    });
    $('#btnCopyLink').addEventListener('click', async () => {
      await copyText(location.origin + location.pathname + '?room=' + state.code);
      toast('Ссылка-приглашение скопирована');
    });
    $('#btnNewCode').addEventListener('click', async () => {
      const raw = await promptDlg('Новый код комнаты — 4 цифры. Старые ссылки перестанут работать.', {
        placeholder: 'Например: 1234',
        maxlength: 4,
        value: '',
        digits: true,
      });
      if (raw === null) return;
      const code = raw.replace(/\D/g, '');
      if (code.length !== 4) return toast('Код — ровно 4 цифры', true);
      socket.emit('room:setcode', { code }, (res) => {
        if (res && res.error) toast(res.error, true);
      });
    });

    $('#btnMic').addEventListener('click', toggleMic);
    $('#btnCam').addEventListener('click', toggleCam);
    $('#btnDeafen').addEventListener('click', toggleDeafen);

    /* контекстное меню блока участников (ПКМ / долгое нажатие по пустой
       области блока) — там пункт «переместить вниз / вернуть вверх».
       Отдельной кнопки нет, чтобы не занимать место. */
    bindBlockMenu($('#membersCard'));
    // на телефоне нижняя лента не используется — при сужении возвращаем блок вверх
    const mqNarrow = window.matchMedia('(max-width: 600px)');
    const onNarrow = () => { if (mqNarrow.matches) setMembersBottom(false); };
    if (mqNarrow.addEventListener) mqNarrow.addEventListener('change', onNarrow);
    else if (mqNarrow.addListener) mqNarrow.addListener(onNarrow);

    /* личная громкость трансляции (зрители) */
    const stageRange = $('#stageVolRange');
    const stageVolVal = $('#stageVolVal');
    let stageVolBeforeMute = state.stageVolume > 0 ? state.stageVolume : 1;
    const setStageVolUi = () => {
      const pct = Math.round(state.stageVolume * 100);
      stageRange.value = String(pct);
      stageVolVal.textContent = pct + '%';
      const muted = state.stageVolume === 0;
      $('#stageVolIcon').setAttribute('href', muted ? '#i-volume-off' : '#i-volume');
      $('.stage-vol-chip').classList.toggle('muted', muted);
    };
    const applyStageVol = (v) => {
      state.stageVolume = Math.min(2, Math.max(0, v));
      LS.set('stageVolume', state.stageVolume);
      setStageVolUi();
      applyStageVolume();
    };
    setStageVolUi();
    // клик по значку — мгновенно выключить звук (0%) / вернуть прежний
    $('#stageMuteBtn').addEventListener('click', (e) => {
      e.stopPropagation();
      RTC.warmup();
      if (state.stageVolume > 0) {
        stageVolBeforeMute = state.stageVolume;
        applyStageVol(0);
      } else {
        applyStageVol(stageVolBeforeMute > 0 ? stageVolBeforeMute : 1);
      }
      showUi();
    });
    // клик по проценту — открыть ползунок
    $('#btnStageVol').addEventListener('click', (e) => {
      e.stopPropagation();
      RTC.warmup();
      $('#stageVolPop').classList.toggle('hidden');
      showUi();
    });
    stageRange.addEventListener('input', () => {
      const v = parseInt(stageRange.value, 10) / 100;
      if (v > 0) stageVolBeforeMute = v;
      applyStageVol(v);
    });
    stageRange.addEventListener('dblclick', () => {
      stageRange.value = '100';
      stageRange.dispatchEvent(new Event('input'));
    });
    // клик мимо попапа — закрыть
    document.addEventListener('pointerdown', (e) => {
      const wrap = $('#stageVolWrap');
      if (wrap && !wrap.contains(e.target)) $('#stageVolPop').classList.add('hidden');
    });

    /* громкая связь — только на сенсорных устройствах
       (на iOS WebAudio глушит удалённые потоки, поэтому там скрыта) */
    const speakerBtn = $('#btnSpeaker');
    if (IS_TOUCH && !IS_IOS) {
      speakerBtn.classList.remove('hidden');
      let loud = !!LS.get('loud', false);
      const applyLoudUi = () => {
        speakerBtn.classList.toggle('on', loud);
        speakerBtn.title = loud ? 'Выключить громкую связь' : 'Громкая связь';
      };
      if (loud) RTC.setLoud(true);
      applyLoudUi();
      speakerBtn.addEventListener('click', () => {
        loud = !loud;
        LS.set('loud', loud);
        RTC.setLoud(loud);
        applyLoudUi();
        popBtn(speakerBtn);
        toast(loud ? 'Громкая связь включена' : 'Громкая связь выключена');
      });
    }

    /* трансляция (запускается из лаунчера расширений) */
    $('#btnStopShare').addEventListener('click', () => {
      stopShareLocal(true);
      renderStage();
    });

    /* остановить активное расширение → возврат в лаунчер (только админ) */
    $('#btnStopExt').addEventListener('click', stopActiveExt);

    /* полный экран */
    $('#btnFullscreen').addEventListener('click', () => (isFs() ? exitFs() : enterFs()));
    document.addEventListener('fullscreenchange', onFsChange);
    $('#stageVideo').addEventListener('dblclick', () => {
      if (state.sharing) return;
      isFs() ? exitFs() : enterFs();
    });

    /* картинка в картинке */
    $('#btnPip').addEventListener('click', togglePip);
    const sv = $('#stageVideo');
    // при ВХОДЕ в PiP (в т.ч. авто-PiP при сворачивании браузера) звук должен
    // идти ИЗ видео-окошка, иначе в PiP было бы тихо (звук демки — отдельный <audio>)
    sv.addEventListener('enterpictureinpicture', () => { if (!state.sharing) routeStageAudio(true); });
    // когда выходим из PiP / нативного полного экрана iOS — вернуть звук в <audio>
    sv.addEventListener('leavepictureinpicture', () => routeStageAudio(false));
    sv.addEventListener('webkitendfullscreen', () => routeStageAudio(false));
    sv.addEventListener('webkitpresentationmodechanged', () => {
      if (sv.webkitPresentationMode === 'inline') routeStageAudio(false);
    });

    /* движение мыши/касание — показать интерфейс */
    const stage = $('#stage');
    stage.addEventListener('mousemove', showUi);
    stage.addEventListener('touchstart', showUi, { passive: true });
    stage.addEventListener('click', showUi);

    /* любой жест — включаем звук и доигрываем видео (важно для телефонов) */
    ['pointerdown', 'touchstart', 'touchend', 'click'].forEach((ev) =>
      document.addEventListener(ev, stageGesture, { capture: true, passive: true }));

    /* горячая клавиша V — микрофон */
    document.addEventListener('keydown', (e) => {
      if (e.code !== 'KeyV' || !state.joined) return;
      const t = e.target;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
      e.preventDefault();
      toggleMic();
    });

    $('#stageUnmute').addEventListener('click', () => {
      RTC.warmup();
      stageGesture();
    });

    /* просмотр аватара */
    $('#avClose').addEventListener('click', closeAvatarViewer);
    $('#avPrev').addEventListener('click', (e) => { e.stopPropagation(); avStep(-1); });
    $('#avNext').addEventListener('click', (e) => { e.stopPropagation(); avStep(1); });
    $('#avatarViewer').addEventListener('click', (e) => {
      if (e.target === $('#avatarViewer')) closeAvatarViewer();
    });
    document.addEventListener('keydown', (e) => {
      if ($('#avatarViewer').classList.contains('hidden')) return;
      if (e.key === 'Escape') closeAvatarViewer();
      else if (e.key === 'ArrowLeft') avStep(-1);
      else if (e.key === 'ArrowRight') avStep(1);
    });

    /* просмотр камеры/участника (Zoom-стиль) */
    $('#cvClose').addEventListener('click', closeCamViewer);
    window.addEventListener('resize', refitCvStage);   // поворот/ресайз — подгоняем
    $('#cvFlip').addEventListener('click', () => flipCamera());
    $('#cvPrev').addEventListener('click', () => cvStep(-1));
    $('#cvNext').addEventListener('click', () => cvStep(1));
    $('#cvFollow').addEventListener('click', () => {
      camViewerFollow = !camViewerFollow;
      $('#cvFollow').classList.toggle('active', camViewerFollow);
      haptic();
      // при включении сразу прыгаем на того, кто сейчас говорит (если есть)
      if (camViewerFollow) {
        for (const sid of speaking) {
          const real = sid === 'self' ? state.selfId : sid;
          if (real && real !== camViewerId && state.members.has(real)) { camViewerId = real; renderCamViewer(); break; }
        }
      }
    });
    $('#camViewer').addEventListener('click', (e) => {
      if (e.target === $('#camViewer')) closeCamViewer();
    });
    document.addEventListener('keydown', (e) => {
      if ($('#camViewer').classList.contains('hidden')) return;
      if (e.key === 'Escape') closeCamViewer();
      else if (e.key === 'ArrowLeft') cvStep(-1);
      else if (e.key === 'ArrowRight') cvStep(1);
    });
  }

  /* ============================================================
     СТАРТ
     ============================================================ */

  // LiveKit (SFU для демки): узнаём у сервера, включён ли, и навешиваем колбэки.
  // Если выключен/не загрузился — всё работает по P2P-пути, как раньше.
  LiveKitSFU.onStream = (s) => { liveScreen = s; if (s) liveViewError = false; renderStage(); };
  LiveKitSFU.onViewFailed = () => { liveScreen = null; liveViewError = true; renderStage(); };
  LiveKitSFU.onPublishFailed = () => {
    // публикация в LiveKit отвалилась в эфире → переключаем всех на P2P
    if (state.sharing && screenStream) {
      RTC.setScreen(screenStream);
      state.screenVia = 'p2p';
      socket.emit('screen:start', { via: 'p2p' });
      toast('LiveKit прервался — перешли на прямую передачу (P2P)', true);
    }
  };
  LiveKitSFU.init();

  Settings.init();
  Chat.init();
  initHome();
  initRoomUi();
  updateControls();

  window.addEventListener('beforeunload', () => {
    if (state.joined) socket.emit('room:leave');
  });
})();
