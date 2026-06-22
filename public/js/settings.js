'use strict';

/* Настройки: профиль, аватар, тег-пасхалка, устройства, темы */

const Settings = (() => {
  const THEMES = [
    { id: 'graphite', name: 'Графит', sw: 'linear-gradient(135deg, #7c8cff, #a78bff)' },
    { id: 'midnight', name: 'Полночь', sw: 'linear-gradient(135deg, #5b9dff, #7d83ff)' },
    { id: 'aurora', name: 'Аврора', sw: 'linear-gradient(135deg, #2fd29a, #37c2cf)' },
    { id: 'sunset', name: 'Закат', sw: 'linear-gradient(135deg, #ff9d6b, #ff7090)' },
    { id: 'neon', name: 'Неон', sw: 'linear-gradient(135deg, #b06bff, #ff7ab0)' },
    { id: 'ocean', name: 'Океан', sw: 'linear-gradient(135deg, #3db8f0, #34cfc0)' },
    { id: 'cherry', name: 'Вишня', sw: 'linear-gradient(135deg, #ff5e83, #ff8f6e)' },
    { id: 'cosmos', name: 'Космос', sw: 'linear-gradient(135deg, #8f7aff, #c47aff)' },
    { id: 'amber', name: 'Янтарь', sw: 'linear-gradient(135deg, #ffc861, #ff9d5b)' },
  ];
  const THEME_COLORS = {
    graphite: '#0d0e12', midnight: '#080c18', aurora: '#08130f', sunset: '#160e0c',
    neon: '#0d0816', ocean: '#051420', cherry: '#170b11', cosmos: '#0b0718', amber: '#15100a',
  };

  function applyTheme(id) {
    if (!THEMES.some((t) => t.id === id)) id = 'graphite';
    state.theme = id;
    document.documentElement.dataset.theme = id;
    const meta = $('meta[name="theme-color"]');
    if (meta) meta.content = THEME_COLORS[id];
    LS.set('theme', id);
    $$('.theme-card').forEach((c) => c.classList.toggle('sel', c.dataset.id === id));
  }

  /* ---------- Применение профиля ---------- */

  function commitProfile() {
    LS.set('name', state.name);
    LS.set('avatar', state.avatar);
    LS.set('tag', state.tag);
    refreshPreviews();
    if (state.joined && App.socket) {
      App.socket.emit('profile:update', { name: state.name, avatar: state.avatar, tag: state.tag });
      // обновляем себя локально
      const me = state.members.get(state.selfId);
      if (me) { me.name = state.name; me.avatar = state.avatar; me.tag = state.tag; }
      if (App.renderMembers) App.renderMembers();
    }
  }

  function refreshPreviews() {
    const home = $('#homeAvatar');
    if (home) fillAvatar(home, state.avatar, state.name || 'Г');
    const prev = $('#setAvatarPreview');
    if (prev) fillAvatar(prev, state.avatar, state.name || 'Г');
    markPickers();
    updateTagRow();
  }

  /* ---------- Кастомизация аватара (фон / смайлик / фото) ---------- */

  // выбор ФОНА (градиента) — смайлик сохраняется (он независим от фона)
  function setAvatarBg(idx) {
    const em = avatarEmoji(state.avatar);
    state.avatar = 'g:' + idx + (em ? '~' + em : '');
    state.avatarFull = null; LS.set('avatarFull', null); // это градиент, не фото
    commitProfile();
    markPickers();
  }
  // выбор СМАЙЛИКА — фон (градиент ИЛИ загруженное фото) сохраняется
  function setAvatarEmojiPart(emoji) {
    let base = avatarBase(state.avatar);
    if (!base.startsWith('g:') && !base.startsWith('data:')) base = 'g:' + Math.floor(Math.random() * GRADIENTS.length);
    state.avatar = base + (emoji ? '~' + emoji : '');
    commitProfile();
    markPickers();
  }
  async function setAvatarPhoto(file) {
    if (!file) return;
    try {
      const em = avatarEmoji(state.avatar);                 // смайлик переносим на фото
      state.avatar = (await compressImage(file, 256, 0.88)) + (em ? '~' + em : '');
      try {
        state.avatarFull = (file.size <= 2.6 * 1024 * 1024)
          ? await readAsDataURL(file) : await compressImage(file, 2048, 0.95);
        LS.set('avatarFull', state.avatarFull);
      } catch { state.avatarFull = null; LS.set('avatarFull', null); }
      commitProfile();
      markPickers();
    } catch { toast('Не удалось загрузить фото', true); }
  }

  // подсветить выбранное в открытых панелях кастомизации
  function markPickers() {
    const bg = avatarBgIndex(state.avatar);
    const isPhoto = avatarBase(state.avatar).startsWith('data:');
    const em = avatarEmoji(state.avatar);
    $$('.av-option[data-bg]').forEach((o) => o.classList.toggle('sel', !isPhoto && +o.dataset.bg === bg));
    // плитка «+»: если загружено своё фото — показываем ЕГО прямо на ней
    $$('.av-opt-add').forEach((o) => {
      if (isPhoto) {
        fillAvatar(o, state.avatar, state.name);
        o.classList.add('av-has-photo', 'sel'); o.title = 'Сменить фото';
      } else {
        o.classList.remove('av-has-photo', 'sel');
        o.style.background = ''; o.textContent = '+'; o.title = 'Загрузить своё фото';
      }
    });
    $$('.emoji-opt[data-em]').forEach((o) => o.classList.toggle('sel', o.dataset.em === em));
    $$('.emoji-opt-none').forEach((o) => o.classList.toggle('sel', !em));
    // показать выбранный смайлик поверх градиентов-опций (превью комбинации)
    $$('.av-option[data-bg]').forEach((o) => {
      if (em) { o.textContent = em; o.classList.add('av-emoji'); }
      else { o.textContent = ''; o.classList.remove('av-emoji'); }
    });
  }

  // панель «Фон»: плитка «+» (на ней же показывается своё фото), затем
  // градиенты по палитре. markPickers() заполнит «+» (фото или плюс).
  function buildAvatarPane(pane) {
    const grid = el('div', 'av-grid');
    const add = el('button', 'av-option av-opt-add');
    add.type = 'button';
    add.textContent = '+';
    add.addEventListener('click', () => $('#avatarFile').click());
    grid.appendChild(add);
    GRADIENT_ORDER.forEach((i) => {
      const o = el('button', 'av-option');
      o.type = 'button';
      o.dataset.bg = i;
      o.style.background = GRADIENTS[i];
      o.addEventListener('click', () => setAvatarBg(i));
      grid.appendChild(o);
    });
    pane.appendChild(grid);
    markPickers();
  }

  // панель «Смайлик»: «без смайлика» (буква), затем все смайлики
  function buildEmojiPane(pane) {
    const grid = el('div', 'emoji-grid');
    const none = el('button', 'emoji-opt emoji-opt-none');
    none.type = 'button';
    none.title = 'Без смайлика (первая буква)';
    none.appendChild(icon('close', true));
    none.addEventListener('click', () => setAvatarEmojiPart(null));
    grid.appendChild(none);
    AVATAR_EMOJIS.forEach((em) => {
      const o = el('button', 'emoji-opt', em);
      o.type = 'button';
      o.dataset.em = em;
      o.addEventListener('click', () => setAvatarEmojiPart(em));
      grid.appendChild(o);
    });
    pane.appendChild(grid);
  }

  // панель «Темы» (для настроек): все темы сайта
  function buildThemePane(pane) {
    const grid = el('div', 'theme-grid');
    THEMES.forEach((t) => {
      const card = el('div', 'theme-card' + (state.theme === t.id ? ' sel' : ''));
      card.dataset.id = t.id;
      const sw = el('div', 'theme-swatch');
      sw.style.background = t.sw;
      card.appendChild(sw);
      card.appendChild(el('div', 'theme-name', t.name));
      card.addEventListener('click', () => {
        applyTheme(t.id);
        $$('.theme-card', grid).forEach((c) => c.classList.toggle('sel', c.dataset.id === t.id));
      });
      grid.appendChild(card);
    });
    pane.appendChild(grid);
  }

  /* всплывающее меню аватара на главной: вкладки Фон / Смайлик */
  function openAvatarMenu(anchor) {
    let menu = $('#avatarMenu');
    if (menu) menu.remove();
    menu = el('div', 'avatar-menu');
    menu.id = 'avatarMenu';
    const tabs = makeSwipeTabs([
      { icon: 'image', label: 'Фон', fill: buildAvatarPane },
      { icon: 'smile', label: 'Смайлик', fill: buildEmojiPane },
    ], 0);
    menu.appendChild(tabs);
    document.body.appendChild(menu);
    markPickers();
    // позиционируем у аватара, в пределах экрана
    const r = anchor.getBoundingClientRect();
    const mw = menu.offsetWidth, mh = menu.offsetHeight;
    let left = Math.min(r.left, window.innerWidth - mw - 10);
    let top = r.bottom + 8;
    if (top + mh > window.innerHeight - 10) top = Math.max(10, r.top - mh - 8);
    menu.style.left = Math.max(10, left) + 'px';
    menu.style.top = top + 'px';
    const onDown = (e) => { if (!menu.contains(e.target) && e.target !== anchor) closeAvatarMenu(); };
    const onKey = (e) => { if (e.key === 'Escape') closeAvatarMenu(); };
    menu.__cleanup = () => { document.removeEventListener('pointerdown', onDown); document.removeEventListener('keydown', onKey); };
    setTimeout(() => { document.addEventListener('pointerdown', onDown); document.addEventListener('keydown', onKey); }, 0);
  }
  function closeAvatarMenu() {
    const menu = $('#avatarMenu');
    if (menu) { if (menu.__cleanup) menu.__cleanup(); menu.remove(); }
  }

  /* тайная опция: тег появляется только у особого имени */
  function updateTagRow() {
    const row = $('#tagRow');
    if (!row) return;
    row.classList.toggle('hidden', !hasEasterTag(state.name));
  }

  /* ---------- Устройства ---------- */

  async function fillDevices() {
    const micSel = $('#micSelect');
    const camSel = $('#camSelect');
    micSel.textContent = '';
    camSel.textContent = '';
    let devices = [];
    try { devices = await navigator.mediaDevices.enumerateDevices(); } catch {}
    const mics = devices.filter((d) => d.kind === 'audioinput');
    const cams = devices.filter((d) => d.kind === 'videoinput');
    const fill = (sel, items, savedId, defLabel) => {
      if (!items.length) {
        const o = el('option', '', 'Не найдено');
        o.value = '';
        sel.appendChild(o);
        return;
      }
      items.forEach((d, i) => {
        const o = el('option', '', d.label || defLabel + ' ' + (i + 1));
        o.value = d.deviceId;
        sel.appendChild(o);
      });
      if (savedId && items.some((d) => d.deviceId === savedId)) sel.value = savedId;
    };
    fill(micSel, mics, state.devices.micId, 'Микрофон');
    fill(camSel, cams, state.devices.camId, 'Камера');
    const noLabels = devices.length > 0 && devices.every((d) => !d.label);
    $('#btnPermAV').classList.toggle('hidden', !noLabels && devices.length > 0);
  }

  /* ---------- Открытие ---------- */

  /* подпись кнопки положения блока участников зависит от текущего состояния */
  function refreshMembersPosBtn() {
    const btn = $('#btnToggleMembersPos');
    if (!btn) return;
    const down = App.isMembersBottom && App.isMembersBottom();
    btn.textContent = down ? 'Участники: вернуть вбок' : 'Участники: переместить вниз';
  }

  // свайп-вкладки кастомизации в настройках: Фон / Смайлик / Темы.
  // Перестраиваем при каждом открытии — чтобы подтянулись своё фото и выбор.
  function buildCustTabs() {
    const box = $('#custTabs');
    if (!box) return;
    box.textContent = '';
    box.appendChild(makeSwipeTabs([
      { icon: 'circle', label: 'Фон', fill: buildAvatarPane },
      { icon: 'smile', label: 'Смайлик', fill: buildEmojiPane },
      { icon: 'rrect', label: 'Темы', fill: buildThemePane },
    ], 0));
    markPickers();
  }

  function open() {
    $('#setName').value = state.name;
    $('#setTag').value = state.tag;
    buildCustTabs();
    refreshPreviews();
    refreshMembersPosBtn();
    fillDevices();
    const ns = $('#nsToggle'); if (ns) ns.checked = !!state.denoise;
    // «Полный перезапуск» — только админу в активной комнате
    const restart = $('#btnRoomRestart');
    if (restart) restart.classList.toggle('hidden', !(state.joined && isSelfHost()));
    $('#settingsModal').classList.remove('hidden');
  }

  function close() {
    const name = $('#setName').value.trim().slice(0, 24);
    if (name && name !== state.name) {
      state.name = name;
      commitProfile();
    }
    $('#settingsModal').classList.add('hidden');
  }

  /* ---------- Инициализация ---------- */

  function init() {
    applyTheme(state.theme);

    /* загрузка своего фото (кнопка «+» в выборе фона / меню аватара) */
    $('#avatarFile').addEventListener('change', (e) => {
      const file = e.target.files[0];
      e.target.value = '';
      setAvatarPhoto(file);
    });
    // аватарки, смайлики и темы теперь в свайп-вкладках (#custTabs),
    // строятся при открытии настроек (buildCustTabs)

    /* имя — применяем по Enter и при потере фокуса */
    const nameInput = $('#setName');
    const commitName = () => {
      const v = nameInput.value.trim().slice(0, 24);
      if (v && v !== state.name) {
        state.name = v;
        commitProfile();
      }
    };
    nameInput.addEventListener('change', commitName);
    nameInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { commitName(); nameInput.blur(); } });

    /* тег-пасхалка */
    const tagInput = $('#setTag');
    const commitTag = () => {
      const v = Array.from(tagInput.value.trim()).slice(0, 12).join('');
      if (v !== state.tag) {
        state.tag = v;
        commitProfile();
      }
    };
    tagInput.addEventListener('change', commitTag);
    tagInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { commitTag(); tagInput.blur(); } });

    /* устройства */
    $('#btnPermAV').addEventListener('click', async () => {
      try {
        const s = await navigator.mediaDevices.getUserMedia({ audio: true, video: true });
        s.getTracks().forEach((t) => t.stop());
      } catch {
        try {
          const s = await navigator.mediaDevices.getUserMedia({ audio: true });
          s.getTracks().forEach((t) => t.stop());
        } catch {}
      }
      fillDevices();
    });
    $('#micSelect').addEventListener('change', (e) => {
      state.devices.micId = e.target.value || null;
      LS.set('devices', state.devices);
      if (state.micOn && App.restartMic) App.restartMic();
    });
    $('#camSelect').addEventListener('change', (e) => {
      state.devices.camId = e.target.value || null;
      LS.set('devices', state.devices);
      if (App.clearCamFlip) App.clearCamFlip(); // явный выбор важнее «переворота»
      if (state.camOn && App.restartCam) App.restartCam();
    });

    /* шумоподавление микрофона (RNNoise, ПК/Android). На iOS подавление —
       системное (без AudioContext, см. урок об эхо), поэтому тумблер прячем. */
    const nsToggle = $('#nsToggle');
    if (nsToggle && typeof Denoise !== 'undefined') {
      if (Denoise.isIOS()) { const r = $('#nsRow'); if (r) r.classList.add('hidden'); }
      Denoise.setEnabled(state.denoise);
      nsToggle.checked = !!state.denoise;
      nsToggle.addEventListener('change', () => {
        state.denoise = nsToggle.checked;
        LS.set('denoise', state.denoise);
        Denoise.setEnabled(state.denoise);
        if (state.micOn && App.restartMic) App.restartMic(); // перезахват с/без RNNoise
        toast(state.denoise ? 'Шумоподавление включено' : 'Шумоподавление выключено');
      });
    }

    /* положение блока участников (ПК/планшет) */
    const posBtn = $('#btnToggleMembersPos');
    if (posBtn) posBtn.addEventListener('click', () => {
      if (App.toggleMembersBottom) App.toggleMembersBottom();
      refreshMembersPosBtn();
    });

    /* открыть/закрыть */
    $('#btnSettings').addEventListener('click', open);
    $('#btnSettingsClose').addEventListener('click', close);
    $('#settingsModal').addEventListener('click', (e) => {
      if (e.target === $('#settingsModal')) close();
    });

    /* полный перезапуск комнаты (только админ) */
    const restartBtn = $('#btnRoomRestart');
    if (restartBtn) restartBtn.addEventListener('click', async () => {
      if (!isSelfHost()) return;
      const ok = await confirmDlg(
        'Полностью перезапустить комнату? Чат очистится, демонстрация и расширения выключатся, соединения переустановятся. Участники останутся в комнате.',
        'Перезапустить');
      if (ok) { App.socket.emit('room:restart'); close(); }
    });

    /* панель «Сведения» */
    const aboutModal = $('#aboutModal');
    const closeAbout = () => aboutModal.classList.add('hidden');
    $('#btnAbout').addEventListener('click', () => aboutModal.classList.remove('hidden'));
    $('#aboutClose').addEventListener('click', closeAbout);
    aboutModal.addEventListener('click', (e) => { if (e.target === aboutModal) closeAbout(); });

    refreshPreviews();
  }

  return {
    init, open, applyTheme, refreshPreviews, commitProfile,
    openAvatarMenu, closeAvatarMenu,
    buildAvatarPane, buildEmojiPane, buildThemePane, markPickers,
  };
})();
