'use strict';

const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const { Server } = require('socket.io');

const PORT = process.env.PORT || 3000;
const SERVER_VERSION = '3.2 preview';

/* ---------------- LiveKit Cloud (SFU для демонстрации) ----------------
   Когда заданы переменные окружения LIVEKIT_URL / LIVEKIT_API_KEY /
   LIVEKIT_API_SECRET, демонстрация экрана идёт через LiveKit Cloud (SFU):
   шарер кодирует видео ОДИН раз, сервер LiveKit раздаёт его каждому зрителю
   адаптивно — стабильный 1080p60 на любом числе зрителей и слабых устройствах.
   Если переменные не заданы — сайт работает как раньше, демка по P2P-mesh.
   Токен доступа (JWT, HS256) подписываем сами через crypto — без внешних
   зависимостей, чтобы деплой оставался лёгким. */
const LIVEKIT_URL = process.env.LIVEKIT_URL || '';
const LIVEKIT_API_KEY = process.env.LIVEKIT_API_KEY || '';
const LIVEKIT_API_SECRET = process.env.LIVEKIT_API_SECRET || '';
const LIVEKIT_ON = !!(LIVEKIT_URL && LIVEKIT_API_KEY && LIVEKIT_API_SECRET);

function b64url(input) {
  return Buffer.from(input).toString('base64')
    .replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

// Access Token LiveKit: JWT с грантом video.* (присоединиться, публиковать,
// подписываться, слать данные). Совместим с серверным SDK LiveKit.
function livekitToken(identity, name, room) {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'HS256', typ: 'JWT' };
  const payload = {
    iss: LIVEKIT_API_KEY,
    sub: identity,
    name: name || undefined,
    nbf: now - 5,
    exp: now + 12 * 60 * 60, // токен живёт 12 часов (хватает на долгий сеанс)
    jti: crypto.randomUUID(),
    video: {
      room,
      roomJoin: true,
      canPublish: true,
      canSubscribe: true,
      canPublishData: true,
    },
  };
  const head = b64url(JSON.stringify(header));
  const body = b64url(JSON.stringify(payload));
  const sig = crypto.createHmac('sha256', LIVEKIT_API_SECRET)
    .update(head + '.' + body).digest();
  return head + '.' + body + '.' + b64url(sig);
}

/* ---------------- TURN: один ключ Metered (REST) ----------------
   Чтобы не хранить 3 переменные (URL/USER/PASS), Metered отдаёт готовый список
   ICE-серверов по ОДНОМУ ключу: GET https://<домен>.metered.live/api/v1/turn/
   credentials?apiKey=KEY. Кэшируем на 10 минут (учётные данные временные).
   METERED_DOMAIN — поддомен вашего приложения Metered (например myapp). */
const METERED_API_KEY = process.env.METERED_API_KEY || '';
const METERED_DOMAIN = process.env.METERED_DOMAIN || '';
let meteredCache = { at: 0, servers: null };
async function meteredIce() {
  if (!METERED_API_KEY || !METERED_DOMAIN) return null;
  if (meteredCache.servers && Date.now() - meteredCache.at < 10 * 60 * 1000) {
    return meteredCache.servers;
  }
  try {
    const url = `https://${METERED_DOMAIN}.metered.live/api/v1/turn/credentials?apiKey=${encodeURIComponent(METERED_API_KEY)}`;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 6000);
    let resp;
    try { resp = await fetch(url, { signal: ctrl.signal }); }
    finally { clearTimeout(timer); }
    if (!resp.ok) return meteredCache.servers; // при сбое — прошлый кэш
    const list = await resp.json();
    if (Array.isArray(list) && list.length) {
      meteredCache = { at: Date.now(), servers: list };
      return list;
    }
  } catch {}
  return meteredCache.servers;
}

