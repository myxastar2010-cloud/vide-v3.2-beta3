'use strict';

/* ---------- DOM-помощники ---------- */

const $ = (sel, root) => (root || document).querySelector(sel);
const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));

/* Тактильный отклик (вибрация) — как в Telegram. Только на сенсорных
   устройствах, которые это поддерживают (на ПК navigator.vibrate нет/игнор).
   Короткий импульс по умолчанию; для разных событий можно передать длительность
   или паттерн. Тихо проглатывает ошибки (iOS Safari не поддерживает vibrate). */
const HAPTIC_TOUCH = (typeof matchMedia === 'function') && matchMedia('(pointer: coarse)').matches;
function haptic(pattern) {
  if (!HAPTIC_TOUCH) return;
  try { if (navigator.vibrate) navigator.vibrate(pattern == null ? 8 : pattern); } catch {}
}

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

function icon(name, small) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', small ? 'ic ic-s' : 'ic');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', '#i-' + name);
  svg.appendChild(use);
  return svg;
}

/* ---------- Аватары ---------- */

function gradientCss(idx) {
  return GRADIENTS[Math.abs(idx) % GRADIENTS.length];
}

function hashStr(s) {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return Math.abs(h);
}

/* avatar: "g:N" или dataURL; name — для буквы и запасного градиента */
function avatarNode(avatar, name, extraClass) {
  const node = el('div', 'avatar' + (extraClass ? ' ' + extraClass : ''));
  fillAvatar(node, avatar, name);
  return node;
}

/* Аватар: «база» + необязательный «~смайлик».
   База: "g:N" (градиент) или dataURL (фото). Смайлик НЕЗАВИСИМ от фона —
   накладывается и на градиент (вместо буквы), и на загруженное фото.
   В base64/«g:N» символа «~» нет, поэтому делим по первому «~» безопасно. */
function avatarBase(av) {
  if (typeof av !== 'string') return '';
  const i = av.indexOf('~');
  return i === -1 ? av : av.slice(0, i);
}
function avatarEmoji(av) {
  if (typeof av !== 'string') return '';
  const i = av.indexOf('~');
  return i === -1 ? '' : av.slice(i + 1);
}
function avatarBgIndex(av) {
  const b = avatarBase(av);
  return b.startsWith('g:') ? (parseInt(b.slice(2), 10) || 0) : -1;
}

function fillAvatar(node, avatar, name) {
  node.textContent = '';
  node.style.background = '';
  node.classList.remove('av-emoji');
  const base = avatarBase(avatar);
  const emoji = avatarEmoji(avatar);
  if (base.startsWith('data:image/')) {
    const img = new Image();
    img.src = base;
    img.alt = '';
    node.appendChild(img);
    if (emoji) {            // смайлик поверх фото (отдельным слоем)
      node.appendChild(el('span', 'av-emoji-overlay', emoji));
      node.classList.add('av-emoji');
    }
  } else {
    let idx = hashStr(name || '?');
    if (base.startsWith('g:')) idx = parseInt(base.slice(2), 10) || 0;
    node.style.background = gradientCss(idx);
    // по умолчанию аватар пустой (только градиент); буква имени больше не рисуется,
    // но смайлик поверх градиента по-прежнему можно поставить
    if (emoji) { node.textContent = emoji; node.classList.add('av-emoji'); }
    else node.textContent = '';
  }
}

/* ---------- Свайп-вкладки (кастомизация) ----------
   Шапка-переключатель + лента панелей. Листается свайпом пальцем, тягой мыши
   или кликом по вкладке, с анимацией. Высота фиксирована (равные блоки —
   контент под вкладками не «прыгает»). tabs: [{icon,label,fill(pane)}]. */
