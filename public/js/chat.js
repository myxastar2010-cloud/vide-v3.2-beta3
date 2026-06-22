'use strict';

/* Чат: сообщения, реакции, редактирование, фото, лайтбокс, «печатает» */

const Chat = (() => {
  const REACTIONS = [
    '❤️', '🔥', '😍', '😭', '👻', '👍', '👎',
    '🤬', '🤯', '🎉', '💩', '🤮', '🐋', '👀',
    '🍌', '🌭', '💅', '😌', '😈', '❤️‍🔥', '🏆',
    '🌙', '🍾', '🗿', '💊', '👌',
  ];
  const IS_TOUCH = window.matchMedia('(pointer: coarse)').matches;

  const list = () => $('#chatList');
  const scrollBox = () => $('#chatScroll');

  /* ---------- Эмодзи как «стикеры» (как в Telegram) ----------
     Если сообщение состоит ТОЛЬКО из эмодзи (до 8 штук) — показываем их
     крупно и без пузыря. Больше 8 — обычным текстом. */
  function emojiCount(text) {
    const t = (text || '').trim();
    if (!t) return 0;
    if (/[\p{L}\p{N}]/u.test(t)) return 0; // есть буквы/цифры — не «стикер»
    let units;
    try {
      if (typeof Intl !== 'undefined' && Intl.Segmenter) {
        units = Array.from(new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(t), (s) => s.segment);
      } else {
        units = Array.from(t);
      }
    } catch { units = Array.from(t); }
    const tokens = units.map((u) => u.trim()).filter(Boolean);
    if (!tokens.length) return 0;
    let pic = false;
    for (const tok of tokens) {
      if (/\p{Extended_Pictographic}/u.test(tok)) pic = true;
      else if (!/[️‍⃣#*0-9]/u.test(tok)) return 0; // посторонний символ
    }
    return pic ? tokens.length : 0;
  }
  // 1 — самый крупный; 2–3 — поменьше (одинаковые); 4–8 — ещё меньше;
  // 0 (не эмодзи) и >8 — обычный текст
  function emojiSizeClass(n) {
    if (n < 1 || n > 8) return null;
    if (n === 1) return 'em1';
    if (n <= 3) return 'em2';
    return 'em3';
  }

  /* короткий blob-URL вместо гигантского data:URL в href —
     иначе при наведении на файл браузер тормозит, показывая URL в статусе */
  function fileUrl(msg) {
    if (msg._blobUrl) return msg._blobUrl;
    const dataUrl = msg.file && msg.file.data;
    if (!dataUrl) return '#';
    try {
      const comma = dataUrl.indexOf(',');
      const meta = dataUrl.slice(0, comma);
      const b64 = dataUrl.slice(comma + 1);
      const mime = (meta.match(/data:([^;]+)/) || [])[1] || 'application/octet-stream';
      const bin = atob(b64);
      const arr = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
      msg._blobUrl = URL.createObjectURL(new Blob([arr], { type: mime }));
      return msg._blobUrl;
    } catch { return dataUrl; }
  }

  /* поле ввода растёт по мере набора (как в Telegram), до предела —
     потом появляется прокрутка */
  function autoGrow() {
    const input = $('#chatInput');
    if (!input) return;
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight, 132) + 'px';
  }

  function nearBottom() {
    const sc = scrollBox();
    return sc.scrollHeight - sc.scrollTop - sc.clientHeight < 90;
  }

  function scrollDown() {
    const sc = scrollBox();
    sc.scrollTop = sc.scrollHeight;
  }

  function authorAvatar(msg) {
    const m = memberByUid(msg.authorUid);
    return m ? m.avatar : 'g:' + hashStr(msg.authorName || '?') % GRADIENTS.length;
  }

  /* ---------- ИИ-помощник в чате ----------
     Триггеры (регистр не важен): ИИ, ЫЫ, нейронка — в начале сообщения. */
  const AI_TRIGGER_RE = /^(\s*)(ии|ыы|нейронка)(?=\s|$)/i;
  let aiModel = 'fast'; // 'fast' — молния (быстро), 'smart' — мозг (умно, с фото/файлами)

  function aiTriggerInfo(text) {
    const m = AI_TRIGGER_RE.exec(text || '');
    if (!m) return null;
    const start = m[1].length;
    return { start, end: start + m[2].length };
  }
  function isAiInput(text) { return !!aiTriggerInfo(text); }

  // космический аватар «ЫЫ»
  function aiAvatar() {
    const node = el('div', 'avatar ai-avatar');
    node.textContent = 'Ы';
    return node;
  }

  // подсветка слова-триггера в зеркале поверх textarea
  function renderAiMirror(text) {
    const mirror = $('#aiMirror');
    if (!mirror) return;
    const info = aiTriggerInfo(text);
    if (!info) { mirror.textContent = ''; return; }
    mirror.textContent = '';
    mirror.appendChild(document.createTextNode(text.slice(0, info.start)));
    mirror.appendChild(el('span', 'ai-trig', text.slice(info.start, info.end)));
    // zero-width space в конце — чтобы высота зеркала совпадала с textarea
    // когда текст заканчивается переводом строки
    mirror.appendChild(document.createTextNode(text.slice(info.end) + String.fromCharCode(0x200B)));
  }

  function updateAiUi() {
    const input = $('#chatInput');
    const form = $('#chatForm');
    // во время редактирования режим ИИ не включаем
    const triggered = !state.editingId && isAiInput(input.value);
    // ответ на сообщение ИИ — тоже режим ИИ (без триггера), модель уже задана
    const replyAi = !state.editingId && !!(replyingTo && replyingTo.ai);
    const active = triggered || replyAi;
    const model = replyAi ? (replyingTo.aiModel || 'fast') : aiModel;
    form.classList.toggle('ai-mode', active);
    form.classList.toggle('ai-fast', active && model === 'fast');
    form.classList.toggle('ai-smart', active && model === 'smart');
    // переключатель модели — только при триггере (при ответе модель фиксирована)
    $('#aiModelToggle').classList.toggle('hidden', !triggered);
    renderAiMirror(triggered ? input.value : '');
    const mirror = $('#aiMirror');
    if (mirror) mirror.scrollTop = input.scrollTop;
  }

  function setAiModel(m) {
    aiModel = m;
    $('#aiModeFast').classList.toggle('active', m === 'fast');
    $('#aiModeSmart').classList.toggle('active', m === 'smart');
    // мозг (GPT-OSS) не понимает файлы/фото — снимаем вложение; молния (scout) умеет
    if (m === 'smart' && pending) clearPending();
    updateAiUi();
  }

  /* ---------- Построение сообщения ---------- */

  function prevMsgOf(msgId) {
    const i = state.msgOrder.indexOf(msgId);
    return i > 0 ? state.msgs.get(state.msgOrder[i - 1]) : null;
  }

  /* системное уведомление по центру (пилюля). Реакции — всем; удаление — админу */
  function buildSystemMsg(msg) {
    const root = el('div', 'msg msg-system');
    root.dataset.id = msg.id;
    const pill = el('div', 'sys-pill');
    appendLinkified(pill, msg.text);
    root.appendChild(pill);
    root.appendChild(el('div', 'reacts sys-reacts'));
    root.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      if (e.target.closest && e.target.closest('.msg-link')) return;
      openSystemMenu(msg, e.clientX, e.clientY);
    });
    attachLongPress(root, (x, y) => {
      const at = document.elementFromPoint(x, y);
      if (at && at.closest && at.closest('.msg-link')) return;
      openSystemMenu(msg, x, y);
    });
    if (IS_TOUCH) {
      let lastTap = 0;
      root.addEventListener('touchend', () => {
        const now = Date.now();
        if (now - lastTap < 320) { react(msg.id, '❤️'); lastTap = 0; }
        else lastTap = now;
      });
    }
    refreshReacts(root, msg);
    return root;
  }

  function openSystemMenu(msg, x, y) {
    if (selectMode) { toggleSelect(msg.id); return; }
    const items = [];
    if (isSelfHost()) {
      items.push({
        label: 'Удалить', icon: 'trash', danger: true,
        onClick: () => App.socket.emit('chat:delete', { id: msg.id }),
      });
    }
    showMenu(items, x, y, {
      reactions: { list: REACTIONS, onPick: (e) => react(msg.id, e) },
    });
  }

  function buildMsg(msg) {
    if (msg.system) return buildSystemMsg(msg);
    const own = msg.authorUid === state.uid;
    const prev = prevMsgOf(msg.id);
    const cont = !!prev && prev.authorUid === msg.authorUid && msg.time - prev.time < 5 * 60 * 1000;

    const root = el('div', 'msg' + (own ? ' own' : '') + (cont ? ' cont' : '') + (msg.ai ? ' ai' : ''));
    root.dataset.id = msg.id;

    if (!own) {
      const slot = el('div', 'av-slot');
      if (msg.ai) {
        slot.appendChild(aiAvatar());
      } else {
        const av = avatarNode(authorAvatar(msg), msg.authorName);
        av.title = msg.authorName;
        if (App.makeAvatarClickable) App.makeAvatarClickable(av, authorAvatar(msg), msg.authorName, msg.authorUid);
        slot.appendChild(av);
      }
      root.appendChild(slot);
    }

    const bubble = el('div', 'bubble');
    // имя автора над сообщением. У ИИ имя НЕ показываем — он и так узнаётся
    // по аватару-сфере и космическому стилю пузыря.
    if (!own && !cont && !msg.ai) bubble.appendChild(el('div', 'msg-author', msg.authorName));

    if (msg.reply) {
      const q = el('div', 'msg-reply');
      q.appendChild(el('span', 'mr-author', msg.reply.author));
      q.appendChild(el('span', 'mr-text', msg.reply.text || ''));
      q.addEventListener('click', (e) => { e.stopPropagation(); jumpToMessage(msg.reply.id); });
      bubble.appendChild(q);
    }

    if (msg.image) {
      const img = new Image();
      img.className = 'msg-img';
      img.src = msg.image;
      img.alt = 'Фото';
      if (!msg.pending) img.addEventListener('click', () => openLightbox(msg.id));
      // фото в истории дорисовываются позже — держим прокрутку у низа
      img.addEventListener('load', () => { if (nearBottom()) scrollDown(); });
      bubble.appendChild(img);
    }
    if (msg.file) {
      const box = el('a', 'msg-file');
      box.href = fileUrl(msg);
      box.setAttribute('download', msg.file.name);
      box.title = 'Скачать ' + msg.file.name;
      const ic = el('span', 'mf-icon');
      ic.appendChild(icon('file'));
      box.appendChild(ic);
      const col = el('span', 'mf-meta');
      col.appendChild(el('span', 'mf-name', msg.file.name));
      col.appendChild(el('span', 'mf-size', fmtSize(msg.file.size)));
      box.appendChild(col);
      const dl = el('span', 'mf-dl');
      dl.appendChild(icon('download', true));
      box.appendChild(dl);
      bubble.appendChild(box);
    }
    if (msg.text) {
      const info = msg.aiQuery ? aiTriggerInfo(msg.text) : null;
      if (info) {
        // подсветить слово-триггер ИИ в сообщении участника
        const t = el('div', 'msg-text');
        t.appendChild(document.createTextNode(msg.text.slice(0, info.start)));
        t.appendChild(el('span', 'ai-trig', msg.text.slice(info.start, info.end)));
        appendLinkified(t, msg.text.slice(info.end));
        bubble.appendChild(t);
      } else {
        const t = el('div', 'msg-text');
        appendLinkified(t, msg.text);
        bubble.appendChild(t);
      }
    }

    // одни эмодзи (до 8) — крупно, как стикер, без пузыря
    if (msg.text && !msg.image && !msg.file) {
      const sz = emojiSizeClass(emojiCount(msg.text));
      if (sz) bubble.classList.add('emoji-only', sz);
    }

    bubble.appendChild(el('div', 'reacts'));
    const meta = el('div', 'msg-meta');
    bubble.appendChild(meta);
    if (msg.pending) bubble.appendChild(el('span', 'msg-spinner'));
    root.appendChild(bubble);

    if (msg.pending) {
      refreshMeta(root, msg);
      return root; // у отправляющегося сообщения нет меню и реакций
    }

    root.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      // по ссылке — своё меню (ссылка сама вызовет openLinkMenu и остановит всплытие)
      if (e.target.closest && e.target.closest('.msg-link')) return;
      openMsgMenu(msg.id, e.clientX, e.clientY);
    });
    attachLongPress(root, (x, y) => {
      // долгое нажатие по ссылке — меню ссылки, не сообщения
      const at = document.elementFromPoint(x, y);
      if (at && at.closest && at.closest('.msg-link')) return;
      openMsgMenu(msg.id, x, y);
    });

    /* сенсорные жесты: двойной тап — сердечко; свайп влево — ответить (как в Telegram) */
    if (IS_TOUCH) {
      let lastTap = 0, lastX = 0, lastY = 0;
      let sx = 0, sy = 0, swiping = false;
      root.addEventListener('touchstart', (e) => {
        const t = e.touches[0]; sx = t.clientX; sy = t.clientY; swiping = false;
        bubble.style.transition = '';
      }, { passive: true });
      root.addEventListener('touchmove', (e) => {
        const t = e.touches[0]; const dx = t.clientX - sx, dy = t.clientY - sy;
        if (!swiping && dx < -10 && Math.abs(dx) > Math.abs(dy) * 1.4) swiping = true;
        if (swiping) bubble.style.transform = 'translateX(' + Math.max(dx, -72) + 'px)';
      }, { passive: true });
      root.addEventListener('touchend', (e) => {
        if (swiping) {
          const cur = parseFloat((bubble.style.transform.match(/-?\d+\.?\d*/) || [0])[0]) || 0;
          bubble.style.transition = 'transform .2s';
          bubble.style.transform = '';
          setTimeout(() => { bubble.style.transition = ''; }, 220);
          if (cur <= -48) { haptic(12); startReply(msg); }
          return;
        }
        const t = e.changedTouches[0]; const now = Date.now();
        const close = Math.abs(t.clientX - lastX) < 35 && Math.abs(t.clientY - lastY) < 35;
        if (now - lastTap < 320 && close) { e.preventDefault(); react(msg.id, '❤️'); lastTap = 0; }
        else { lastTap = now; lastX = t.clientX; lastY = t.clientY; }
      });
    }

    refreshMeta(root, msg);
    refreshReacts(root, msg);
    return root;
  }

  function refreshMeta(node, msg) {
    $('.msg-meta', node).textContent = fmtTime(msg.time) + (msg.edited ? ' · изменено' : '');
  }

  function refreshReacts(node, msg) {
    const box = $('.reacts', node);
    box.textContent = '';
    const entries = Object.entries(msg.reactions || {});
    for (const [emoji, users] of entries) {
      if (!users.length) continue;
      const chip = el('button', 'react-chip');
      chip.type = 'button';
      if (users.some((u) => u.uid === state.uid)) chip.classList.add('mine');
      chip.appendChild(el('span', '', emoji));
      const avs = el('span', 'rc-avs');
      for (const u of users.slice(0, 3)) {
        if (u.uid && u.uid.indexOf('ai:') === 0) {
          avs.appendChild(aiAvatar());          // реакция от ИИ — космический «Ы»
        } else {
          const m = memberByUid(u.uid);
          avs.appendChild(avatarNode(m ? m.avatar : 'g:' + hashStr(u.name) % GRADIENTS.length, u.name));
        }
      }
      chip.appendChild(avs);
      if (users.length > 3) chip.appendChild(el('span', '', String(users.length)));
      chip.title = users.map((u) => u.name).join(', ');
      chip.addEventListener('click', (e) => { e.stopPropagation(); react(msg.id, emoji); });
      box.appendChild(chip);
    }
  }

  function react(id, emoji) {
    haptic(); // тактильный отклик на сенсорных
    App.socket.emit('chat:react', { id, emoji });
  }

  /* ---------- Мультивыбор сообщений (как в Telegram) ---------- */
  let selectMode = false;
  const selectedIds = new Set();

  function enterSelect(id) {
    selectMode = true;
    selectedIds.clear();
    $('#chatCard').classList.add('selecting');
    $('#selectBar').classList.remove('hidden');
    if (id) toggleSelect(id); else updateSelectBar();
  }
  function exitSelect() {
    selectMode = false;
    selectedIds.clear();
    $('#chatCard').classList.remove('selecting');
    $('#selectBar').classList.add('hidden');
    $$('.msg.selected').forEach((n) => n.classList.remove('selected'));
  }
  function toggleSelect(id) {
    const msg = state.msgs.get(id);
    if (!msg || msg.pending) return;
    if (selectedIds.has(id)) selectedIds.delete(id); else selectedIds.add(id);
    const node = $(`.msg[data-id="${id}"]`);
    if (node) node.classList.toggle('selected', selectedIds.has(id));
    updateSelectBar();
  }
  function updateSelectBar() {
    const n = selectedIds.size;
    $('#selCount').textContent = n ? (n + ' выбрано') : 'Выберите сообщения';
    $('#selCopy').disabled = !n;
    $('#selDelete').disabled = !n;
  }
  // тексты выбранных — по порядку в чате
  function selectedText() {
    return state.msgOrder
      .filter((id) => selectedIds.has(id))
      .map((id) => { const m = state.msgs.get(id); return m ? (m.text || (m.image ? '📷 Фото' : (m.file ? '📎 ' + m.file.name : ''))) : ''; })
      .filter(Boolean).join('\n');
  }
  async function copySelected() {
    const txt = selectedText();
    if (txt) { await copyText(txt); toast('Скопировано (' + selectedIds.size + ')'); }
    exitSelect();
  }
  async function deleteSelected() {
    const ids = state.msgOrder.filter((id) => selectedIds.has(id));
    if (!ids.length) return;
    if (!await confirmDlg('Удалить выбранные сообщения (' + ids.length + ')?', 'Удалить')) return;
    for (const id of ids) {
      const m = state.msgs.get(id);
      if (!m) continue;
      if (m.local) { removeLocalMsg(id); continue; } // P2P-файл — только у себя
      if (m.authorUid === state.uid || isSelfHost()) App.socket.emit('chat:delete', { id });
    }
    exitSelect();
  }

  /* ---------- Меню сообщения ---------- */

  /* ---------- Красивые спецсимволы (математика) ----------
     Превращаем «сырые» коды (^2, x_1, \sqrt{x}, \pi, \times…) в Юникод
     (², x₁, √x, π, ×), чтобы ответы ИИ и формулы выглядели аккуратно, без
     LaTeX-кодов. Безопасно для обычного текста: подстрочный «_» трогаем только
     у цифр/скобок (слова вроде foo_bar не ломаются), ссылки не затрагиваются. */
  const SUP_MAP = { '0':'⁰','1':'¹','2':'²','3':'³','4':'⁴','5':'⁵','6':'⁶','7':'⁷','8':'⁸','9':'⁹','+':'⁺','-':'⁻','=':'⁼','(':'⁽',')':'⁾','n':'ⁿ','i':'ⁱ','a':'ᵃ','b':'ᵇ','c':'ᶜ','d':'ᵈ','e':'ᵉ','k':'ᵏ','m':'ᵐ','p':'ᵖ','t':'ᵗ','x':'ˣ','y':'ʸ' };
  const SUB_MAP = { '0':'₀','1':'₁','2':'₂','3':'₃','4':'₄','5':'₅','6':'₆','7':'₇','8':'₈','9':'₉','+':'₊','-':'₋','=':'₌','(':'₍',')':'₎' };
  const TEX_MAP = {
    pi:'π', alpha:'α', beta:'β', gamma:'γ', delta:'δ', theta:'θ', lambda:'λ', mu:'μ',
    sigma:'σ', omega:'ω', phi:'φ', Delta:'Δ', Sigma:'Σ', Omega:'Ω', Pi:'Π',
    times:'×', div:'÷', pm:'±', mp:'∓', cdot:'·', ast:'∗', star:'⋆',
    le:'≤', leq:'≤', ge:'≥', geq:'≥', ne:'≠', neq:'≠', approx:'≈', equiv:'≡',
    infty:'∞', deg:'°', to:'→', rightarrow:'→', leftarrow:'←', Rightarrow:'⇒',
    sum:'∑', prod:'∏', int:'∫', sqrt:'√', partial:'∂', nabla:'∇',
    forall:'∀', exists:'∃', in:'∈', notin:'∉', subset:'⊂', cup:'∪', cap:'∩',
    angle:'∠', perp:'⊥', cdots:'⋯', ldots:'…', circ:'∘',
  };
  function toScript(str, map) {
    let out = '';
    for (const ch of str) { if (map[ch] == null) return null; out += map[ch]; }
    return out;
  }
  function prettyMath(text) {
    if (!text || !/[\^_\\$]/.test(text)) return text;
    let t = text;
    t = t.replace(/\$\$?|\\[()[\]]/g, '');                                   // убрать $…$, \(\), \[\]
    t = t.replace(/\\frac\s*\{([^{}]*)\}\s*\{([^{}]*)\}/g, '($1)/($2)');     // дробь
    t = t.replace(/\\sqrt\s*\{([^{}]*)\}/g, '√($1)');
    t = t.replace(/\\sqrt\s*\(([^()]*)\)/g, '√($1)');
    t = t.replace(/\\sqrt\s*([0-9A-Za-zА-Яа-я])/g, '√$1');
    t = t.replace(/\\([A-Za-z]+)/g, (m, name) => (TEX_MAP[name] || m));      // команды
    // надстрочные: ^{…}, ^(…), ^seq (цифры/знаки/буквы)
    t = t.replace(/\^\{([^{}]*)\}|\^\(([^()]*)\)|\^([0-9A-Za-z+\-=()]+)/g, (m, a, b, c) => {
      const s = toScript(a != null ? a : (b != null ? b : c), SUP_MAP); return s != null ? s : m;
    });
    // подстрочные: _{…}, _(…), _цифры/знаки (буквы НЕ трогаем — чтобы не ломать слова)
    t = t.replace(/_\{([0-9+\-=()]*)\}|_\(([0-9+\-=()]*)\)|_([0-9+\-=()]+)/g, (m, a, b, c) => {
      const s = toScript(a != null ? a : (b != null ? b : c), SUB_MAP); return s != null ? s : m;
    });
    return t;
  }

  /* ---------- Ссылки в сообщениях (как в Telegram) ----------
     Ссылки выделяются синим; тап/клик открывает в новой вкладке; ПКМ или
     долгое нажатие — меню «Перейти» / «Скопировать ссылку». */
  const LINK_RE = /(https?:\/\/[^\s<]+|www\.[^\s<]+)/gi;
  function appendLinkified(container, text) {
    if (!text) return;
    LINK_RE.lastIndex = 0;
    let last = 0, m;
    while ((m = LINK_RE.exec(text))) {
      if (m.index > last) container.appendChild(document.createTextNode(prettyMath(text.slice(last, m.index))));
      let raw = m[0];
      // не «съедаем» хвостовую пунктуацию у ссылки
      let trail = '';
      while (/[).,!?:;»"'»]$/.test(raw)) { trail = raw.slice(-1) + trail; raw = raw.slice(0, -1); }
      const href = raw.startsWith('http') ? raw : 'https://' + raw;
      const a = el('a', 'msg-link', raw);
      a.href = href; a.target = '_blank'; a.rel = 'noopener noreferrer';
      a.addEventListener('contextmenu', (e) => {
        e.preventDefault(); e.stopPropagation();
        openLinkMenu(href, e.clientX, e.clientY);
      });
      attachLongPress(a, (lx, ly) => openLinkMenu(href, lx, ly));
      container.appendChild(a);
      if (trail) container.appendChild(document.createTextNode(trail));
      last = m.index + m[0].length;
    }
    if (last < text.length) container.appendChild(document.createTextNode(prettyMath(text.slice(last))));
  }

  function openLinkMenu(href, x, y) {
    showMenu([
      { label: 'Перейти', icon: 'link', onClick: () => window.open(href, '_blank', 'noopener') },
      { label: 'Скопировать ссылку', icon: 'copy', onClick: async () => { await copyText(href); toast('Ссылка скопирована'); } },
    ], x, y);
  }

  function openMsgMenu(id, x, y) {
    const msg = state.msgs.get(id);
    if (!msg) return;
    if (selectMode) { toggleSelect(id); return; } // в режиме выбора — переключаем
    const own = msg.authorUid === state.uid;
    const items = [];

    // эфемерный P2P-файл: на сервере его нет, поэтому только локальные действия
    if (msg.local) {
      if (msg.text) {
        items.push({
          label: 'Скопировать', icon: 'copy',
          onClick: async () => { await copyText(msg.text); toast('Скопировано'); },
        });
      }
      items.push({
        label: 'Убрать у себя', icon: 'trash', danger: true,
        onClick: () => removeLocalMsg(id),
      });
      showMenu(items, x, y);
      return;
    }

    items.push({ label: 'Ответить', icon: 'reply', onClick: () => startReply(msg) });
    if (msg.text) {
      items.push({
        label: 'Скопировать', icon: 'copy',
        onClick: async () => { await copyText(msg.text); toast('Скопировано'); },
      });
    }
    items.push({
      label: state.pinnedId === id ? 'Открепить' : 'Закрепить', icon: 'pin',
      onClick: () => App.socket.emit('chat:pin', { id: state.pinnedId === id ? null : id }),
    });
    if (own && msg.text) {
      items.push({ label: 'Изменить', icon: 'edit', onClick: () => startEdit(msg) });
    }
    if (own || isSelfHost()) {
      items.push({
        label: 'Удалить', icon: 'trash', danger: true,
        onClick: async () => {
          if (await confirmDlg('Удалить сообщение?', 'Удалить')) {
            App.socket.emit('chat:delete', { id });
          }
        },
      });
    }
    // админ: полностью очистить чат (включая уведомления и ответы ИИ)
    if (isSelfHost()) {
      items.push({
        label: 'Удалить чат', icon: 'trash', danger: true,
        onClick: async () => {
          if (await confirmDlg('Очистить весь чат? Сообщения, файлы и уведомления пропадут у всех.', 'Очистить')) {
            App.socket.emit('chat:clear');
          }
        },
      });
    }
    // в самом низу — «Выбрать» (мультивыбор сообщений, как в Telegram)
    items.push({ label: 'Выбрать', icon: 'check', onClick: () => enterSelect(id) });
    // реакции — отдельной горизонтальной панелью НАД меню (как в Telegram)
    showMenu(items, x, y, {
      reactions: { list: REACTIONS, onPick: (e) => react(id, e) },
    });
  }

  /* ---------- Редактирование ---------- */

  function startEdit(msg) {
    cancelReply();
    state.editingId = msg.id;
    $('#editBar').classList.remove('hidden');
    const input = $('#chatInput');
    input.value = msg.text;
    input.focus();
    autoGrow();
  }

  function cancelEdit() {
    state.editingId = null;
    $('#editBar').classList.add('hidden');
    $('#chatInput').value = '';
    autoGrow();
  }

  /* ---------- Индикатор «печатает» ---------- */

  const typingMap = new Map(); // memberId -> timeout
  let sentTyping = false;
  let typingIdleTimer = null;

  function emitTyping(on) {
    if (!state.joined || sentTyping === on) return;
    sentTyping = on;
    App.socket.emit('typing', { on });
  }

  function pingTyping() {
    emitTyping(true);
    clearTimeout(typingIdleTimer);
    typingIdleTimer = setTimeout(() => emitTyping(false), 2500);
  }

  function setTyping(memberId, on) {
    clearTimeout(typingMap.get(memberId));
    if (on) {
      // страховка: если событие «закончил» потерялось, убираем сами
      typingMap.set(memberId, setTimeout(() => setTyping(memberId, false), 6000));
    } else {
      typingMap.delete(memberId);
    }
    renderTyping();
  }

  // «ЫЫ печатает» — космический индикатор генерации ответа ИИ
  let aiTyping = false;
  let aiTypingTimer = null;
  function setAiTyping(on) {
    aiTyping = on;
    clearTimeout(aiTypingTimer);
    // страховка от потерянного «выключить»
    if (on) aiTypingTimer = setTimeout(() => { aiTyping = false; renderTyping(); }, 60000);
    renderTyping();
    if (on && App.notifyChat) App.notifyChat();
  }

  function renderTyping() {
    const row = $('#typingRow');
    const keep = nearBottom();
    row.textContent = '';
    for (const id of typingMap.keys()) {
      const m = state.members.get(id);
      if (!m || id === state.selfId) continue;
      const item = el('div', 'typing-item');
      item.appendChild(avatarNode(m.avatar, m.name));
      const bubble = el('div', 'typing-bubble');
      bubble.appendChild(el('span', 'dot'));
      bubble.appendChild(el('span', 'dot'));
      bubble.appendChild(el('span', 'dot'));
      item.appendChild(bubble);
      item.title = m.name + ' печатает…';
      row.appendChild(item);
    }
    if (aiTyping) {
      const item = el('div', 'typing-item ai');
      item.appendChild(aiAvatar());
      const bubble = el('div', 'typing-bubble');
      bubble.appendChild(el('span', 'dot'));
      bubble.appendChild(el('span', 'dot'));
      bubble.appendChild(el('span', 'dot'));
      item.appendChild(bubble);
      item.title = 'ЫЫ печатает…';
      row.appendChild(item);
    }
    if (keep && row.children.length) scrollDown();
  }

  /* ---------- Закреплённое сообщение ---------- */

  function setPinned(id) {
    state.pinnedId = id;
    renderPinned();
  }

  function renderPinned() {
    const bar = $('#pinnedBar');
    const msg = state.pinnedId ? state.msgs.get(state.pinnedId) : null;
    if (!msg) {
      bar.classList.add('hidden');
      return;
    }
    $('#pinAuthor').textContent = msg.authorName;
    $('#pinText').textContent = msg.text || (msg.image ? '📷 Фото' : (msg.file ? '📎 ' + msg.file.name : ''));
    bar.classList.remove('hidden');
  }

  function jumpToMessage(id) {
    const node = $(`.msg[data-id="${id}"]`);
    if (!node) { toast('Сообщение недоступно'); return; }
    node.scrollIntoView({ behavior: 'smooth', block: 'center' });
    node.classList.remove('flash');
    void node.offsetWidth;
    node.classList.add('flash');
  }
  function jumpToPinned() { if (state.pinnedId) jumpToMessage(state.pinnedId); }

  /* ---------- Ответ на сообщение ---------- */

  let replyingTo = null; // { id, author, text }

  function msgPreview(msg) {
    return msg.text || (msg.image ? '📷 Фото' : (msg.file ? '📎 ' + msg.file.name : ''));
  }

  function startReply(msg) {
    if (state.editingId) cancelEdit();
    replyingTo = { id: msg.id, author: msg.authorName, text: msgPreview(msg), ai: !!msg.ai, aiModel: msg.aiModel };
    $('#replyAuthor').textContent = replyingTo.author;
    $('#replyText').textContent = replyingTo.text;
    // космическая рамка при ответе на ИИ — подсказка, что вопрос уйдёт нейросети
    $('#replyBar').classList.toggle('reply-ai', !!msg.ai);
    $('#replyBar').classList.remove('hidden');
    updateAiUi();
    $('#chatInput').focus();
  }

  function cancelReply() {
    replyingTo = null;
    $('#replyBar').classList.add('hidden');
    $('#replyBar').classList.remove('reply-ai');
    updateAiUi();
  }

  /* ---------- Прикрепление файла (как в Telegram) ---------- */

  // вложения к НЕотправленному сообщению:
  //   { images: [dataURL, …] } — одно или НЕСКОЛЬКО фото (сетка превью, как в ТГ)
  //   { file: {name, mime, size, data} } — один мелкий файл (через сервер)
  //   { bigFile: File } — один большой файл (P2P)
  let pending = null;
  const MAX_PENDING_IMAGES = 10;

  // подготовка фото: компактное — как есть (1-в-1), крупное — лёгкое сжатие
  // (2560px/0.92), чтобы уложиться в лимит сервера без видимых потерь
  function imageData(f) {
    return (f.size <= 2.6 * 1024 * 1024) ? readAsDataURL(f) : compressImage(f, 2560, 0.92);
  }

  // прикрепить набор файлов: ФОТО копятся в сетку превью (несколько сразу),
  // прочие файлы — одиночный в превью с подписью, несколько — отправляются сразу
  async function addFiles(files) {
    files = Array.from(files || []);
    if (!files.length) return;
    if (state.editingId) cancelEdit();
    const images = files.filter((f) => f.type && f.type.startsWith('image/'));
    const others = files.filter((f) => !(f.type && f.type.startsWith('image/')));
    for (const f of images) await addPendingImage(f);
    if (others.length === 1 && !(pending && pending.images)) await setPendingFromFile(others[0]);
    else if (others.length) sendFilesImmediately(others);
  }

  async function addPendingImage(f) {
    if (!pending || !pending.images) pending = { images: [] };
    if (pending.images.length >= MAX_PENDING_IMAGES) { toast('Можно прикрепить до ' + MAX_PENDING_IMAGES + ' фото'); return; }
    try {
      pending.images.push(await imageData(f));
      renderAttachBar();
      $('#chatInput').focus();
    } catch { toast('Не удалось обработать фото', true); }
  }

  async function setPendingFromFile(f) {
    if (!f) return;
    if (f.type && f.type.startsWith('image/')) { await addPendingImage(f); return; }
    if (state.editingId) cancelEdit();
    try {
      if (f.size > 5 * 1024 * 1024) {
        // Большой файл (>5 МБ) — НАПРЯМУЮ между людьми по WebRTC Data Channel
        // (минуя сервер): лимит выше, быстрее, эфемерный.
        if (f.size > 100 * 1024 * 1024) { toast('Файл больше 100 МБ — слишком большой даже для прямой передачи', true); return; }
        pending = { bigFile: f };
      } else {
        pending = { file: { name: f.name || 'файл', mime: f.type || 'application/octet-stream', size: f.size, data: await readAsDataURL(f) } };
      }
    } catch { toast('Не удалось обработать файл', true); return; }
    renderAttachBar();
    $('#chatInput').focus();
  }

  /* отправить несколько файлов сразу — каждый отдельным сообщением */
  async function sendFilesImmediately(files) {
    for (const f of files) {
      try {
        if (f.type && f.type.startsWith('image/')) sendMedia({ image: await imageData(f) });
        else if (f.size > 5 * 1024 * 1024) {
          if (f.size > 100 * 1024 * 1024) { toast('«' + (f.name || 'файл') + '» больше 100 МБ — пропущен', true); continue; }
          sendBigFile(f, '', null);
        } else {
          sendMedia({ file: { name: f.name || 'файл', mime: f.type || 'application/octet-stream', size: f.size, data: await readAsDataURL(f) } });
        }
      } catch { toast('Не удалось отправить «' + (f.name || 'файл') + '»', true); }
    }
  }

  function clearPending() {
    pending = null;
    renderAttachBar();
  }

  function renderAttachBar() {
    const bar = $('#attachBar');
    const input = $('#chatInput');
    bar.textContent = '';
    if (!pending) {
      bar.classList.add('hidden');
      input.placeholder = 'Сообщение…';
      return;
    }
    // несколько фото — сетка превью с удалением каждого (как в Telegram)
    if (pending.images) {
      const grid = el('div', 'attach-grid');
      pending.images.forEach((data, i) => {
        const cell = el('div', 'attach-cell');
        const img = new Image();
        img.className = 'attach-cell-img';
        img.src = data;
        cell.appendChild(img);
        const rm = el('button', 'attach-cell-x');
        rm.type = 'button';
        rm.title = 'Убрать';
        rm.appendChild(icon('close', true));
        rm.addEventListener('click', () => {
          pending.images.splice(i, 1);
          if (!pending.images.length) clearPending(); else renderAttachBar();
        });
        cell.appendChild(rm);
        grid.appendChild(cell);
      });
      bar.appendChild(grid);
      bar.classList.remove('hidden');
      input.placeholder = pending.images.length > 1 ? 'Подпись к фото…' : 'Подпись…';
      return;
    }
    // одиночный файл (мелкий через сервер или большой P2P)
    const f = pending.bigFile || pending.file;
    const ic = el('span', 'attach-file-ic');
    ic.appendChild(icon('file'));
    bar.appendChild(ic);
    const meta = el('div', 'attach-meta');
    meta.appendChild(el('div', 'attach-name', f.name));
    meta.appendChild(el('div', 'attach-size', fmtSize(f.size) + (pending.bigFile ? ' · напрямую (P2P)' : '')));
    bar.appendChild(meta);
    const x = el('button', 'icon-btn-mini');
    x.type = 'button';
    x.title = 'Убрать';
    x.appendChild(icon('close', true));
    x.addEventListener('click', clearPending);
    bar.appendChild(x);
    bar.classList.remove('hidden');
    input.placeholder = 'Подпись…';
  }

  /* ---------- Отправка ---------- */

  /* сообщение с фото или файлом сразу появляется в чате со спиннером,
     пока грузится на сервер — как в Telegram, ничего не «пропадает» */
  const pendingSendIds = [];

  function addPendingMsg(payload, reply) {
    const temp = {
      id: 'tmp-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      authorUid: state.uid,
      authorName: state.name,
      text: payload.text || '',
      image: payload.image || null,
      file: payload.file || null,
      reply: reply || null,
      time: Date.now(),
      edited: false,
      reactions: {},
      pending: true,
    };
    state.msgs.set(temp.id, temp);
    state.msgOrder.push(temp.id);
    const node = buildMsg(temp);
    node.classList.add('pending');
    list().appendChild(node);
    scrollDown();
    pendingSendIds.push(temp.id);
    return temp.id;
  }

  function removePending(tempId) {
    const id = tempId || pendingSendIds[0];
    if (!id) return;
    const i = pendingSendIds.indexOf(id);
    if (i !== -1) pendingSendIds.splice(i, 1);
    state.msgs.delete(id);
    const oi = state.msgOrder.indexOf(id);
    if (oi !== -1) state.msgOrder.splice(oi, 1);
    const node = $(`.msg[data-id="${id}"]`);
    if (node) node.remove();
  }

  function sendMedia(payload, reply) {
    const tempId = addPendingMsg(payload, reply);
    let done = false;
    const fail = (text) => {
      if (done) return;
      done = true;
      removePending(tempId);
      toast(text, true);
    };
    const guard = setTimeout(() => fail('Не удалось отправить — проверьте связь'), 20000);
    App.socket.emit('chat:send', payload, (res) => {
      clearTimeout(guard);
      if (res && res.error) fail(res.error);
      else done = true; // настоящий пузырь придёт событием chat:new
    });
  }

  /* ---------- Большие файлы напрямую между людьми (P2P, Data Channel) ----------
     Файл не идёт через сервер: лимит выше (100 МБ), быстрее, не засоряет
     историю. Цена — он эфемерный: доступен, пока отправитель в сети, и не
     виден тем, кто зайдёт позже. У отправителя сразу появляется свой пузырь
     с прогрессом, у получателей — по мере приёма. */
  function setFileProgress(node, frac, mode) {
    if (!node) return;
    const done = frac >= 1;
    const sz = node.querySelector('.mf-size');
    const box = node.querySelector('.msg-file');
    if (sz) {
      if (done) {
        const msg = state.msgs.get(node.dataset.id);
        sz.textContent = msg && msg.file ? fmtSize(msg.file.size) : '';
      } else {
        sz.textContent = (mode === 'recv' ? 'приём ' : 'отправка ') + Math.round(frac * 100) + '%';
      }
    }
    if (box) box.classList.toggle('sending', !done);
  }

  /* идёт приём P2P-файла от участника — показываем плейсхолдер с прогрессом,
     который потом превратится в готовый файл (addP2PFile) */
  function fileProgress(peerId, f) {
    const id = 'p2p-' + f.id;
    if (!state.msgs.has(id)) {
      const m = state.members.get(peerId);
      const msg = {
        id, authorUid: m ? m.uid : 'p2p:' + peerId, authorName: m ? m.name : 'Участник',
        text: '', file: { name: f.name, mime: f.mime, size: f.size }, reply: null,
        local: true, receiving: true, time: Date.now(), edited: false, reactions: {},
      };
      add(msg);
    }
    const node = $(`.msg[data-id="${id}"]`);
    setFileProgress(node, f.size ? f.received / f.size : 0, 'recv');
  }

  function sendBigFile(file, caption, reply) {
    if (!RTC.peerCount) {
      toast('Большой файл можно отправить, только когда в комнате есть кто-то ещё', true);
      return;
    }
    const id = 'p2p-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const msg = {
      id, authorUid: state.uid, authorName: state.name,
      text: caption || '',
      file: { name: file.name || 'файл', mime: file.type || 'application/octet-stream', size: file.size },
      reply: reply || null,
      _blobUrl: URL.createObjectURL(file), // у отправителя сразу доступен сам файл
      local: true, time: Date.now(), edited: false, reactions: {},
    };
    state.msgs.set(id, msg);
    state.msgOrder.push(id);
    const node = buildMsg(msg);
    list().appendChild(node);
    scrollDown();
    setFileProgress(node, 0);
    RTC.sendFile(file, (frac) => setFileProgress(node, frac))
      .then(() => setFileProgress(node, 1))
      .catch(() => { setFileProgress(node, 1); toast('Не удалось передать файл части участников', true); });
  }

  // убрать локальное (эфемерное P2P) сообщение только у себя
  function removeLocalMsg(id) {
    const msg = state.msgs.get(id);
    if (msg && msg._blobUrl) { try { URL.revokeObjectURL(msg._blobUrl); } catch {} }
    state.msgs.delete(id);
    const i = state.msgOrder.indexOf(id);
    if (i !== -1) state.msgOrder.splice(i, 1);
    const node = $(`.msg[data-id="${id}"]`);
    if (node) node.remove();
  }

  // файл по P2P принят полностью — финализируем (был плейсхолдер из fileProgress)
  function addP2PFile(peerId, f) {
    const id = 'p2p-' + f.id;
    const existing = state.msgs.get(id);
    if (existing) {
      existing._blobUrl = URL.createObjectURL(f.blob);
      existing.receiving = false;
      const node = $(`.msg[data-id="${id}"]`);
      if (node) {
        const box = node.querySelector('.msg-file');
        if (box) { box.href = existing._blobUrl; box.setAttribute('download', f.name); }
        setFileProgress(node, 1);
      }
      return;
    }
    const m = state.members.get(peerId);
    add({
      id, authorUid: m ? m.uid : 'p2p:' + peerId, authorName: m ? m.name : 'Участник',
      text: '', file: { name: f.name, mime: f.mime, size: f.size }, reply: null,
      _blobUrl: URL.createObjectURL(f.blob), local: true, time: Date.now(), edited: false, reactions: {},
    });
  }

  function submit() {
    const input = $('#chatInput');
    const text = input.value.trim();
    emitTyping(false);
    if (state.editingId) {
      const id = state.editingId;
      if (text) App.socket.emit('chat:edit', { id, text });
      cancelEdit();
      return;
    }
    const replyTo = replyingTo ? replyingTo.id : null;
    const replySnippet = replyingTo ? { id: replyingTo.id, author: replyingTo.author, text: replyingTo.text } : null;

    // запрос к ИИ: триггер (ИИ/ЫЫ/нейронка) ИЛИ ответ на сообщение ИИ (без триггера)
    const replyToAi = !!(replyingTo && replyingTo.ai);
    if (isAiInput(text) || replyToAi) {
      // ответ на ИИ уходит ТОЙ ЖЕ моделью, что писала сообщение
      const model = replyToAi ? (replyingTo.aiModel || aiModel) : aiModel;
      const payload = { text, model };
      // фото/файлы понимает только молния (scout); мозг (gpt-oss) — нет.
      // Зрение модели — по одному фото: берём первое из набора.
      if (model === 'fast' && pending) {
        if (pending.images && pending.images.length) payload.image = pending.images[0];
        else if (pending.file) payload.file = pending.file;
      }
      if (replyTo) payload.replyTo = replyTo;
      App.socket.emit('ai:ask', payload);
      clearPending();
      cancelReply();
      input.value = '';
      autoGrow();
      updateAiUi();
      return;
    }

    if (pending) {
      // несколько фото — каждое отдельным сообщением; подпись и цитата у первого
      if (pending.images) {
        const imgs = pending.images.slice();
        clearPending();
        cancelReply();
        input.value = '';
        autoGrow();
        imgs.forEach((image, i) => {
          const payload = { image };
          if (i === 0 && text) payload.text = text;
          sendMedia(payload, i === 0 ? replySnippet : null);
        });
        return;
      }
      // большой файл — прямая P2P-передача (Data Channel), не через сервер
      if (pending.bigFile) {
        const f = pending.bigFile;
        clearPending();
        cancelReply();
        input.value = '';
        autoGrow();
        sendBigFile(f, text, replySnippet);
        return;
      }
      const payload = { text };
      payload.file = pending.file;
      if (replyTo) payload.replyTo = replyTo;
      clearPending();
      cancelReply();
      input.value = '';
      autoGrow();
      sendMedia(payload, replySnippet);
      return;
    }
    if (!text) return;
    input.value = '';
    autoGrow();
    const payload = { text };
    if (replyTo) payload.replyTo = replyTo;
    cancelReply();
    App.socket.emit('chat:send', payload, (res) => {
      if (res && res.error) toast(res.error, true);
    });
  }

  /* ---------- Применение событий ---------- */

  /* нативное системное уведомление (Windows/ПК), когда вкладка свёрнута или не
     в фокусе. Разрешение спрашиваем один раз по первому жесту (см. init). */
  function notifyDesktop(msg) {
    try {
      if (!('Notification' in window) || Notification.permission !== 'granted') return;
      if (!document.hidden && document.hasFocus()) return; // вкладка активна — не нужно
      const body = msg.text || (msg.image ? '📷 Фото' : (msg.file ? '📎 ' + msg.file.name : ''));
      const n = new Notification(msg.authorName || 'Vibe', {
        body: (body || '').slice(0, 140), tag: 'vibe-' + (msg.authorUid || ''), icon: 'logo.png', silent: false,
      });
      n.onclick = () => { try { window.focus(); } catch {} n.close(); };
    } catch {}
  }

  function add(msg, opts) {
    // пришло наше сообщение с сервера — убираем временный пузырь-спиннер
    if (msg.authorUid === state.uid && pendingSendIds.length && (msg.image || msg.file)) {
      removePending();
    }
    state.msgs.set(msg.id, msg);
    state.msgOrder.push(msg.id);
    const keep = nearBottom() || msg.authorUid === state.uid;
    list().appendChild(buildMsg(msg));
    trimClient();
    if (keep || (opts && opts.force)) scrollDown();
    if (msg.authorUid !== state.uid) {
      // уведомление в полноэкранном режиме
      if (App.isStageFullscreen && App.isStageFullscreen()) fsToast(msg);
      // точка на мобильной вкладке «Чат», если она не открыта
      if (App.notifyChat) App.notifyChat();
      // нативное системное уведомление на ПК (если вкладка не в фокусе)
      notifyDesktop(msg);
    }
  }

  /* системная «надпись-уведомление» по центру чата (вошёл/вышел, трансляция,
     смена кода, исключение, назначение админа). Теперь это НАСТОЯЩЕЕ сообщение
     (system:true): хранится, можно ставить реакции, админ может удалить. */
  function addSystem(msg) {
    if (!msg || !msg.text) return;
    if (state.msgs.has(msg.id)) return; // защита от дубля
    if (!msg.reactions) msg.reactions = {};
    const keep = nearBottom();
    state.msgs.set(msg.id, msg);
    state.msgOrder.push(msg.id);
    list().appendChild(buildMsg(msg));
    if (keep) scrollDown();
    if (App.notifyChat) App.notifyChat();
  }

  function applyEdit(data) {
    const msg = state.msgs.get(data.id);
    if (!msg) return;
    msg.text = data.text;
    msg.edited = true;
    const node = $(`.msg[data-id="${data.id}"]`);
    if (node) {
      const textNode = $('.msg-text', node);
      if (textNode) { textNode.textContent = ''; appendLinkified(textNode, msg.text); } // сохранить ссылки
      refreshMeta(node, msg);
    }
  }

  // мягкий лимит сообщений в DOM/памяти клиента (сервер хранит 150; держим с
  // запасом, чтобы за очень долгий сеанс не накапливать тысячи узлов и blob'ов)
  const CLIENT_MAX = 400;
  function trimClient() {
    while (state.msgOrder.length > CLIENT_MAX) {
      const id = state.msgOrder.shift();
      if (id === state.pinnedId) { state.msgOrder.unshift(id); break; } // закреп не трогаем
      revokeBlob(state.msgs.get(id));
      state.msgs.delete(id);
      const node = $(`.msg[data-id="${id}"]`);
      if (node) node.remove();
    }
  }

  // освобождаем blob-URL сообщения (фото/файлы), иначе память течёт
  function revokeBlob(msg) {
    if (msg && msg._blobUrl) { try { URL.revokeObjectURL(msg._blobUrl); } catch {} msg._blobUrl = null; }
  }
  function revokeAllBlobs() {
    for (const m of state.msgs.values()) revokeBlob(m);
  }

  function applyDelete(data) {
    revokeBlob(state.msgs.get(data.id));
    state.msgs.delete(data.id);
    const i = state.msgOrder.indexOf(data.id);
    if (i !== -1) state.msgOrder.splice(i, 1);
    const node = $(`.msg[data-id="${data.id}"]`);
    if (node) node.remove();
    if (state.editingId === data.id) cancelEdit();
  }

  function applyReacts(data) {
    const msg = state.msgs.get(data.id);
    if (!msg) return;
    msg.reactions = data.reactions;
    const node = $(`.msg[data-id="${data.id}"]`);
    if (node) refreshReacts(node, msg);
  }

  function reset(messages) {
    revokeAllBlobs();
    state.msgs.clear();
    state.msgOrder = [];
    list().textContent = '';
    for (const t of typingMap.values()) clearTimeout(t);
    typingMap.clear();
    renderTyping();
    sentTyping = false;
    for (const m of messages) {
      state.msgs.set(m.id, m);
      state.msgOrder.push(m.id);
      list().appendChild(buildMsg(m));
    }
    clearPending();
    cancelReply();
    pendingSendIds.length = 0;
    if (selectMode) exitSelect();
    renderPinned();
    scrollDown();
  }

  /* полная очистка чата (админ нажал «Удалить чат») — убираем и сообщения,
     и эфемерные уведомления (они только в DOM) */
  function clearAll() {
    revokeAllBlobs();
    state.msgs.clear();
    state.msgOrder = [];
    state.pinnedId = null;
    list().textContent = '';        // и сообщения, и системные надписи
    $('#typingRow').textContent = '';
    if (selectMode) exitSelect();
    cancelReply();
    if (state.editingId) cancelEdit();
    renderPinned();
  }

  /* ---------- Уведомления на полном экране ---------- */

  function fsToast(msg) {
    const wrap = $('#fsToasts');
    const t = el('div', 'fs-toast');
    t.appendChild(avatarNode(authorAvatar(msg), msg.authorName));
    const col = el('div');
    col.appendChild(el('div', 'ft-name', msg.authorName));
    col.appendChild(el('div', 'ft-text', msg.text || (msg.image ? '📷 Фото' : (msg.file ? '📎 ' + msg.file.name : ''))));
    t.appendChild(col);
    wrap.appendChild(t);
    setTimeout(() => {
      t.classList.add('out');
      setTimeout(() => t.remove(), 320);
    }, 4000);
    while (wrap.children.length > 4) wrap.firstChild.remove();
  }

  /* ---------- Лайтбокс ---------- */

  let lbIds = [];
  let lbIdx = 0;

  function imageIds() {
    return state.msgOrder.filter((id) => {
      const m = state.msgs.get(id);
      return m && m.image && !m.pending; // отправляющиеся фото не листаем
    });
  }

  function openLightbox(msgId) {
    lbIds = imageIds();
    lbIdx = Math.max(0, lbIds.indexOf(msgId));
    if (!lbIds.length) return;
    renderLb();
    $('#lightbox').classList.remove('hidden');
  }

  function renderLb() {
    const msg = state.msgs.get(lbIds[lbIdx]);
    if (!msg) return closeLightbox();
    $('#lbImg').src = msg.image;
    $('#lbCounter').textContent = (lbIdx + 1) + ' / ' + lbIds.length;
    $('#lbDownload').href = msg.image;
    // расширение по реальному формату data:URL (png/webp/jpeg) — скачивается
    // в исходном формате без потерь
    const mime = (msg.image.match(/^data:([^;]+)/) || [])[1] || 'image/jpeg';
    const ext = (mime.split('/')[1] || 'jpg').replace('jpeg', 'jpg').slice(0, 4);
    $('#lbDownload').setAttribute('download', 'photo_' + fmtTime(msg.time).replace(':', '-') + '.' + ext);
    $('#lbPrev').classList.toggle('hidden', lbIds.length < 2);
    $('#lbNext').classList.toggle('hidden', lbIds.length < 2);
    lbResetZoom(false); // новое фото — сбрасываем масштаб/смещение
  }

  function lbStep(d) {
    lbIdx = (lbIdx + d + lbIds.length) % lbIds.length;
    renderLb();
  }

  function closeLightbox() {
    $('#lightbox').classList.add('hidden');
    $('#lbImg').src = '';
    lbResetZoom(false);
  }

  function lightboxOpen() {
    return !$('#lightbox').classList.contains('hidden');
  }

  /* ---------- Зум фото (колесо / пинч / панорама), как в Telegram ---------- */
  let lbScale = 1, lbTx = 0, lbTy = 0;
  function lbApply(anim) {
    const img = $('#lbImg');
    img.style.transition = anim ? 'transform .2s cubic-bezier(.22,.9,.3,1.1)' : 'none';
    img.style.transform = 'translate(' + lbTx + 'px,' + lbTy + 'px) scale(' + lbScale + ')';
    img.style.cursor = lbScale > 1 ? 'grab' : '';
    $('#lightbox').classList.toggle('lb-zoomed', lbScale > 1);
  }
  function lbResetZoom(anim) { lbScale = 1; lbTx = 0; lbTy = 0; lbApply(anim); }
  function lbClampPan() {
    const img = $('#lbImg');
    const maxX = Math.max(0, (img.clientWidth * lbScale - window.innerWidth) / 2 + 30);
    const maxY = Math.max(0, (img.clientHeight * lbScale - window.innerHeight) / 2 + 30);
    lbTx = Math.max(-maxX, Math.min(maxX, lbTx));
    lbTy = Math.max(-maxY, Math.min(maxY, lbTy));
  }
  // зум к точке (cx,cy) экрана с коэффициентом factor (origin картинки — центр)
  function lbZoomAt(cx, cy, factor) {
    const ox = window.innerWidth / 2, oy = window.innerHeight / 2;
    const ns = Math.max(1, Math.min(6, lbScale * factor));
    if (ns === lbScale) return;
    const k = ns / lbScale;
    lbTx = cx - k * (cx - ox - lbTx) - ox;
    lbTy = cy - k * (cy - oy - lbTy) - oy;
    lbScale = ns;
    if (lbScale === 1) { lbTx = 0; lbTy = 0; } else lbClampPan();
    lbApply(true);
  }
  function lbDist(t) { return Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY); }
  function lbMid(t) { return { x: (t[0].clientX + t[1].clientX) / 2, y: (t[0].clientY + t[1].clientY) / 2 }; }
  function initLightboxZoom() {
    const lb = $('#lightbox');
    const img = $('#lbImg');
    lb.addEventListener('wheel', (e) => {
      if (!lightboxOpen()) return;
      e.preventDefault();
      lbZoomAt(e.clientX, e.clientY, e.deltaY < 0 ? 1.2 : 1 / 1.2);
    }, { passive: false });
    img.addEventListener('dblclick', (e) => {
      e.preventDefault();
      if (lbScale > 1) lbResetZoom(true); else lbZoomAt(e.clientX, e.clientY, 2.5);
    });
    // мышь: панорама при увеличении
    let drag = false, px = 0, py = 0;
    img.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'touch' || lbScale <= 1) return;
      drag = true; px = e.clientX; py = e.clientY; img.style.cursor = 'grabbing';
      try { img.setPointerCapture(e.pointerId); } catch {}
    });
    img.addEventListener('pointermove', (e) => {
      if (!drag) return;
      lbTx += e.clientX - px; lbTy += e.clientY - py; px = e.clientX; py = e.clientY;
      lbClampPan(); lbApply(false);
    });
    const endDrag = () => { if (drag) { drag = false; img.style.cursor = lbScale > 1 ? 'grab' : ''; } };
    img.addEventListener('pointerup', endDrag);
    img.addEventListener('pointercancel', endDrag);
    // тач: пинч-зум двумя пальцами + панорама одним при увеличении
    let pd = 0, tdrag = false, tx0 = 0, ty0 = 0;
    img.addEventListener('touchstart', (e) => {
      if (e.touches.length === 2) { pd = lbDist(e.touches); tdrag = false; }
      else if (e.touches.length === 1 && lbScale > 1) { tdrag = true; tx0 = e.touches[0].clientX; ty0 = e.touches[0].clientY; }
    }, { passive: true });
    img.addEventListener('touchmove', (e) => {
      if (e.touches.length === 2) {
        e.preventDefault();
        const d = lbDist(e.touches); const m = lbMid(e.touches);
        if (pd > 0) lbZoomAt(m.x, m.y, d / pd);
        pd = d;
      } else if (tdrag && e.touches.length === 1) {
        e.preventDefault();
        lbTx += e.touches[0].clientX - tx0; lbTy += e.touches[0].clientY - ty0;
        tx0 = e.touches[0].clientX; ty0 = e.touches[0].clientY;
        lbClampPan(); lbApply(false);
      }
    }, { passive: false });
    img.addEventListener('touchend', (e) => { if (!e.touches.length) { pd = 0; tdrag = false; } });
  }

  /* ---------- Инициализация ---------- */

  function init() {
    const input = $('#chatInput');

    /* спросить разрешение на desktop-уведомления один раз — по первому жесту
       (браузеры требуют пользовательское действие для requestPermission) */
    if ('Notification' in window && Notification.permission === 'default') {
      const askNotif = () => {
        document.removeEventListener('pointerdown', askNotif);
        try { Notification.requestPermission().catch(() => {}); } catch {}
      };
      document.addEventListener('pointerdown', askNotif, { once: true });
    }

    $('#chatForm').addEventListener('submit', (e) => {
      e.preventDefault();
      submit();
    });
    $('#btnCancelEdit').addEventListener('click', cancelEdit);
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && state.editingId) { cancelEdit(); return; }
      // Enter — отправить, Shift+Enter — перенос строки (как в Telegram)
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        submit();
      }
    });

    /* «печатает»: на сенсорных — пока открыта клавиатура (фокус),
       на ПК — пока реально печатает */
    input.addEventListener('input', () => {
      autoGrow();
      updateAiUi();
      if (input.value) pingTyping();
      else emitTyping(false);
    });
    input.addEventListener('scroll', () => {
      const mirror = $('#aiMirror');
      if (mirror) mirror.scrollTop = input.scrollTop;
    });
    if (IS_TOUCH) {
      input.addEventListener('focus', () => emitTyping(true));
    }
    input.addEventListener('blur', () => {
      clearTimeout(typingIdleTimer);
      emitTyping(false);
    });

    /* выбор модели ИИ: молния (быстро) / мозг (умно, с фото и файлами) */
    $('#aiModeFast').addEventListener('click', () => setAiModel('fast'));
    $('#aiModeSmart').addEventListener('click', () => setAiModel('smart'));
    setAiModel('fast'); // по умолчанию — молния

    /* лайтбокс */
    initLightboxZoom();
    $('#lbClose').addEventListener('click', closeLightbox);
    $('#lbPrev').addEventListener('click', () => lbStep(-1));
    $('#lbNext').addEventListener('click', () => lbStep(1));
    $('#lightbox').addEventListener('click', (e) => {
      if (e.target === $('#lightbox')) closeLightbox();
    });
    document.addEventListener('keydown', (e) => {
      if (!lightboxOpen()) return;
      if (e.key === 'Escape') closeLightbox();
      else if (e.key === 'ArrowLeft') lbStep(-1);
      else if (e.key === 'ArrowRight') lbStep(1);
    });

    /* кнопка прикрепления файла (и на ПК, и на мобильных) */
    $('#btnAttach').addEventListener('click', () => $('#fileInput').click());
    $('#fileInput').addEventListener('change', (e) => {
      const files = Array.from(e.target.files || []);
      e.target.value = '';
      addFiles(files); // фото копятся в сетку превью, прочее — как раньше
    });

    /* закреплённое сообщение */
    $('#pinnedBar').addEventListener('click', (e) => {
      if (e.target.closest('.icon-btn-mini')) return;
      jumpToPinned();
    });
    $('#btnUnpin').addEventListener('click', () => {
      App.socket.emit('chat:pin', { id: null });
    });

    /* мультивыбор сообщений */
    $('#selDone').addEventListener('click', exitSelect);
    $('#selCopy').addEventListener('click', copySelected);
    $('#selDelete').addEventListener('click', deleteSelected);
    // в режиме выбора обычный тап по сообщению — отметить/снять
    list().addEventListener('click', (e) => {
      if (!selectMode) return;
      const node = e.target.closest && e.target.closest('.msg');
      if (!node || !node.dataset.id) return;
      e.preventDefault();
      toggleSelect(node.dataset.id);
    });

    /* отмена ответа */
    $('#btnCancelReply').addEventListener('click', cancelReply);
    $('#chatInput').addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && replyingTo) cancelReply();
    });

    /* перетаскивание файлов */
    let dragDepth = 0;
    window.addEventListener('dragenter', (e) => {
      if (!state.joined) return;
      if (e.dataTransfer && Array.from(e.dataTransfer.types).includes('Files')) {
        dragDepth++;
        $('#dropOverlay').classList.remove('hidden');
      }
    });
    window.addEventListener('dragleave', () => {
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) $('#dropOverlay').classList.add('hidden');
    });
    window.addEventListener('dragover', (e) => e.preventDefault());
    window.addEventListener('drop', (e) => {
      e.preventDefault();
      dragDepth = 0;
      $('#dropOverlay').classList.add('hidden');
      if (!state.joined) return;
      const files = Array.from((e.dataTransfer && e.dataTransfer.files) || []);
      addFiles(files);
    });

    /* вставка из буфера обмена */
    input.addEventListener('paste', (e) => {
      const items = e.clipboardData && e.clipboardData.items;
      if (!items) return;
      const imgs = [];
      for (const it of items) {
        if (it.type && it.type.startsWith('image/')) { const f = it.getAsFile(); if (f) imgs.push(f); }
      }
      if (imgs.length) { e.preventDefault(); addFiles(imgs); }
    });
  }

  return { init, add, addSystem, addP2PFile, fileProgress, applyEdit, applyDelete, applyReacts, reset, clearAll, cancelEdit, setTyping, setPinned, setAiTyping };
})();
