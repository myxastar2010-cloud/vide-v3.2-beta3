'use strict';

/*
 * LiveKit Cloud (SFU) — путь демонстрации экрана для идеального качества на
 * любом числе зрителей и на слабых устройствах.
 *
 * Почему SFU лучше P2P-mesh для демки: в mesh шарер кодирует видео ЗАНОВО для
 * каждого зрителя — это перегружает CPU и режет качество при 3+ зрителях. В
 * SFU шарер кодирует ОДИН раз (с VP9 SVC — несколькими слоями качества внутри
 * одного потока), а сервер LiveKit раздаёт каждому зрителю ровно тот слой,
 * который тянет его сеть. Итог: стабильный 1080p60, без фризов, адаптивно.
 *
 * Голос и камеры остаются на проверенном P2P (низкий трафик, мгновенно, и не
 * расходует бесплатный лимит LiveKit). LiveKit подключается ЛЕНИВО — только
 * когда идёт демонстрация.
 *
 * Если переменные LiveKit на сервере не заданы (config.enabled=false) или SDK
 * не загрузился — модуль «выключен», и сайт работает по старому P2P-пути.
 * Любой сбой подключения/публикации → откат на P2P (см. app.js).
 */
const LiveKitSFU = (() => {
  let enabled = false;        // включён на сервере (есть ключи)
  let url = null;             // wss-URL проекта LiveKit
  let room = null;            // текущее соединение с комнатой LiveKit
  let roomName = null;        // имя комнаты LiveKit (= код Vibe)
  let publishing = false;
  let watchIdentity = null;   // чью демку смотрим (identity = uid шарера)
  let pubTracks = [];         // опубликованные нами дорожки (для снятия)

  const api = {
    onStream: () => {},       // (MediaStream|null) — поток демки от шарера
    onPublishFailed: () => {},// публикация в LiveKit не удалась → откат на P2P
    onViewFailed: () => {},   // просмотр через LiveKit не удался → откат на P2P
  };

  function LK() { return window.LivekitClient || null; }
  function ready() { return enabled && !!LK(); }

  /* Спрашиваем сервер, включён ли LiveKit (до старта демки выбираем путь). */
  async function init() {
    try {
      const r = await fetch('/livekit/config');
      const j = await r.json();
      enabled = !!(j && j.enabled);
      url = j && j.url;
    } catch { enabled = false; }
    return enabled;
  }

  async function getToken(roomCode, identity, name) {
    const r = await fetch('/livekit/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ room: roomCode, identity, name }),
    });
    if (!r.ok) throw new Error('token-http-' + r.status);
    const j = await r.json();
    if (!j.token) throw new Error('no-token');
    return j;
  }

  /* Единое соединение с комнатой LiveKit (и для публикации, и для просмотра).
     adaptiveStream — автоматически подбирает качество приёма под видимый
     размер и сеть; dynacast — сервер не гоняет слои, которые никто не смотрит. */
  async function ensureRoom(roomCode, identity, name) {
    if (room && roomName === roomCode &&
        room.state !== 'disconnected') return room;
    await disconnect();
    const lk = LK();
    const { token, url: tokUrl } = await getToken(roomCode, identity, name);
    const r = new lk.Room({
      adaptiveStream: true,
      dynacast: true,
      // высокое качество демки по умолчанию; SFU сам отдаст слабым меньше
      publishDefaults: {
        videoCodec: 'vp9',
        dtx: false,
        red: true,
      },
    });
    bindRoomEvents(r);
    await r.connect(tokUrl || url, token, { autoSubscribe: true });
    room = r;
    roomName = roomCode;
    return r;
  }

  function bindRoomEvents(r) {
    const lk = LK();
    const RE = lk.RoomEvent;
    r.on(RE.TrackSubscribed, () => rebuildWatched());
    r.on(RE.TrackUnsubscribed, () => rebuildWatched());
    r.on(RE.ParticipantConnected, () => rebuildWatched());
    r.on(RE.Disconnected, () => {
      // соединение упало: если мы смотрели — сообщим, чтобы откатиться на P2P
      if (watchIdentity) api.onViewFailed();
      if (publishing) api.onPublishFailed();
    });
  }

  /* Собрать поток демки наблюдаемого участника из подписанных дорожек. */
  function rebuildWatched() {
    if (!room || !watchIdentity) return;
    let part = null;
    const parts = room.remoteParticipants || room.participants;
    if (parts && parts.forEach) {
      parts.forEach((p) => { if (p.identity === watchIdentity) part = p; });
    }
    if (!part) { api.onStream(null); return; }
    const tracks = [];
    const pubs = part.trackPublications || part.tracks;
    if (pubs && pubs.forEach) {
      pubs.forEach((pub) => {
        const t = pub.track;
        if (t && t.mediaStreamTrack) tracks.push(t.mediaStreamTrack);
      });
    }
    if (!tracks.length) { api.onStream(null); return; }
    api.onStream(new MediaStream(tracks));
  }

  /* ---------- Публикация (шарер) ---------- */

  async function publish(roomCode, identity, name, stream) {
    if (!ready()) return false;
    const lk = LK();
    try {
      const r = await ensureRoom(roomCode, identity, name);
      const v = stream.getVideoTracks()[0] || null;
      const a = stream.getAudioTracks()[0] || null;
      pubTracks = [];
      if (v) {
        // contentHint 'motion' — кодеру: это видео/фильм, приоритет плавности
        // над пиксельной детализацией (меньше рывков на динамичных сценах)
        try { v.contentHint = 'motion'; } catch {}
        const p = await r.localParticipant.publishTrack(v, {
          source: lk.Track.Source.ScreenShare,
          name: 'screen',
          // VP9 SVC: один кодек, несколько слоёв качества → сервер режет слабым
          // зрителям без доп. нагрузки на шарера.
          videoCodec: 'vp9',
          scalabilityMode: 'L3T3_KEY',
          // 1080p / 60 fps (как просил пользователь). Высокий потолок битрейта
          // — резкая картинка без пикселизации; adaptiveStream сам отдаст слабым
          // зрителям слой пониже, не трогая сильных.
          videoEncoding: { maxBitrate: 10000000, maxFramerate: 60 },
          // приоритет — НЕ ронять кадры (плавность важнее, чем удержать
          // максимальное разрешение в пиках нагрузки)
          degradationPreference: 'maintain-framerate',
        });
        pubTracks.push(p);
      }
      if (a) {
        try {
          const pa = await r.localParticipant.publishTrack(a, {
            source: lk.Track.Source.ScreenShareAudio,
            name: 'screenAudio',
            dtx: false, red: true,
            audioPreset: { maxBitrate: 256000 },
          });
          pubTracks.push(pa);
        } catch (e) { console.warn('LiveKit screenAudio publish', e); }
      }
      publishing = true;
      return true;
    } catch (e) {
      console.warn('LiveKit publish failed', e);
      await unpublish();
      return false;
    }
  }

  async function unpublish() {
    publishing = false;
    if (room && room.localParticipant) {
      for (const p of pubTracks) {
        try {
          const tr = p && p.track ? p.track : p;
          if (tr) await room.localParticipant.unpublishTrack(tr.mediaStreamTrack || tr, true);
        } catch {}
      }
    }
    pubTracks = [];
    if (!watchIdentity) await disconnect();
  }

  /* ---------- Просмотр (зритель) ---------- */

  async function view(roomCode, identity, name, sharerIdentity) {
    if (!ready()) return false;
    try {
      watchIdentity = sharerIdentity;
      await ensureRoom(roomCode, identity, name);
      rebuildWatched();
      return true;
    } catch (e) {
      console.warn('LiveKit view failed', e);
      watchIdentity = null;
      api.onViewFailed();
      return false;
    }
  }

  async function leaveView() {
    watchIdentity = null;
    api.onStream(null);
    if (!publishing) await disconnect();
  }

  async function disconnect() {
    if (room) {
      try { await room.disconnect(); } catch {}
    }
    room = null;
    roomName = null;
  }

  return {
    init, available: ready, publish, unpublish, view, leaveView, disconnect,
    isEnabled: () => enabled,
    set onStream(fn) { api.onStream = fn; },
    set onPublishFailed(fn) { api.onPublishFailed = fn; },
    set onViewFailed(fn) { api.onViewFailed = fn; },
  };
})();