function makeSwipeTabs(tabs, startIndex) {
  let cur = startIndex || 0;
  const root = el('div', 'swt');
  const head = el('div', 'swt-head');
  const view = el('div', 'swt-view');
  const track = el('div', 'swt-track');
  const tabBtns = [];
  tabs.forEach((t, i) => {
    const tab = el('button', 'swt-tab' + (i === cur ? ' active' : ''));
    tab.type = 'button';
    if (t.icon) tab.appendChild(icon(t.icon, true));
    if (t.label) tab.appendChild(el('span', '', t.label));
    tab.addEventListener('click', () => go(i));
    head.appendChild(tab);
    tabBtns.push(tab);
    const pane = el('div', 'swt-pane');
    t.fill(pane);
    track.appendChild(pane);
  });
  view.appendChild(track);
  root.appendChild(head);
  root.appendChild(view);

  function layout(anim) {
    track.style.transition = anim ? 'transform .34s cubic-bezier(.22,.9,.3,1.1)' : 'none';
    track.style.transform = 'translateX(' + (-cur * 100) + '%)';
    track.style.filter = '';
    tabBtns.forEach((b, i) => b.classList.toggle('active', i === cur));
  }
  function go(i) {
    const next = Math.max(0, Math.min(tabs.length - 1, i));
    if (next === cur) { layout(true); return; }
    cur = next;
    layout(true);
    // динамичная анимация: лёгкий блюр+проявление поверх слайда (Apple-стиль)
    track.classList.remove('swt-go'); void track.offsetWidth; track.classList.add('swt-go');
    haptic();
  }

  // СВАЙП ТОЛЬКО ПО ШАПКЕ ВКЛАДОК (не по содержимому). Захват указателя — лишь
  // когда РЕАЛЬНО тащим (порог 8px), иначе на ПК ломался клик по вкладке.
  let down = false, sx = 0, dx = 0, w = 0, dragging = false, pid = null;
  head.addEventListener('pointerdown', (e) => {
    down = true; dragging = false; sx = e.clientX; dx = 0;
    w = view.clientWidth || head.clientWidth; pid = e.pointerId;
  });
  head.addEventListener('pointermove', (e) => {
    if (!down) return;
    dx = e.clientX - sx;
    if (!dragging) {
      if (Math.abs(dx) < 8) return;          // ещё не свайп — не мешаем клику
      dragging = true; track.style.transition = 'none';
      try { head.setPointerCapture(pid); } catch {}
    }
    track.style.transform = 'translateX(calc(' + (-cur * 100) + '% + ' + dx + 'px))';
  });
  const end = () => {
    if (!down) return; down = false;
    if (dragging) {
      if (Math.abs(dx) > w * 0.16) go(cur + (dx < 0 ? 1 : -1)); else layout(true);
    }
    dragging = false;
  };
  head.addEventListener('pointerup', end);
  head.addEventListener('pointercancel', end);

  layout(false);
  root.goTab = go;
  return root;
}

/* ---------- Тосты ---------- */

function toast(text, isErr) {
  const wrap = $('#toasts');
  const t = el('div', 'toast' + (isErr ? ' err' : ''), text);
  wrap.appendChild(t);
  setTimeout(() => {
    t.classList.add('out');
    setTimeout(() => t.remove(), 320);
  }, 2600);
}

/* ---------- Подтверждение ---------- */

/* Подтверждение. Обычно возвращает true/false. Если передан opts.checkbox
   (текст), показывает галочку и возвращает { ok, checked } — для случаев вроде
   «Выйти [✓ удалить комнату]». */
function confirmDlg(text, yesLabel, opts) {
  opts = opts || {};
  return new Promise((resolve) => {
    const wrap = $('#confirmModal');
    $('#confirmText').textContent = text;
    $('#confirmYes').textContent = yesLabel || 'Да';
    const row = $('#confirmCheckRow');
    const box = $('#confirmCheck');
    if (opts.checkbox) {
      $('#confirmCheckLabel').textContent = opts.checkbox;
      box.checked = !!opts.checkboxDefault;
      row.classList.remove('hidden');
    } else {
      row.classList.add('hidden');
      box.checked = false;
    }
    wrap.classList.remove('hidden');
    const done = (ok) => {
      wrap.classList.add('hidden');
      $('#confirmYes').onclick = $('#confirmNo').onclick = wrap.onclick = null;
      resolve(opts.checkbox ? { ok, checked: box.checked } : ok);
    };
    $('#confirmYes').onclick = () => done(true);
    $('#confirmNo').onclick = () => done(false);
    wrap.onclick = (e) => { if (e.target === wrap) done(false); };
  });
}

/* ---------- Ввод значения ---------- */