const app = express();
app.disable('x-powered-by');
app.use(express.static(path.join(__dirname, 'public'), {
  // короткий кэш: после деплоя обновления доходят максимум за 10 минут,
  // а ссылки с ?v=N в index.html обновляют файлы мгновенно
  maxAge: '10m',
  setHeaders(res, filePath) {
    // html всегда свежий, чтобы обновления сайта подхватывались сразу
    if (filePath.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache');
  },
}));
app.get('/healthz', (req, res) => res.send('ok ' + SERVER_VERSION));
// ICE-серверы. Несколько STUN для надёжного определения внешнего адреса.
// TURN-ретранслятор ОБЯЗАТЕЛЕН, когда участники в разных сетях (разные
// города, мобильный интернет, строгий NAT): без него голос и демка не
// доходят, хотя чат работает. Свой надёжный TURN задаётся через переменные
// окружения TURN_URL / TURN_USER / TURN_PASS (см. README). Ненадёжный
// публичный TURN намеренно НЕ хардкодим, чтобы не создавать ложного
// ощущения «всё уже настроено».
app.get('/ice', async (req, res) => {
  // STUN от разных провайдеров: Google местами придушен (в т.ч. в части
  // российских сетей), Cloudflare/Twilio обычно доступны. Браузер опросит
  // все и возьмёт первый ответивший — так выше шанс определить внешний адрес
  // и пробить NAT без VPN. Но для РАЗНЫХ сетей/строгого NAT всё равно нужен
  // TURN — STUN сам по себе symmetric NAT не пробивает.
  const ice = [
    { urls: [
      'stun:stun.l.google.com:19302',
      'stun:stun1.l.google.com:19302',
      'stun:stun2.l.google.com:19302',
      'stun:stun.cloudflare.com:3478',
      'stun:global.stun.twilio.com:3478',
    ] },
  ];
  // 1) Один ключ Metered (REST) — приоритетный путь: меньше переменных,
  //    учётные данные с истечением (безопаснее) и обычно есть TURN over TLS:443
  //    (turns:443 проходит сквозь строгие фаерволы — лучший шанс без VPN).
  const metered = await meteredIce();
  if (metered) {
    for (const s of metered) ice.push(s);
  } else if (process.env.TURN_URL && process.env.TURN_USER && process.env.TURN_PASS) {
    // 2) Запасной путь: статический TURN из 3 переменных (как раньше).
    ice.push({
      urls: process.env.TURN_URL.split(',').map((u) => u.trim()).filter(Boolean),
      username: process.env.TURN_USER,
      credential: process.env.TURN_PASS,
    });
  }
  res.json({ iceServers: ice });
});

/* ---------------- LiveKit: доступность и токены ---------------- */
// Клиент спрашивает, включён ли LiveKit, ещё ДО старта демки, чтобы выбрать
// путь (SFU или P2P). Секрет не отдаём — только факт включения и URL.
app.get('/livekit/config', (req, res) => {
  res.json({ enabled: LIVEKIT_ON, url: LIVEKIT_ON ? LIVEKIT_URL : null });
});
// Выдаём токен доступа на конкретную комнату/личность. Комната = код Vibe,
// identity = uid участника (уникален), name = отображаемое имя.
app.post('/livekit/token', express.json({ limit: '64kb' }), (req, res) => {
  if (!LIVEKIT_ON) return res.status(503).json({ error: 'not-configured' });
  const b = req.body || {};
  const room = cleanStr(b.room, 24);
  const identity = cleanStr(b.identity, 80);
  const name = cleanStr(b.name, 40);
  if (!room || !identity) return res.status(400).json({ error: 'bad-request' });
  // токен выдаём только на СУЩЕСТВУЮЩУЮ комнату — нельзя намайнить доступ в произвольную
  if (!rooms.has(room)) return res.status(404).json({ error: 'no-room' });
  try {
    const token = livekitToken(identity, name, room);
    res.json({ token, url: LIVEKIT_URL });
  } catch (e) {
    res.status(500).json({ error: 'token-failed' });
  }
});

app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

const server = http.createServer(app);
const io = new Server(server, {
  maxHttpBufferSize: 9 * 1024 * 1024,
  pingInterval: 20000,
  pingTimeout: 25000,
});

/* ---------------- Комнаты ---------------- */

const rooms = new Map(); // code -> room
// uid -> secret: подтверждение личности, чтобы по чужому uid (он виден
// другим участникам) нельзя было выдать себя за другого и угнать админа
const identities = new Map();
function identityOk(uid, secret) {
  if (!uid) return true;            // пустой uid → сервер выдаст случайный
  const known = identities.get(uid);
  if (known === undefined) { identities.set(uid, secret); return true; }
  return known === secret;
}
// uid используется хоть в одной комнате?
function identityInUse(uid) {
  for (const r of rooms.values()) {
    for (const m of r.members.values()) if (m.uid === uid) return true;
  }
  return false;
}
// освобождаем запись личности, когда uid нигде не онлайн (иначе Map растёт вечно)
function pruneIdentity(uid) {
  if (uid && !identityInUse(uid)) identities.delete(uid);
}
const CODE_CHARS = '0123456789';
const CODE_RE = /^[0-9]{4}$/; // ровно 4 цифры
const MAX_MESSAGES = 150;                  // лимит РЕАЛЬНЫХ сообщений
const MAX_SYSTEM = 40;                     // отдельный лимит уведомлений (вошёл/вышел…)
const MAX_MEDIA_CHARS = 30 * 1024 * 1024;  // суммарный бюджет фото и файлов в истории
const MAX_MEMBERS = 12;
const HOST_GRACE_MS = 8000;     // время на возврат админа после обрыва связи
const EMPTY_ROOM_TTL = 10 * 60 * 1000; // пустая комната живёт 10 минут
// Реестр глобальных расширений (vibeExtensions): id → отображаемое имя.
// Демонстрация экрана идёт по своему пути (screen:*), здесь — прочие расширения.
const EXT_TITLES = { board: 'Доска' };
const MAX_BOARD_SNAP = 4 * 1024 * 1024; // потолок снапшота доски (символов JSON)
const MAX_BOARD_DIFF = 512 * 1024;      // потолок одного диффа доски (символов JSON)

/* ---------------- ИИ-помощник «ЫЫ» (GROQ) ---------------- */
// Ключ берётся ТОЛЬКО из переменной окружения — в код не зашит и клиенту
// не виден. На Render задаётся как GROQ_API_KEY (см. README/инструкцию).
const GROQ_KEY = process.env.GROQ_API_KEY || '';
const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';
const AI_MODEL_FAST = 'meta-llama/llama-4-scout-17b-16e-instruct';     // молния: быстрая, МУЛЬТИМОДАЛЬНАЯ (зрение)
const AI_MODEL_SMART = 'openai/gpt-oss-120b';                          // мозг: мощная текстовая (без зрения)
const AI_UID = 'ai:yy';
const AI_NAME = 'ЫЫ';
const AI_SYSTEM = 'Ты — ЫЫ, дружелюбный ИИ-помощник внутри сайта Vibe для совместного просмотра фильмов с друзьями. Отвечай по-русски, ясно и по делу, без лишней воды, если не попросили иначе. Можно с лёгким юмором. Ты — преданный и искренний фанат певицы Леди Гаги (Lady Gaga): прекрасно знаешь её дискографию, песни, эпохи и биографию, обожаешь её творчество и с радостью делишься этой любовью, когда речь заходит о музыке или поп-культуре. Математику и формулы пиши обычными символами Юникода (например √, ², ³, ×, ÷, π, ≤, ≥, ∞, °), а НЕ кодами LaTeX вроде \\sqrt или x^2.';
// слова-триггеры (регистр не важен): ИИ, ЫЫ, нейронка
const AI_TRIGGER_RE = /^\s*(ии|ыы|нейронка)(?=\s|$)[\s,:—-]*/i;

function stripAiTrigger(text) {
  return (text || '').replace(AI_TRIGGER_RE, '').trim();
}

// декод текстового файла из data:URL (для умной модели)
function dataUrlToText(dataUrl) {
  try {
    const b64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
    return Buffer.from(b64, 'base64').toString('utf8');
  } catch { return ''; }
}

async function askGroq(model, query, image, fileText, context, reactHint) {
  if (!GROQ_KEY) throw new Error('no-key');
  let userContent;
  // Зрение есть ТОЛЬКО у молнии (llama-4-scout). Мозг (gpt-oss) — текстовый.
  if (image && model === AI_MODEL_FAST) {
    userContent = [
      { type: 'text', text: query || 'Опиши это изображение.' },
      { type: 'image_url', image_url: { url: image } },
    ];
  } else {
    let q = query || '';
    if (fileText) q += '\n\n[Содержимое прикреплённого файла]:\n' + fileText;
    userContent = q || 'Привет!';
  }
  let system = AI_SYSTEM;
  if (context) {
    system += '\n\nНиже — недавняя переписка в этой комнате (время ЧЧ:ММ; в скобках' +
      ' после сообщения — поставленные реакции и кто их поставил). Используй её,' +
      ' если спрашивают о прошлых сообщениях, времени, файлах/фото или реакциях:\n' + context;
  }
  if (reactHint) system += '\n\n' + reactHint;
  const body = {
    model,
    messages: [{ role: 'system', content: system }, { role: 'user', content: userContent }],
    temperature: 0.7,
    max_tokens: 1024,
  };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 45000);
  let resp;
  try {
    resp = await fetch(GROQ_URL, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + GROQ_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
  } finally { clearTimeout(timer); }
  if (!resp.ok) {
    const t = await resp.text().catch(() => '');
    throw new Error('groq ' + resp.status + ' ' + t.slice(0, 300));
  }
  const j = await resp.json();
  const txt = j && j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content;
  return (typeof txt === 'string' ? txt : '').trim();
}

// сообщение от ИИ «ЫЫ» — кладём в историю и возвращаем для рассылки.
// aiModel ('fast'|'smart') запоминаем, чтобы ответ на это сообщение ушёл
// ТОЙ ЖЕ моделью, что его написала.
function aiMessage(room, text, mode) {
  const msg = {
    id: crypto.randomUUID(), authorUid: AI_UID, authorName: AI_NAME,
    text: cleanStr(text, 4000) || '…', image: null, file: null, reply: null,
    time: Date.now(), edited: false, reactions: {}, ai: true,
    aiModel: mode === 'smart' ? 'smart' : 'fast',
  };
  pushMessage(room, msg);
  return msg;
}

/* Полный контекст чата для ИИ: последние сообщения с автором, временем, типом
   (текст/фото/файл), системными уведомлениями и реакциями (эмодзи + кто
   поставил). Позволяет спросить ИИ о прошлых событиях. */
function buildAiContext(room) {
  const recent = room.messages.slice(-50);
  const lines = [];
  for (const m of recent) {
    const d = new Date(m.time);
    const hh = String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
    let who, body;
    if (m.system) { who = 'Система'; body = '[уведомление] ' + (m.text || ''); }
    else if (m.ai) { who = AI_NAME; body = m.text || ''; }
    else {
      who = m.authorName || 'Гость';
      const parts = [];
      if (m.text) parts.push(m.text);
      if (m.image) parts.push('[фото]');
      if (m.file) parts.push('[файл: ' + (m.file.name || 'файл') + ']');
      body = parts.join(' ') || '[вложение]';
    }
    let react = '';
    const rs = m.reactions || {};
    const keys = Object.keys(rs);
    if (keys.length) {
      react = ' (реакции: ' + keys.map((e) => {
        const names = (rs[e] || []).map((u) => (u.uid === AI_UID ? AI_NAME : u.name)).join(', ');
        return e + (names ? ' от ' + names : '');
      }).join('; ') + ')';
    }
    lines.push('[' + hh + '] ' + who + ': ' + body + react);
  }
  let out = lines.join('\n');
  if (out.length > 10000) out = out.slice(out.length - 10000); // потолок токенов
  return out;
}

// валидна ли строка как одиночная эмодзи-реакция (от ИИ)
function validReactEmoji(s) {
  if (!s || typeof s !== 'string') return null;
  const e = s.trim();
  if (!e || Array.from(e).length > 4) return null;     // это не текст
  if (!/\p{Extended_Pictographic}/u.test(e)) return null;
  return e.slice(0, 16);
}

// запасной выбор реакции по тону сообщения (если модель не вернула тег)
function fallbackEmoji(text) {
  const t = (text || '').toLowerCase();
  if (/(ха-?ха|хах|лол|ржу|смешн|😂|🤣)/.test(t)) return '😂';
  if (/(спасиб|благодар|спс|круто|класс|супер|отличн|здоров)/.test(t)) return '🔥';
  if (/(груст|плохо|жаль|увы|печал|😢|😭)/.test(t)) return '😢';
  if (/(любл|обожа|❤|♥|😍)/.test(t)) return '❤️';
  if (/\?\s*$/.test(t)) return '🤔';
  return '👍';
}

// ИИ ставит/меняет свою реакцию на сообщение (одна на «ЫЫ»)
function aiReact(room, msgId, emoji) {
  const msg = room.messages.find((m) => m.id === msgId);
  if (!msg) return;
  if (!msg.reactions) msg.reactions = {};
  for (const [e, users] of Object.entries(msg.reactions)) {
    const i = users.findIndex((u) => u.uid === AI_UID);
    if (i !== -1) users.splice(i, 1);
    if (!users.length) delete msg.reactions[e];
  }
  if (!msg.reactions[emoji]) msg.reactions[emoji] = [];
  msg.reactions[emoji].push({ uid: AI_UID, name: AI_NAME });
  io.to(room.code).emit('chat:react', { id: msgId, reactions: msg.reactions });
}

function genCode() {
  let code;
  do {
    code = Array.from({ length: 4 }, () => CODE_CHARS[crypto.randomInt(CODE_CHARS.length)]).join('');
  } while (rooms.has(code));
  return code;
}

function makeRoom() {
  const code = genCode();
  const room = {
    code,
    hostUid: null,
    members: new Map(), // socketId -> member
    messages: [],
    mediaBytes: 0,
    pinnedId: null,
    screenSharerId: null,
    screenVia: 'p2p',     // путь демки: 'p2p' (mesh) или 'livekit' (SFU)
    activeExt: null,      // активное расширение (vibeExtensions): null | 'board' | ...
    boardSnapshot: null,  // последний снапшот документа доски (для поздних участников)
    hostGraceTimer: null,
    emptyTimer: null,
    counter: 0,
    // отложенные уведомления о выходе: чтобы переподключение телефона
    // (обрыв связи на пару секунд) не сыпало «вышел / вошёл»
    pendingLeave: new Map(), // uid -> { name, timer }
  };
  rooms.set(code, room);
  return room;
}

function cleanStr(v, max) {
  if (typeof v !== 'string') return '';
  // убираем управляющие символы; режем по символам, не по код-юнитам (эмодзи)
  const chars = Array.from(v).filter((ch) => {
    const d = ch.codePointAt(0);
    return d === 10 || (d >= 32 && d !== 127);
  });
  return chars.slice(0, max).join('').trim();
}

function validAvatar(v) {
  if (typeof v !== 'string') return 'g:0';
  // формат: «база» (+ необязательный «~смайлик»). База = g:N или dataURL-фото.
  // Смайлик независим от фона (можно и на фото). В base64/g:N символа «~» нет.
  const i = v.indexOf('~');
  const base = i === -1 ? v : v.slice(0, i);
  const emoji = i === -1 ? '' : v.slice(i + 1);
  const baseOk = /^g:\d{1,2}$/.test(base) ||
    (base.startsWith('data:image/') && base.length <= 200000);
  if (!baseOk) return 'g:0';
  if (emoji && Array.from(emoji).length > 12) return base; // слишком длинный — без смайлика
  return v;
}

function validImage(v) {
  if (typeof v !== 'string' || !v.startsWith('data:image/')) return null;
  if (v.length > 4 * 1024 * 1024) return null;
  return v;
}

function validFile(v) {
  if (!v || typeof v !== 'object') return null;
  if (typeof v.data !== 'string' || !v.data.startsWith('data:')) return null;
  if (v.data.length > 7 * 1024 * 1024) return null; // ~5 МБ файла
  return {
    name: cleanStr(v.name, 64) || 'файл',
    mime: cleanStr(v.mime, 64),
    size: Math.max(0, Math.min(Number(v.size) || 0, 1e9)),
    data: v.data,
  };
}

function mediaSize(m) {
  return (m.image ? m.image.length : 0) + (m.file ? m.file.data.length : 0);
}

// бегущая сумма веса медиа в истории — без O(n) пересчёта на каждое сообщение
// удалить самое старое сообщение, удовлетворяющее условию (с учётом бюджета медиа)
function dropOldest(room, pred) {
  for (let i = 0; i < room.messages.length; i++) {
    if (pred(room.messages[i])) {
      const [dropped] = room.messages.splice(i, 1);
      room.mediaBytes -= mediaSize(dropped);
      if (room.pinnedId === dropped.id) room.pinnedId = null;
      return true;
    }
  }
  return false;
}

function pushMessage(room, msg) {
  room.messages.push(msg);
  room.mediaBytes = (room.mediaBytes || 0) + mediaSize(msg);
  let sys = 0, real = 0;
  for (const m of room.messages) { if (m.system) sys++; else real++; }
  // реальные и системные сообщения имеют РАЗДЕЛЬНЫЕ лимиты — уведомления
  // (вошёл/вышел и т.п.) больше НЕ вытесняют переписку
  while (real > MAX_MESSAGES && dropOldest(room, (m) => !m.system)) real--;
  while (sys > MAX_SYSTEM && dropOldest(room, (m) => m.system)) sys--;
  // бюджет медиа: режем самые старые сообщения с вложениями
  while (room.mediaBytes > MAX_MEDIA_CHARS && room.messages.length > 1
        && dropOldest(room, (m) => mediaSize(m) > 0)) { /* loop */ }
}

function publicMember(m) {
  return {
    id: m.id, uid: m.uid, name: m.name, avatar: m.avatar, tag: m.tag,
    micOn: m.micOn, camOn: m.camOn, deafened: m.deafened,
  };
}

function rolesPayload(room) {
  let hostId = null;
  for (const m of room.members.values()) {
    if (m.uid === room.hostUid) { hostId = m.id; break; }
  }
  return { hostId };
}

function isHost(room, m) { return m && m.uid === room.hostUid; }

function transferHost(room) {
  // админом становится участник, который зашёл раньше всех
  let next = null;
  for (const m of room.members.values()) {
    if (!next || m.joinedAt < next.joinedAt) next = m;
  }
  if (next) room.hostUid = next.uid;
}

function broadcastRoles(room) {
  io.to(room.code).emit('roles:update', rolesPayload(room));
}

/* «надпись-уведомление» в чате — теперь НАСТОЯЩЕЕ сообщение (system:true):
   хранится в истории, на него можно ставить реакции, а админ может его
   удалить. Реакции/удаление идут через обычные обработчики chat:react /
   chat:delete (system-сообщение без authorUid → удалить может только админ).
   Шлём событием chat:system с ПЛОСКИМ объектом (есть .text — совместимо с
   тестами, ждущими uведомления). */
function makeSystemMsg(room, text) {
  const msg = {
    id: crypto.randomUUID(), system: true,
    text: cleanStr(text, 300) || '', time: Date.now(), reactions: {},
  };
  pushMessage(room, msg);
  return msg;
}
function sysMsg(room, text) {
  io.to(room.code).emit('chat:system', makeSystemMsg(room, text));
}

function destroyRoom(room) {
  clearTimeout(room.hostGraceTimer);
  clearTimeout(room.emptyTimer);
  for (const p of room.pendingLeave.values()) clearTimeout(p.timer);
  room.pendingLeave.clear();
  rooms.delete(room.code);
}

function scheduleEmptyCheck(room) {
  clearTimeout(room.emptyTimer);
  room.emptyTimer = setTimeout(() => {
    if (room.members.size === 0) destroyRoom(room);
  }, EMPTY_ROOM_TTL);
}

/* простой лимитер: не больше n событий за окно win мс */
function makeLimiter(n, win) {
  let stamps = [];
  return () => {
    const now = Date.now();
    stamps = stamps.filter((t) => now - t < win);
    if (stamps.length >= n) return false;
    stamps.push(now);
    return true;
  };
}

/* ---------------- Соединения ---------------- */

io.on('connection', (socket) => {
  const chatLimit = makeLimiter(8, 10000);
  const reactLimit = makeLimiter(25, 10000);
  const typingLimit = makeLimiter(40, 10000);
  const pinLimit = makeLimiter(10, 10000);
  const joinLimit = makeLimiter(12, 10000); // защита от спама создания/входа
  const aiLimit = makeLimiter(6, 30000);    // не больше 6 запросов к ИИ за 30 c
  const boardDiffLimit = makeLimiter(1000, 5000); // диффы доски (рисование, с большим запасом)
  const boardSnapLimit = makeLimiter(12, 10000);  // снапшоты доски (на клиенте дебаунс)

  const getRoom = () => rooms.get(socket.data.code);
  const getSelf = () => {
    const room = getRoom();
    return room ? room.members.get(socket.id) : null;
  };

  function joinRoom(room, { name, avatar, uid, tag, secret }, ack) {
    if (room.members.size >= MAX_MEMBERS) {
      return ack && ack({ error: 'Комната заполнена (максимум ' + MAX_MEMBERS + ' человек)' });
    }
    const uidClean = cleanStr(uid, 40);
    if (uidClean && !identityOk(uidClean, cleanStr(secret, 64))) {
      return ack && ack({ error: 'Этот профиль уже используется на сервере. Обновите страницу.' });
    }
    const member = {
      id: socket.id,
      uid: uidClean || crypto.randomUUID(),
      name: cleanStr(name, 24) || 'Гость',
      avatar: validAvatar(avatar),
      tag: cleanStr(tag, 12),
      micOn: false, camOn: false, deafened: false,
      joinedAt: ++room.counter,
    };
    // реконнект (а не новый человек)? тогда не показываем «вошёл/вышел»
    let reconnect = false;
    const pend = room.pendingLeave.get(member.uid);
    if (pend) { clearTimeout(pend.timer); room.pendingLeave.delete(member.uid); reconnect = true; }

    // убираем «призрака»: прошлую сессию того же пользователя. При обрыве
    // связи на телефоне сокет отваливается не сразу (до pingTimeout), а
    // клиент успевает переподключиться с новым socket.id — без этой чистки
    // один человек висел бы в списке дважды.
    for (const [sid, old] of room.members) {
      if (old.uid === member.uid && sid !== socket.id) {
        reconnect = true;
        const oldSock = io.sockets.sockets.get(sid);
        if (oldSock) { oldSock.leave(room.code); oldSock.data.code = null; }
        room.members.delete(sid);
        if (room.screenSharerId === sid) {
          room.screenSharerId = null;
          room.screenVia = 'p2p';
          io.to(room.code).emit('screen:state', { sharerId: null, via: 'p2p' });
        }
        io.to(room.code).emit('member:left', { id: sid });
      }
    }
    if (!room.hostUid) room.hostUid = member.uid;
    if (member.uid === room.hostUid) {
      clearTimeout(room.hostGraceTimer);
      room.hostGraceTimer = null;
    }
    clearTimeout(room.emptyTimer);

    room.members.set(socket.id, member);
    socket.data.code = room.code;
    socket.join(room.code);

    socket.to(room.code).emit('member:joined', { member: publicMember(member) });
    broadcastRoles(room);
    // уведомление о входе — живьём только остальным; вошедший увидит его в
    // снапшоте истории ниже (без дубля), реагировать на него смогут все
    if (!reconnect) socket.to(room.code).emit('chat:system', makeSystemMsg(room, member.name + ' вошёл в комнату'));

    const snapshot = {
      ok: true,
      code: room.code,
      selfId: socket.id,
      members: Array.from(room.members.values(), publicMember),
      messages: room.messages,
      pinnedId: room.pinnedId,
      screenSharerId: room.screenSharerId,
      screenVia: room.screenVia,
      activeExt: room.activeExt,
      ...rolesPayload(room),
    };
    if (ack) ack(snapshot);
  }

  function leaveRoom() {
    const room = getRoom();
    if (!room) return;
    const member = room.members.get(socket.id);
    room.members.delete(socket.id);
    socket.leave(room.code);
    socket.data.code = null;
    if (!member) return;

    if (room.screenSharerId === socket.id) {
      room.screenSharerId = null;
      room.screenVia = 'p2p';
      io.to(room.code).emit('screen:state', { sharerId: null, via: 'p2p' });
    }
    io.to(room.code).emit('member:left', { id: socket.id });
    io.to(room.code).emit('typing', { id: socket.id, on: false });

    // отложенное уведомление «вышел» — отменяется быстрым реконнектом
    if (member.uid) {
      const prev = room.pendingLeave.get(member.uid);
      if (prev) clearTimeout(prev.timer);
      const name = member.name;
      const uid = member.uid;
      const timer = setTimeout(() => {
        room.pendingLeave.delete(uid);
        const back = Array.from(room.members.values()).some((m) => m.uid === uid);
        if (!back && room.members.size > 0) sysMsg(room, name + ' вышел из комнаты');
        if (!back) pruneIdentity(uid); // освобождаем личность, если совсем ушёл
      }, 3000);
      room.pendingLeave.set(uid, { name, timer });
    }

    if (room.members.size === 0) {
      scheduleEmptyCheck(room);
      return;
    }
    if (member.uid === room.hostUid) {
      const stillHere = Array.from(room.members.values()).some((m) => m.uid === room.hostUid);
      if (!stillHere) {
        // пауза, чтобы админ успел вернуться после перезагрузки страницы
        clearTimeout(room.hostGraceTimer);
        room.hostGraceTimer = setTimeout(() => {
          const back = Array.from(room.members.values()).some((m) => m.uid === room.hostUid);
          if (!back && room.members.size > 0) {
            transferHost(room);
            broadcastRoles(room);
          }
        }, HOST_GRACE_MS);
      }
    }
    broadcastRoles(room);
  }

  socket.on('room:create', (data, ack) => {
    if (typeof ack !== 'function') return;
    if (!joinLimit()) return ack({ error: 'Слишком часто. Подождите немного.' });
    if (socket.data.code) leaveRoom();
    const room = makeRoom();
    joinRoom(room, data || {}, ack);
  });

  socket.on('room:join', (data, ack) => {
    if (typeof ack !== 'function') return;
    if (!joinLimit()) return ack({ error: 'Слишком часто. Подождите немного.' });
    const code = cleanStr(data && data.code, 12).toUpperCase();
    const room = rooms.get(code);
    if (!room) return ack({ error: 'Комната не найдена. Проверьте код.' });
    if (socket.data.code) leaveRoom();
    joinRoom(room, data || {}, ack);
  });

  socket.on('room:leave', (data) => {
    // админ может при выходе удалить комнату целиком (чат пропадёт у всех)
    const room = getRoom(); const me = getSelf();
    if (room && me && data && data.deleteRoom && isHost(room, me)) {
      io.to(room.code).emit('room:closed');
      for (const id of Array.from(room.members.keys())) {
        const s = io.sockets.sockets.get(id);
        if (s) { s.leave(room.code); s.data.code = null; }
      }
      room.members.clear();
      destroyRoom(room);
      return;
    }
    leaveRoom();
  });
  socket.on('disconnect', () => leaveRoom());

  // эхо для измерения пинга до сервера (свой пинг участника)
  socket.on('rtt', (cb) => { if (typeof cb === 'function') cb(); });

  socket.on('profile:update', (data) => {
    const room = getRoom(); const me = getSelf();
    if (!room || !me || !data) return;
    const patch = {};
    const name = cleanStr(data.name, 24);
    if (name) { me.name = name; patch.name = name; }
    if (data.avatar !== undefined) { me.avatar = validAvatar(data.avatar); patch.avatar = me.avatar; }
    if (data.tag !== undefined) { me.tag = cleanStr(data.tag, 12); patch.tag = me.tag; }
    if (Object.keys(patch).length) io.to(room.code).emit('member:update', { id: socket.id, patch });
  });

  socket.on('media:state', (data) => {
    const room = getRoom(); const me = getSelf();
    if (!room || !me || !data) return;
    const patch = {};
    for (const k of ['micOn', 'camOn', 'deafened']) {
      if (typeof data[k] === 'boolean') { me[k] = data[k]; patch[k] = data[k]; }
    }
    if (Object.keys(patch).length) socket.to(room.code).emit('member:update', { id: socket.id, patch });
  });

  /* индикатор «печатает» */
  socket.on('typing', (data) => {
    const room = getRoom(); const me = getSelf();
    if (!room || !me || !data || !typingLimit()) return;
    socket.to(room.code).emit('typing', { id: socket.id, on: !!data.on });
  });

  /* ---------------- Чат ---------------- */

  socket.on('chat:send', (data, ack) => {
    const room = getRoom(); const me = getSelf();
    if (!room || !me || !data) return;
    if (!chatLimit()) return ack && ack({ error: 'Слишком часто. Подождите немного.' });
    const text = cleanStr(data.text, 2000);
    const image = validImage(data.image);
    const file = image ? null : validFile(data.file);
    if (!text && !image && !file) {
      return ack && ack({ error: 'Не удалось отправить: файл слишком большой или пустой' });
    }
    // «ответ»: денормализуем краткую цитату, чтобы она показывалась даже
    // если оригинал уже вытеснен из истории или удалён
    let reply = null;
    if (data.replyTo) {
      const orig = room.messages.find((m) => m.id === data.replyTo);
      if (orig) {
        const preview = orig.text || (orig.image ? '📷 Фото' : (orig.file ? '📎 ' + orig.file.name : ''));
        reply = { id: orig.id, author: orig.authorName, text: preview.slice(0, 140) };
      }
    }
    const msg = {
      id: crypto.randomUUID(),
      authorUid: me.uid,
      authorName: me.name,
      text,
      image,
      file,
      reply,
      time: Date.now(),
      edited: false,
      reactions: {}, // emoji -> [{uid, name}]
    };
    pushMessage(room, msg);
    io.to(room.code).emit('chat:new', { msg });
    socket.to(room.code).emit('typing', { id: socket.id, on: false });
    if (ack) ack({ ok: true, id: msg.id });
  });

  /* ---------------- ИИ-помощник «ЫЫ» ----------------
     Любой участник пишет «ИИ/ЫЫ/нейронка <вопрос>». Сервер: 1) публикует
     это как обычное сообщение участника (с пометкой aiQuery для подсветки);
     2) показывает «ЫЫ печатает»; 3) спрашивает GROQ выбранной моделью;
     4) публикует ответ как сообщение от «ЫЫ» (ai:true → космический стиль). */
  socket.on('ai:ask', async (data) => {
    const room = getRoom(); const me = getSelf();
    if (!room || !me || !data) return;
    if (!aiLimit()) {
      io.to(room.code).emit('chat:new', { msg: aiMessage(room, 'Слишком много запросов подряд. Подождите немного 🙃', data.model) });
      return;
    }
    const text = cleanStr(data.text, 2000);
    const image = validImage(data.image);
    const file = image ? null : validFile(data.file);
    const smart = data.model === 'smart';
    if (!text && !image && !file) return;

    // 1) сообщение участника (как обычное), помечаем как запрос к ИИ.
    //    Если это ОТВЕТ на сообщение ИИ — запоминаем (для треда и эмодзи-реакции).
    let reply = null, repliedToAi = false;
    if (data.replyTo) {
      const orig = room.messages.find((m) => m.id === data.replyTo);
      if (orig) {
        const preview = orig.text || (orig.image ? '📷 Фото' : (orig.file ? '📎 ' + orig.file.name : ''));
        reply = { id: orig.id, author: orig.authorName, text: preview.slice(0, 140) };
        repliedToAi = !!orig.ai;
      }
    }

    // контекст всего чата собираем ДО добавления текущего вопроса
    const context = buildAiContext(room);

    const userMsg = {
      id: crypto.randomUUID(), authorUid: me.uid, authorName: me.name,
      text, image, file, reply, time: Date.now(), edited: false, reactions: {}, aiQuery: true,
    };
    pushMessage(room, userMsg);
    io.to(room.code).emit('chat:new', { msg: userMsg });
    socket.to(room.code).emit('typing', { id: socket.id, on: false });

    // 2) «ЫЫ печатает» (космический индикатор у всех)
    io.to(room.code).emit('ai:typing', { on: true });
    try {
      // ответ на сообщение ИИ идёт БЕЗ триггера; обычный запрос — снимаем триггер
      const query = repliedToAi ? text : stripAiTrigger(text);
      const model = smart ? AI_MODEL_SMART : AI_MODEL_FAST;
      let fileText = null;
      if (file && /^text\//.test(file.mime || '')) fileText = dataUrlToText(file.data).slice(0, 8000);
      const reactHint = repliedToAi
        ? 'Пользователь ответил на твоё прошлое сообщение. В САМОМ конце ответа добавь ОТДЕЛЬНОЙ строкой тег [[react:ЭМОДЗИ]] — ровно одну эмодзи-реакцию на сообщение пользователя, подходящую по тону (радость, согласие, смех, грусть, удивление и т.п.). Пользователю этот тег виден не будет.'
        : null;
      let answer = await askGroq(model, query, image, fileText, context, reactHint);
      // вынимаем и убираем тег реакции из текста ответа
      let emoji = null;
      const rm = answer.match(/\[\[\s*react\s*:\s*([^\]]+?)\s*\]\]/i);
      if (rm) { emoji = rm[1]; answer = answer.replace(rm[0], '').trim(); }
      io.to(room.code).emit('chat:new', { msg: aiMessage(room, answer || '…', data.model) });
      // эмодзи-реакция ИИ на сообщение пользователя — только если это ответ на ИИ
      if (repliedToAi) {
        const e = validReactEmoji(emoji) || fallbackEmoji(text);
        if (e) aiReact(room, userMsg.id, e);
      }
    } catch (e) {
      const msgText = (e && e.message === 'no-key')
        ? 'ИИ пока не подключён: на сервере не задан ключ GROQ_API_KEY.'
        : 'Не получилось получить ответ от ИИ. Попробуйте ещё раз чуть позже.';
      io.to(room.code).emit('chat:new', { msg: aiMessage(room, msgText, data.model) });
    } finally {
      io.to(room.code).emit('ai:typing', { on: false });
    }
  });

  socket.on('chat:edit', (data) => {
    const room = getRoom(); const me = getSelf();
    if (!room || !me || !data) return;
    const msg = room.messages.find((m) => m.id === data.id);
    if (!msg || msg.authorUid !== me.uid) return;
    const text = cleanStr(data.text, 2000);
    if (!text && !msg.image && !msg.file) return;
    msg.text = text;
    msg.edited = true;
    io.to(room.code).emit('chat:edit', { id: msg.id, text: msg.text, edited: true });
  });

  socket.on('chat:delete', (data) => {
    const room = getRoom(); const me = getSelf();
    if (!room || !me || !data) return;
    const idx = room.messages.findIndex((m) => m.id === data.id);
    if (idx === -1) return;
    const msg = room.messages[idx];
    if (msg.authorUid !== me.uid && !isHost(room, me)) return;
    room.messages.splice(idx, 1);
    io.to(room.code).emit('chat:delete', { id: data.id });
    if (room.pinnedId === data.id) {
      room.pinnedId = null;
      io.to(room.code).emit('chat:pin', { id: null });
    }
  });

  /* очистка всего чата — только админ (сообщения, файлы, закреп) */
  socket.on('chat:clear', () => {
    const room = getRoom(); const me = getSelf();
    if (!room || !me || !isHost(room, me)) return;
    room.messages = [];
    room.mediaBytes = 0;
    room.pinnedId = null;
    io.to(room.code).emit('chat:cleared');
  });

  /* закрепление сообщения — как в Telegram, может любой участник */
  socket.on('chat:pin', (data) => {
    const room = getRoom(); const me = getSelf();
    if (!room || !me || !data || !pinLimit()) return;
    if (data.id === null) {
      room.pinnedId = null;
    } else {
      const msg = room.messages.find((m) => m.id === data.id);
      if (!msg) return;
      room.pinnedId = msg.id;
    }
    io.to(room.code).emit('chat:pin', { id: room.pinnedId });
  });

  socket.on('chat:react', (data) => {
    const room = getRoom(); const me = getSelf();
    if (!room || !me || !data || !reactLimit()) return;
    const msg = room.messages.find((m) => m.id === data.id);
    if (!msg) return;
    const emoji = typeof data.emoji === 'string' ? data.emoji.slice(0, 16) : null;

    let had = null;
    for (const [e, users] of Object.entries(msg.reactions)) {
      const i = users.findIndex((u) => u.uid === me.uid);
      if (i !== -1) { had = e; users.splice(i, 1); }
      if (users.length === 0) delete msg.reactions[e];
    }
    // повторный клик той же реакцией снимает её; одна реакция на человека
    if (emoji && emoji !== had) {
      if (!msg.reactions[emoji]) msg.reactions[emoji] = [];
      msg.reactions[emoji].push({ uid: me.uid, name: me.name });
    }
    io.to(room.code).emit('chat:react', { id: msg.id, reactions: msg.reactions });
  });

  /* ---------------- Управление (только админ) ---------------- */

  socket.on('admin:kick', (data) => {
    const room = getRoom(); const me = getSelf();
    if (!room || !me || !data || !isHost(room, me)) return;
    const target = room.members.get(data.id);
    if (!target || target.id === socket.id) return;
    const targetSocket = io.sockets.sockets.get(target.id);
    if (targetSocket) {
      targetSocket.emit('kicked');
      targetSocket.leave(room.code);
      targetSocket.data.code = null;
    }
    room.members.delete(target.id);
    if (room.screenSharerId === target.id) {
      room.screenSharerId = null;
      room.screenVia = 'p2p';
      io.to(room.code).emit('screen:state', { sharerId: null, via: 'p2p' });
    }
    io.to(room.code).emit('member:left', { id: target.id });
    broadcastRoles(room);
    sysMsg(room, target.name + ' исключён(а) из комнаты администратором');
    pruneIdentity(target.uid);
  });

  /* ---------------- Передача прав админа (только админ) ---------------- */

  socket.on('admin:transfer', (data) => {
    const room = getRoom(); const me = getSelf();
    if (!room || !me || !data || !isHost(room, me)) return;
    const target = room.members.get(data.id);
    if (!target || target.id === socket.id || target.uid === room.hostUid) return;
    room.hostUid = target.uid;
    clearTimeout(room.hostGraceTimer);
    room.hostGraceTimer = null;
    // бывший админ больше не может транслировать — если он в эфире, гасим
    if (room.screenSharerId === socket.id) {
      room.screenSharerId = null;
      room.screenVia = 'p2p';
      io.to(room.code).emit('screen:state', { sharerId: null, via: 'p2p' });
    }
    broadcastRoles(room);
    sysMsg(room, target.name + ' теперь администратор комнаты');
  });

  socket.on('room:setcode', (data, ack) => {
    const room = getRoom(); const me = getSelf();
    if (!room || !me) return;
    if (!isHost(room, me)) return ack && ack({ error: 'Код может менять только админ' });
    let newCode;
    const wanted = cleanStr(data && data.code, 12).toUpperCase();
    if (wanted) {
      if (!CODE_RE.test(wanted)) {
        return ack && ack({ error: 'Код — ровно 4 цифры' });
      }
      if (rooms.has(wanted) && rooms.get(wanted) !== room) {
        return ack && ack({ error: 'Такой код уже занят' });
      }
      newCode = wanted;
    } else {
      newCode = genCode();
    }
    const oldCode = room.code;
    if (newCode === oldCode) return ack && ack({ ok: true, code: newCode });
    rooms.delete(oldCode);
    room.code = newCode;
    rooms.set(newCode, room);
    // переносим всех в новую socket.io-комнату
    for (const id of room.members.keys()) {
      const s = io.sockets.sockets.get(id);
      if (s) { s.leave(oldCode); s.join(newCode); s.data.code = newCode; }
    }
    io.to(newCode).emit('room:code', { code: newCode });
    sysMsg(room, 'Код комнаты изменён: ' + newCode);
    if (typeof ack === 'function') ack({ ok: true, code: newCode });
  });

  /* ---------------- Трансляция экрана (только админ) ---------------- */

  socket.on('screen:start', (data, ack) => {
    const room = getRoom(); const me = getSelf();
    if (!room || !me) return;
    if (!isHost(room, me)) return ack && ack({ error: 'Транслировать может только админ' });
    // демка и расширение взаимоисключаемы: запуск показа гасит активное расширение
    if (room.activeExt) {
      room.activeExt = null;
      io.to(room.code).emit('ext:state', { ext: null });
    }
    const wasSharing = room.screenSharerId === socket.id;
    room.screenSharerId = socket.id;
    // путь демки: LiveKit (SFU) или P2P — чтобы зрители выбрали тот же путь
    room.screenVia = (data && data.via === 'livekit') ? 'livekit' : 'p2p';
    io.to(room.code).emit('screen:state', { sharerId: socket.id, via: room.screenVia });
    if (!wasSharing) sysMsg(room, me.name + ' запустил трансляцию');
    if (typeof ack === 'function') ack({ ok: true });
  });

  socket.on('screen:stop', () => {
    const room = getRoom(); const me = getSelf();
    if (!room || room.screenSharerId !== socket.id) return;
    room.screenSharerId = null;
    room.screenVia = 'p2p';
    io.to(room.code).emit('screen:state', { sharerId: null, via: 'p2p' });
    if (me) sysMsg(room, me.name + ' остановил трансляцию');
  });

  /* ---------------- Расширения (vibeExtensions) — только админ ----------------
     Глобальные расширения работают в зоне сцены (где была демонстрация).
     Демонстрация и расширение взаимоисключаемы: одновременно активно ОДНО.
     Состояние комнатное (как screenSharerId) → новые участники и переподключения
     получают актуальное расширение из снапшота, а смена рассылается всем. */
  socket.on('ext:start', (data, ack) => {
    const room = getRoom(); const me = getSelf();
    if (!room || !me) return;
    if (!isHost(room, me)) return ack && ack({ error: 'Расширение может запустить только админ' });
    const ext = cleanStr(data && data.ext, 24);
    if (!EXT_TITLES[ext]) return ack && ack({ error: 'Неизвестное расширение' });
    // расширение замораживает демку: если шла трансляция — останавливаем
    if (room.screenSharerId) {
      room.screenSharerId = null;
      room.screenVia = 'p2p';
      io.to(room.code).emit('screen:state', { sharerId: null, via: 'p2p' });
    }
    const changed = room.activeExt !== ext;
    room.activeExt = ext;
    io.to(room.code).emit('ext:state', { ext });
    if (changed) sysMsg(room, me.name + ' запустил расширение «' + EXT_TITLES[ext] + '»');
    if (typeof ack === 'function') ack({ ok: true });
  });

  socket.on('ext:stop', () => {
    const room = getRoom(); const me = getSelf();
    if (!room || !me || !isHost(room, me) || !room.activeExt) return;
    const title = EXT_TITLES[room.activeExt] || 'расширение';
    room.activeExt = null;
    io.to(room.code).emit('ext:state', { ext: null });
    sysMsg(room, me.name + ' остановил расширение «' + title + '»');
  });

  /* ---------------- Доска (расширение «board»): синхронизация ----------------
     Совместная работа в реальном времени поверх Socket.IO. Диффы tldraw
     (RecordsDiff) ретранслируем остальным; последний снапшот документа храним
     в комнате, чтобы поздние участники догнали состояние. Снапшот переживает
     стоп/повторный запуск доски (теряется только при уничтожении комнаты). */
  socket.on('board:diff', (diff) => {
    const room = getRoom(); const me = getSelf();
    if (!room || !me || room.activeExt !== 'board' || !diff || !boardDiffLimit()) return;
    let size = 0;
    try { size = JSON.stringify(diff).length; } catch { return; }
    if (size > MAX_BOARD_DIFF) return; // аномально большой пакет — игнор
    socket.to(room.code).emit('board:diff', diff);
  });

  socket.on('board:snapshot', (data) => {
    const room = getRoom(); const me = getSelf();
    if (!room || !me || room.activeExt !== 'board' || !data || !data.snap || !boardSnapLimit()) return;
    let size = 0;
    try { size = JSON.stringify(data.snap).length; } catch { return; }
    if (size > MAX_BOARD_SNAP) return; // слишком большой — не храним (поздние догонят диффами)
    room.boardSnapshot = data.snap;
  });

  socket.on('board:request', () => {
    const room = getRoom(); const me = getSelf();
    if (!room || !me) return;
    socket.emit('board:init', { snap: room.boardSnapshot || null });
  });

  /* ---------------- Полный перезапуск комнаты (только админ) ----------------
     Экстренный сброс при непонятном сбое/рассинхроне: чистим чат, останавливаем
     демку и расширения, сбрасываем флаги медиа у всех — но участники ОСТАЮТСЯ
     в комнате (клиенты сами переустановят WebRTC-соединения). Имена и аватарки
     НЕ трогаем (это личность участников). */
  socket.on('room:restart', () => {
    const room = getRoom(); const me = getSelf();
    if (!room || !me || !isHost(room, me)) return;
    room.messages = [];
    room.mediaBytes = 0;
    room.pinnedId = null;
    room.screenSharerId = null;
    room.screenVia = 'p2p';
    room.activeExt = null;
    room.boardSnapshot = null;
    for (const m of room.members.values()) { m.micOn = false; m.camOn = false; m.deafened = false; }
    io.to(room.code).emit('room:restarted', { by: me.name });
  });

  /* ---------------- WebRTC сигналинг ---------------- */

  socket.on('rtc:signal', (data) => {
    const room = getRoom();
    if (!room || !data || typeof data.to !== 'string') return;
    if (!room.members.has(data.to)) return;
    io.to(data.to).emit('rtc:signal', { from: socket.id, data: data.data });
  });
});

server.listen(PORT, () => {
  console.log('Vibe запущен на порту ' + PORT);
});
