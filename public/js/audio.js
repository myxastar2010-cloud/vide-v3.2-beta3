'use strict';

/*
 * Denoise — профессиональное шумоподавление исходящего микрофона (RNNoise).
 *
 * Эхоподавление делает системный движок браузера (getUserMedia
 * echoCancellation:true, тот же AEC, что в веб-версиях Zoom/Meet) — это
 * надёжнее и качественнее любого ручного WebAudio-эхоканцеллера, которому
 * пришлось бы где-то брать опорный сигнал колонок.
 *
 * Шумоподавление: лёгкая нейросеть RNNoise (через WebAssembly + AudioWorklet)
 * отделяет голос от фона (клавиатура, улица, чужие голоса), как в Discord.
 * Грузится ЛЕНИВО с CDN при первом включении микрофона.
 *
 * ⚠️ iOS: НЕ создаём AudioContext (выстраданный урок — активный AudioContext
 * переводит аудио-сессию Safari в режим playback и ОТКЛЮЧАЕТ системное
 * эхоподавление микрофона → собеседник в наушниках слышит себя). Поэтому на
 * iPhone/iPad полагаемся только на системные подавление и эхоподавление —
 * они там и так на уровне. RNNoise — только на ПК/Android.
 *
 * Цепочка (ПК/Android): mic(track, уже с AEC+AGC) → MediaStreamSource →
 * RnnoiseWorkletNode → MediaStreamDestination → очищенная дорожка зрителям.
 */
const Denoise = (() => {
  const IS_IOS = /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

  const VER = '0.3.5';
  const BASE = 'https://cdn.jsdelivr.net/npm/@sapphi-red/web-noise-suppressor@' + VER + '/dist/';
  const MODULE_URL = 'https://esm.sh/@sapphi-red/web-noise-suppressor@' + VER;
  const LOAD_TIMEOUT = 15000;

  let enabled = true;       // пользовательский тумблер (настройки)
  let ctx = null, node = null, dest = null, src = null;
  let ready = false;        // worklet+wasm+node готовы
  let setupPromise = null;

  // RNNoise возможен: не iOS, включено в настройках, есть WebAudio + AudioWorklet
  function supported() {
    if (IS_IOS || !enabled) return false;
    return !!(window.AudioContext || window.webkitAudioContext) && typeof AudioWorkletNode !== 'undefined';
  }

  function withTimeout(p) {
    return Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), LOAD_TIMEOUT))]);
  }

  // лениво и один раз: грузим модуль/wasm/worklet, поднимаем узлы
  async function ensure() {
    if (ready) return true;
    if (!supported()) return false;
    if (!setupPromise) {
      setupPromise = (async () => {
        const AC = window.AudioContext || window.webkitAudioContext;
        ctx = new AC();
        const mod = await withTimeout(import(MODULE_URL));
        const wasm = await withTimeout(mod.loadRnnoise({ url: BASE + 'rnnoise.wasm', simdUrl: BASE + 'rnnoise_simd.wasm' }));
        await withTimeout(ctx.audioWorklet.addModule(BASE + 'rnnoise/workletProcessor.js'));
        node = new mod.RnnoiseWorkletNode(ctx, { wasmBinary: wasm, maxChannels: 1 });
        dest = ctx.createMediaStreamDestination();
        node.connect(dest);
        ready = true;
        return true;
      })().catch((e) => {
        console.warn('RNNoise недоступен, остаёмся на системном шумоподавлении:', e && e.message || e);
        // частичную инициализацию сворачиваем, чтобы не течь
        try { if (ctx) ctx.close(); } catch {}
        ctx = null; node = null; dest = null; ready = false; setupPromise = null;
        return false;
      });
    }
    return setupPromise;
  }

  /* Прогнать дорожку микрофона через RNNoise. Возвращает ОЧИЩЕННУЮ дорожку,
     либо null — тогда вызывающий шлёт исходную (с системным подавлением). */
  async function process(track) {
    if (!supported()) return null;
    const ok = await ensure();
    if (!ok || !ctx || !node || !dest) return null;
    try {
      try { await ctx.resume(); } catch {}
      if (src) { try { src.disconnect(); } catch {} src = null; }
      src = ctx.createMediaStreamSource(new MediaStream([track]));
      src.connect(node);
      return dest.stream.getAudioTracks()[0] || null;
    } catch (e) {
      console.warn('RNNoise process', e);
      return null;
    }
  }

  // приостановить обработку (микрофон выключили) — узлы и контекст живут для повторного включения
  function stop() {
    if (src) { try { src.disconnect(); } catch {} src = null; }
  }

  // полностью освободить ресурсы (выход из комнаты)
  function destroy() {
    stop();
    if (node) { try { node.disconnect(); } catch {} }
    if (ctx) { try { ctx.close(); } catch {} }
    ctx = null; node = null; dest = null; src = null; ready = false; setupPromise = null;
  }

  function setEnabled(v) { enabled = !!v; }
  function isEnabled() { return enabled; }

  return { supported, ensure, process, stop, destroy, setEnabled, isEnabled, isIOS: () => IS_IOS };
})();