function promptDlg(text, opts) {
  opts = opts || {};
  return new Promise((resolve) => {
    const wrap = $('#promptModal');
    $('#promptText').textContent = text;
    const input = $('#promptInput');
    input.value = opts.value || '';
    input.placeholder = opts.placeholder || '';
    input.maxLength = opts.maxlength || 60;
    // числовой режим: мобильная цифровая клавиатура + фильтр нецифр
    input.inputMode = opts.digits ? 'numeric' : 'text';
    input.oninput = opts.digits ? () => { input.value = input.value.replace(/\D/g, ''); } : null;
    wrap.classList.remove('hidden');
    setTimeout(() => input.focus(), 50);
    const done = (val) => {
      wrap.classList.add('hidden');
      $('#promptYes').onclick = $('#promptNo').onclick = wrap.onclick = input.onkeydown = input.oninput = null;
      resolve(val);
    };
    $('#promptYes').onclick = () => done(input.value.trim());
    $('#promptNo').onclick = () => done(null);
    wrap.onclick = (e) => { if (e.target === wrap) done(null); };
    input.onkeydown = (e) => {
      if (e.key === 'Enter') { e.preventDefault(); done(input.value.trim()); }
      if (e.key === 'Escape') done(null);
    };
  });
}

/* ---------- Контекстное меню ---------- */

let menuCleanup = null;

function hideMenu() {
  const menu = $('#menu');
  menu.classList.add('hidden');
  menu.textContent = '';
  if (menuCleanup) { menuCleanup(); menuCleanup = null; }
}

/*
 * items: массив из
 *   { label, icon, danger, onClick }
 *   { sep: true }
 *   { custom: HTMLElement }
 */
function showMenu(items, x, y, opts) {
  hideMenu();
  const menu = $('#menu');
  const reactions = opts && opts.reactions;
  menu.classList.toggle('has-reacts', !!reactions);

  // Панель реакций НАД меню — горизонтальная карусель (как в Telegram): лента
  // листается колесом/свайпом, кнопка «развернуть» зафиксирована справа,
  // реакции выезжают из-за неё, края затухают градиентной маской. Раскрытие —
  // та же лента, но перенесённая рядами (вертикальная прокрутка).
  let reactBar = null;
  if (reactions) {
    reactBar = el('div', 'menu-react-bar');
    const scroll = el('div', 'rb-scroll');
    const list = reactions.list || [];
    list.forEach((e) => {
      const b = el('button', 'rb-emoji', e);
      b.type = 'button';
      b.addEventListener('click', () => { hideMenu(); reactions.onPick(e); });
      scroll.appendChild(b);
    });
    reactBar.appendChild(scroll);

    const exp = el('button', 'rb-expand');
    exp.type = 'button';
    exp.title = 'Все реакции';
    exp.appendChild(icon('chevron-down', true));
    reactBar.appendChild(exp);

    // колесо мыши → горизонтальная прокрутка ленты (только в мини-режиме)
    scroll.addEventListener('wheel', (e) => {
      if (reactBar.classList.contains('expanded')) return;
      if (Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
      e.preventDefault();
      scroll.scrollLeft += e.deltaY;
    }, { passive: false });

    // развернуть/свернуть: мини = карусель в строку, раскрытое = реакции рядами
    exp.addEventListener('click', (ev) => {
      ev.stopPropagation();
      reactBar.classList.toggle('expanded');
      requestAnimationFrame(place);   // размеры меняются — удерживаем в экране
    });
    menu.appendChild(reactBar);
  }

  // тело меню (действия). При наличии панели реакций — в своей «таблетке»
  const body = reactions ? el('div', 'menu-body') : menu;
  for (const it of items) {
    if (!it) continue;
    if (it.sep) { body.appendChild(el('div', 'menu-sep')); continue; }
    if (it.custom) { body.appendChild(it.custom); continue; }
    const btn = el('button', 'menu-item' + (it.danger ? ' danger' : ''));
    btn.type = 'button';
    if (it.icon) btn.appendChild(icon(it.icon));
    btn.appendChild(el('span', '', it.label));
    btn.addEventListener('click', () => { hideMenu(); it.onClick && it.onClick(); });
    body.appendChild(btn);
  }
  if (reactions && items.length) menu.appendChild(body);

  menu.classList.remove('hidden');
  // КЛАМПИНГ: меню НИКОГДА не выходит за рамки экрана (с отступом m), при
  // необходимости появляется левее/выше точки нажатия. place() переиспользуется
  // при раскрытии панели реакций (когда высота меняется).
  const m = 8;
  function place() {
    // offsetWidth/Height — РЕАЛЬНЫЙ размер меню БЕЗ учёта анимации появления
    // (scale). getBoundingClientRect возвращал уменьшенный размер во время
    // аними-pop, поэтому меню вылезало за край. Теперь клампинг точный:
    // если ткнули близко к краю — меню сдвигается левее/выше, но не за экран.
    const w = menu.offsetWidth, h = menu.offsetHeight;
    const vw = window.innerWidth, vh = window.innerHeight;
    let left = Math.min(x, vw - w - m);
    let top = Math.min(y, vh - h - m);
    left = Math.max(m, left);
    top = Math.max(m, top);
    menu.style.left = left + 'px';
    menu.style.top = top + 'px';
    menu.style.transformOrigin =
      (top < y ? 'bottom' : 'top') + ' ' + (left < x ? 'right' : 'left');
  }
  place();
  // перезапустить анимацию появления на каждом открытии
  menu.classList.remove('menu-anim'); void menu.offsetWidth; menu.classList.add('menu-anim');

  const onDown = (e) => { if (!menu.contains(e.target)) hideMenu(); };
  const onKey = (e) => { if (e.key === 'Escape') hideMenu(); };
  setTimeout(() => {
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
  }, 0);
  menuCleanup = () => {
    document.removeEventListener('pointerdown', onDown);
    document.removeEventListener('keydown', onKey);
  };
}

/* ---------- Долгое нажатие (мобильные) ---------- */

function attachLongPress(node, fn) {
  let timer = null, sx = 0, sy = 0;
  node.addEventListener('touchstart', (e) => {
    const t = e.touches[0];
    sx = t.clientX; sy = t.clientY;
    timer = setTimeout(() => {
      timer = null;
      fn(sx, sy);
    }, 480);
  }, { passive: true });
  const cancel = () => { if (timer) { clearTimeout(timer); timer = null; } };
  node.addEventListener('touchmove', (e) => {
    const t = e.touches[0];
    if (Math.abs(t.clientX - sx) > 12 || Math.abs(t.clientY - sy) > 12) cancel();
  }, { passive: true });
  node.addEventListener('touchend', cancel);
  node.addEventListener('touchcancel', cancel);
}

/* ---------- Разное ---------- */

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = el('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch {}
    ta.remove();
    return ok;
  }
}

