'use strict';

/*
 * vibeExtensions — каркас глобальных расширений Vibe.
 *
 * Идея: расширения «глобально» меняют сайт, добавляя функции. Все они работают
 * в зоне сцены (там, где идёт демонстрация). Одновременно активно ОДНО
 * расширение — остальные заморожены (оптимизация). Демонстрация экрана — тоже
 * расширение (первая кнопка лаунчера), но её сетевой жизненный цикл живёт в
 * app.js (LiveKit/P2P), поэтому здесь она не регистрируется как обычное.
 *
 * Запуск/остановку расширения координирует app.js (через сервер: ext:start /
 * ext:stop / ext:state). Этот модуль отвечает за:
 *   • реестр расширений (register/get/list);
 *   • построение лаунчера (меню запуска) с hover-подписями в стиле macOS Dock.
 *
 * Дескриптор расширения:
 *   {
 *     id,            // строковый id (совпадает с серверным EXT_TITLES)
 *     title,         // отображаемое имя (для кнопки и подписи)
 *     icon,          // имя SVG-иконки (#i-<icon>)
 *     mount(host, ctx),   // смонтировать UI в host (ctx: { isAdmin, socket, code })
 *     unmount(),          // снять UI и освободить ресурсы (или «заморозить»)
 *     freeze?(), unfreeze?(), // необяз.: тонкая заморозка/разморозка
 *   }
 */
const VibeExt = (() => {
  const registry = new Map(); // id -> дескриптор

  function register(desc) {
    if (!desc || !desc.id) return;
    registry.set(desc.id, desc);
  }
  function get(id) { return registry.get(id) || null; }
  function list() { return Array.from(registry.values()); }
  function has(id) { return registry.has(id); }

  /* Построить лаунчер расширений (меню запуска в зоне сцены).
     entries: [{ id, icon, title, onClick }] — app.js добавляет демку первой,
     затем расширения из реестра. Возвращает корневой узел. */
  function buildLauncher(entries) {
    const root = el('div', 'ext-launcher-inner');
    root.appendChild(el('div', 'ext-launch-head', 'Что запустим?'));

    const grid = el('div', 'ext-grid');
    entries.forEach((e, i) => {
      const btn = el('button', 'ext-btn');
      btn.type = 'button';
      btn.dataset.ext = e.id;
      btn.style.setProperty('--i', i); // для каскадной анимации появления

      const ic = el('span', 'ext-ic');
      ic.appendChild(icon(e.icon));
      btn.appendChild(ic);

      // Подпись-«пузырёк» НАД кнопкой — всплывает при наведении (macOS Dock).
      btn.appendChild(el('span', 'ext-tip', e.title));
      // Подпись под иконкой — видна всегда (нужна на сенсорных, где нет hover).
      btn.appendChild(el('span', 'ext-cap', e.title));

      btn.addEventListener('click', () => { haptic(); e.onClick && e.onClick(e.id); });
      grid.appendChild(btn);
    });
    root.appendChild(grid);
    return root;
  }

  return { register, get, list, has, buildLauncher };
})();