function fmtTime(ts) {
  const d = new Date(ts);
  return d.getHours().toString().padStart(2, '0') + ':' + d.getMinutes().toString().padStart(2, '0');
}

/* Файл -> dataURL */
function readAsDataURL(file) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(fr.result);
    fr.onerror = () => reject(new Error('read error'));
    fr.readAsDataURL(file);
  });
}

/* Человекочитаемый размер файла */
function fmtSize(bytes) {
  if (!bytes || bytes < 0) return '';
  if (bytes < 1024) return bytes + ' Б';
  if (bytes < 1048576) return (bytes / 1024).toFixed(1) + ' КБ';
  return (bytes / 1048576).toFixed(1) + ' МБ';
}

/* Сжатие изображения в dataURL. PNG/WebP сохраняем как PNG (с прозрачностью),
   остальное — JPEG (с белой подложкой, чтобы прозрачность не чернела). */
function compressImage(file, maxSide, quality) {
  return new Promise((resolve, reject) => {
    const keepAlpha = /image\/(png|webp)/i.test(file.type || '');
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      let { width: w, height: h } = img;
      const scale = Math.min(1, maxSide / Math.max(w, h));
      w = Math.round(w * scale); h = Math.round(h * scale);
      const canvas = el('canvas');
      canvas.width = w; canvas.height = h;
      const ctx = canvas.getContext('2d');
      if (!keepAlpha) {            // JPEG: белая подложка (иначе прозрачность чернеет)
        ctx.fillStyle = '#fff';
        ctx.fillRect(0, 0, w, h);
      }
      ctx.drawImage(img, 0, 0, w, h);
      resolve(keepAlpha ? canvas.toDataURL('image/png') : canvas.toDataURL('image/jpeg', quality));
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('bad image')); };
    img.src = url;
  });
}
