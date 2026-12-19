// Автономный сервер «Мёртвого просмотра»: без Netlify, без базы данных, без зависимостей.
// Запуск:  node server.js   (нужен Node.js 18+)   →  http://localhost:3000
// Комнаты хранятся в памяти и сохраняются в data.json, так что переживают перезапуск.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, "public");
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, "data.json");
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || "0.0.0.0";

const MEMBER_TTL_MS = 15000;
const ROOM_TTL_MS = 7 * 24 * 3600 * 1000;
const MAX_MESSAGES = 500;
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const SOURCE_TYPES = new Set(["youtube", "rutube", "video", "file"]);

// ---------- защита ----------
const MAX_ROOMS = 2000;          // не больше комнат на сервере (защита от спама)
const MAX_QUEUE = 50;            // не больше видео в плейлисте комнаты
const MAX_MEMBERS = 50;          // не больше людей в одной комнате
const TRUST_PROXY = process.env.TRUST_PROXY !== "0"; // за прокси Render берём IP из X-Forwarded-For

// Заголовки безопасности. Разрешены только нужные внешние источники: YouTube, Rutube, hls.js (jsDelivr), Google Fonts.
const SEC_HEADERS = {
  "content-security-policy": [
    "default-src 'self'",
    "script-src 'self' https://cdn.jsdelivr.net https://www.youtube.com https://s.ytimg.com",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src https://fonts.gstatic.com",
    "img-src 'self' data: blob: https:",
    "media-src 'self' blob: https: http:",
    "connect-src 'self' https: http:",
    "frame-src https://www.youtube.com https://www.youtube-nocookie.com https://rutube.ru",
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; "),
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "strict-origin-when-cross-origin",
  "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=()",
  "cross-origin-opener-policy": "same-origin",
};

function clientIp(req) {
  if (TRUST_PROXY) {
    const xf = req.headers["x-forwarded-for"];
    if (xf) return String(xf).split(",")[0].trim().slice(0, 64);
  }
  return req.socket.remoteAddress || "unknown";
}

// Простой ограничитель частоты запросов (окно по времени)
const buckets = new Map();
function hit(key, windowMs) {
  const now = Date.now();
  let b = buckets.get(key);
  if (!b || b.reset <= now) {
    if (buckets.size > 50000) buckets.clear();
    b = { count: 0, reset: now + windowMs };
    buckets.set(key, b);
  }
  return ++b.count;
}
function peek(key) {
  const b = buckets.get(key);
  return b && b.reset > Date.now() ? b.count : 0;
}
function limit(key, max, windowMs, message = "Слишком часто. Подождите немного.") {
  if (hit(key, windowMs) > max) throw new HttpError(429, message);
}
setInterval(() => {
  const now = Date.now();
  for (const [k, b] of buckets) if (b.reset <= now) buckets.delete(k);
}, 60000).unref();

// ---------- хранилище ----------
/** @type {Map<string, any>} */
const rooms = new Map();
let dirty = false;

try {
  const saved = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
  for (const r of saved) rooms.set(r.id, { ...r, members: new Map(r.members || []) });
  console.log(`Загружено комнат: ${rooms.size}`);
} catch {}

function save() {
  if (!dirty) return;
  dirty = false;
  const out = [...rooms.values()].map((r) => ({ ...r, members: [...r.members] }));
  fs.writeFile(DATA_FILE + ".tmp", JSON.stringify(out), (err) => {
    if (err) return console.error("Не удалось сохранить данные:", err.message);
    fs.rename(DATA_FILE + ".tmp", DATA_FILE, () => {});
  });
}
setInterval(save, 5000).unref();

// Автоочистка: комнаты и участники без активности дольше недели удаляются сами
function cleanup() {
  const cutoff = Date.now() - ROOM_TTL_MS;
  let removedRooms = 0, removedMembers = 0;
  for (const [id, r] of rooms) {
    if ((r.lastActiveAt || r.createdAt || 0) < cutoff) {
      rooms.delete(id);
      removedRooms++;
      continue;
    }
    for (const [cid, m] of r.members) {
      if (m.lastSeen < cutoff) {
        r.members.delete(cid);
        removedMembers++;
      }
    }
  }
  if (removedRooms || removedMembers) {
    dirty = true;
    console.log(`Автоочистка: удалено комнат ${removedRooms}, участников ${removedMembers}`);
  }
}
cleanup();
setInterval(cleanup, 3600 * 1000).unref();
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    dirty = true;
    save();
    setTimeout(() => process.exit(0), 200);
  });
}

// ---------- утилиты ----------
class HttpError extends Error {
  constructor(status, message, extra) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

const cleanName = (v) =>
  String(v ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 32) || "Гость";

function cleanClientId(v) {
  const s = String(v ?? "");
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(s)) throw new HttpError(400, "Некорректный идентификатор клиента.");
  return s;
}

function genCode() {
  return Array.from(crypto.randomBytes(6), (b) => ALPHABET[b % ALPHABET.length]).join("");
}

const roomDto = (r) => ({
  id: r.id,
  source: r.source,
  playing: r.playing,
  position: r.position,
  rate: r.rate,
  by: r.by,
  updatedAt: r.updatedAt,
  version: r.version,
  title: r.title || "",
  mode: r.mode || "all",
  ownerId: r.ownerId || null,
  leaderId: r.leaderId || null,
  isPublic: !!r.isPublic,
  locked: !!r.passHash,
  queue: (r.queue || []).map(({ id, type, url, title }) => ({ id, type, url, title })),
  qv: r.qv || 0,
});

// Может ли клиент управлять плеером (пауза, перемотка, смена видео)
function canControl(room, clientId) {
  return (room.mode || "all") !== "leader" || room.leaderId === clientId;
}
function assertControl(room, clientId) {
  if (!canControl(room, clientId)) {
    const leader = room.members.get(room.leaderId)?.name;
    throw new HttpError(403, leader ? `Сейчас управляет лидер: ${leader}.` : "Сейчас управляет лидер комнаты.");
  }
}

// ---------- пароль комнаты ----------
const hashPassword = (pw, salt) => crypto.scryptSync(pw, salt, 32).toString("hex");

function validatePassword(pw) {
  if (pw.length < 4 || pw.length > 64) throw new HttpError(400, "Пароль: от 4 до 64 символов.");
}

function setPassword(room, pw) {
  room.passSalt = crypto.randomBytes(16).toString("hex");
  room.passHash = hashPassword(pw, room.passSalt);
  room.allowed = []; // все, кто входил по старому паролю, должны ввести новый
}

function checkPassword(room, pw) {
  const a = Buffer.from(hashPassword(pw, room.passSalt), "hex");
  const b = Buffer.from(room.passHash, "hex");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function hasAccess(room, clientId) {
  if (!room.passHash) return true;
  return room.ownerId === clientId || (room.allowed || []).includes(clientId);
}

function joinRoom(room, body, ip) {
  const clientId = cleanClientId(body.clientId);
  if (!room.passHash) return { room: roomDto(room) };
  const byIp = `joinfail:${ip}:${room.id}`, byRoom = `joinfail:${room.id}`;
  if (peek(byIp) >= 8 || peek(byRoom) >= 30) throw new HttpError(429, "Слишком много попыток. Подождите 5 минут.");
  const pw = String(body.password ?? "").slice(0, 64);
  if (!checkPassword(room, pw)) {
    hit(byIp, 300000);
    hit(byRoom, 300000);
    throw new HttpError(403, "Неверный пароль.");
  }
  room.allowed = room.allowed || [];
  if (!room.allowed.includes(clientId)) {
    room.allowed.push(clientId);
    if (room.allowed.length > 200) room.allowed.shift();
  }
  dirty = true;
  return { room: roomDto(room) };
}

function getRoom(rawId) {
  const id = String(rawId || "").toUpperCase();
  const room = rooms.get(id);
  if (!room) throw new HttpError(404, "Комната не найдена.");
  return room;
}

function getRoomOrMiss(rawId, ip) {
  try {
    return getRoom(rawId);
  } catch (e) {
    if (e instanceof HttpError && e.status === 404) hit(`miss:${ip}`, 60000);
    throw e;
  }
}

function addMessage(room, { clientId = null, name, kind, body }) {
  const msg = { id: ++room.lastMsgId, clientId, name, kind, body, createdAt: Date.now() };
  room.messages.push(msg);
  if (room.messages.length > MAX_MESSAGES) room.messages.splice(0, room.messages.length - MAX_MESSAGES);
  dirty = true;
  return msg;
}

function touchMember(room, clientId, name, now) {
  room.members.set(clientId, { name, lastSeen: now });
  room.lastActiveAt = now;
}

// ---------- API ----------
function createRoom(body = {}) {
  let ownerId = null;
  try { ownerId = cleanClientId(body.clientId); } catch {}
  const now = Date.now();
  let id;
  do id = genCode();
  while (rooms.has(id));
  const room = {
    id, source: null, playing: false, position: 0, rate: 1, by: null,
    updatedAt: now, version: 0, createdAt: now, lastActiveAt: now,
    lastMsgId: 0, messages: [], members: new Map(),
    title: "", mode: "all", ownerId, leaderId: ownerId, isPublic: !!body.isPublic,
  };
  rooms.set(id, room);
  dirty = true;
  return { room: roomDto(room) };
}

function sync(room, body) {
  const clientId = cleanClientId(body.clientId);
  const name = cleanName(body.name);
  const after = Math.max(0, parseInt(body.after, 10) || 0);
  const now = Date.now();

  const prev = room.members.get(clientId);
  const isNew = !prev || prev.lastSeen < now - MEMBER_TTL_MS;
  if (isNew) {
    const active = [...room.members.values()].filter((m) => m.lastSeen > now - MEMBER_TTL_MS).length;
    if (active >= MAX_MEMBERS) throw new HttpError(403, "В комнате слишком много людей.");
  }
  touchMember(room, clientId, name, now);
  if (isNew) addMessage(room, { name: "Мёртвый просмотр", kind: "system", body: `${name} зашёл в зал` });

  const members = [...room.members]
    .filter(([, m]) => m.lastSeen > now - MEMBER_TTL_MS)
    .sort((a, b) => a[1].lastSeen - b[1].lastSeen || a[1].name.localeCompare(b[1].name))
    .map(([cid, m]) => ({ clientId: cid, name: m.name }));

  const messages = after === 0
    ? room.messages.slice(-50)
    : room.messages.filter((m) => m.id > after).slice(0, 100);

  return { now: Date.now(), room: roomDto(room), members, messages };
}

function setState(room, body) {
  const clientId = cleanClientId(body.clientId);
  const name = cleanName(body.name);
  const position = Number(body.position);
  if (!Number.isFinite(position)) throw new HttpError(400, "Некорректная позиция.");
  const rate = Number(body.rate);
  const now = Date.now();
  assertControl(room, clientId);
  Object.assign(room, {
    playing: !!body.playing,
    position: Math.max(0, position),
    rate: Number.isFinite(rate) && rate >= 0.25 && rate <= 4 ? rate : 1,
    by: name,
    updatedAt: now,
    version: room.version + 1,
  });
  touchMember(room, clientId, name, now);
  dirty = true;
  return { room: roomDto(room) };
}

function cleanSource(body) {
  const type = String(body.type || "");
  if (!SOURCE_TYPES.has(type)) throw new HttpError(400, "Неизвестный тип видео.");
  let url = "";
  if (type !== "file") {
    url = String(body.url || "").trim().slice(0, 2000);
    let u;
    try { u = new URL(url); } catch { throw new HttpError(400, "Некорректная ссылка."); }
    if (u.protocol !== "https:" && u.protocol !== "http:") throw new HttpError(400, "Ссылка должна начинаться с https://");
  }
  const title = String(body.title || "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 200) || "Видео";
  return { type, url, title };
}

// Плейлист комнаты: add / remove / clear / play (включить выбранное) / next (следующее)
function queueAction(room, body) {
  const clientId = cleanClientId(body.clientId);
  const name = cleanName(body.name);
  const now = Date.now();
  assertControl(room, clientId);
  room.queue = room.queue || [];
  const op = String(body.op || "");
  if (op === "add") {
    if (room.queue.length >= MAX_QUEUE) throw new HttpError(400, `Плейлист заполнен (максимум ${MAX_QUEUE}).`);
    const item = cleanSource(body);
    if (item.type === "file") throw new HttpError(400, "Свои файлы в плейлист не добавляются — только ссылки.");
    room.queue.push({ id: crypto.randomBytes(5).toString("hex"), ...item });
    addMessage(room, { name: "Мёртвый просмотр", kind: "system", body: `${name} добавил в плейлист: ${item.title}` });
  } else if (op === "remove") {
    room.queue = room.queue.filter((i) => i.id !== String(body.itemId));
  } else if (op === "clear") {
    room.queue = [];
  } else if (op === "play" || op === "next") {
    // «next» присылают все клиенты сразу, когда серия закончилась: срабатывает только первый (по номеру версии)
    if (op === "next" && Number(body.version) !== room.version) return { room: roomDto(room) };
    const idx = op === "next" ? 0 : room.queue.findIndex((i) => i.id === String(body.itemId));
    if (idx < 0 || !room.queue[idx]) {
      if (op === "next") return { room: roomDto(room) };
      throw new HttpError(404, "Этого видео уже нет в плейлисте.");
    }
    const [item] = room.queue.splice(idx, 1);
    Object.assign(room, {
      source: { type: item.type, url: item.url, title: item.title },
      playing: true, position: 0, rate: 1,
      by: name, updatedAt: now, version: room.version + 1,
    });
    addMessage(room, { name: "Мёртвый просмотр", kind: "system", body: `${name} включил: ${item.title}` });
  } else throw new HttpError(400, "Неизвестное действие с плейлистом.");
  room.qv = (room.qv || 0) + 1;
  touchMember(room, clientId, name, now);
  dirty = true;
  return { room: roomDto(room) };
}

function setSource(room, body) {
  const clientId = cleanClientId(body.clientId);
  const name = cleanName(body.name);
  const { type, url, title } = cleanSource(body);
  const now = Date.now();
  assertControl(room, clientId);
  Object.assign(room, {
    source: { type, url, title },
    playing: false, position: 0, rate: 1,
    by: name, updatedAt: now, version: room.version + 1,
  });
  touchMember(room, clientId, name, now);
  addMessage(room, { name: "Мёртвый просмотр", kind: "system", body: `${name} включил: ${title}` });
  dirty = true;
  return { room: roomDto(room) };
}

function setSettings(room, body) {
  const clientId = cleanClientId(body.clientId);
  const name = cleanName(body.name);
  const now = Date.now();
  // Комнаты, созданные до появления настроек, не имеют владельца — им становится первый, кто откроет настройки
  if (!room.ownerId) { room.ownerId = clientId; if (!room.leaderId) room.leaderId = clientId; }
  const isOwner = room.ownerId === clientId;
  const isLeader = room.leaderId === clientId;
  if (!isOwner && !isLeader) throw new HttpError(403, "Менять настройки может владелец комнаты или лидер.");
  const newPassword = isOwner && body.password !== undefined ? String(body.password) : null;
  if (newPassword) validatePassword(newPassword);

  const notes = [];
  if (body.leaderId !== undefined && body.leaderId !== room.leaderId) {
    const id = cleanClientId(body.leaderId);
    const m = room.members.get(id);
    if (!m || m.lastSeen < now - MEMBER_TTL_MS) throw new HttpError(400, "Этого человека сейчас нет в комнате.");
    room.leaderId = id;
    notes.push(`${m.name} теперь лидер`);
  }
  if (isOwner) {
    if (body.mode !== undefined) {
      const mode = body.mode === "leader" ? "leader" : "all";
      if (mode !== room.mode) {
        room.mode = mode;
        notes.push(mode === "leader" ? "управляет только лидер" : "управлять может любой");
      }
    }
    if (body.isPublic !== undefined && !!body.isPublic !== !!room.isPublic) {
      room.isPublic = !!body.isPublic;
      notes.push(room.isPublic ? "комната стала публичной" : "комната стала приватной");
    }
    if (newPassword !== null) {
      if (newPassword === "") {
        if (room.passHash) {
          room.passHash = null;
          room.passSalt = null;
          room.allowed = [];
          notes.push("пароль убран");
        }
      } else {
        const had = !!room.passHash;
        setPassword(room, newPassword);
        notes.push(had ? "пароль изменён" : "комната закрыта паролем");
      }
    }
    if (body.title !== undefined) {
      const title = String(body.title).replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 60);
      if (title !== (room.title || "")) {
        room.title = title;
        notes.push(title ? `название: «${title}»` : "название убрано");
      }
    }
  }
  touchMember(room, clientId, name, now);
  if (notes.length) addMessage(room, { name: "Мёртвый просмотр", kind: "system", body: `${name} изменил настройки: ${notes.join(", ")}` });
  dirty = true;
  return { room: roomDto(room) };
}

// Список публичных комнат для входа без ссылки
function publicRooms() {
  const now = Date.now();
  const list = [];
  for (const r of rooms.values()) {
    if (!r.isPublic || r.lastActiveAt < now - 30 * 60 * 1000) continue;
    const count = [...r.members.values()].filter((m) => m.lastSeen > now - MEMBER_TTL_MS).length;
    list.push({
      id: r.id,
      title: r.title || "",
      count,
      mode: r.mode || "all",
      locked: !!r.passHash,
      watching: r.passHash ? "" : r.source ? r.source.title : "",
      lastActiveAt: r.lastActiveAt,
    });
  }
  list.sort((a, b) => b.count - a.count || b.lastActiveAt - a.lastActiveAt);
  return { rooms: list.slice(0, 50) };
}

function postMessage(room, body) {
  const clientId = cleanClientId(body.clientId);
  const name = cleanName(body.name);
  const text = String(body.text ?? "").trim().slice(0, 500);
  if (!text) throw new HttpError(400, "Пустое сообщение.");
  limit(`chat:${clientId}`, 15, 10000, "Слишком много сообщений. Подождите немного.");
  touchMember(room, clientId, name, Date.now());
  return { message: addMessage(room, { clientId, name, kind: "chat", body: text }) };
}

function leave(room, body) {
  let clientId;
  try { clientId = cleanClientId(body.clientId); } catch { return { ok: true }; }
  const m = room.members.get(clientId);
  if (m) {
    room.members.delete(clientId);
    addMessage(room, { name: "Мёртвый просмотр", kind: "system", body: `${m.name} вышел из зала` });
  }
  return { ok: true };
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > 64 * 1024) throw new HttpError(413, "Слишком большой запрос.");
    chunks.push(c);
  }
  try {
    const text = Buffer.concat(chunks).toString("utf8");
    return text ? JSON.parse(text) : {};
  } catch {
    throw new HttpError(400, "Некорректный запрос.");
  }
}

async function handleApi(req, res, pathname) {
  const parts = pathname.replace(/^\/api\/rooms\/?/, "").split("/").filter(Boolean);
  const [rawId, action] = parts;
  const ip = clientIp(req);
  limit(`api:${ip}`, 300, 10000);                       // общий лимит запросов с одного IP
  if (peek(`miss:${ip}`) > 30) throw new HttpError(429, "Слишком много неверных кодов комнаты. Подождите минуту.");
  let data;
  if (!rawId) {
    if (req.method !== "POST") throw new HttpError(405, "Метод не поддерживается.");
    limit(`new:${ip}`, 10, 60000, "Слишком много новых комнат. Подождите минуту.");
    if (rooms.size >= MAX_ROOMS) throw new HttpError(503, "Сервер переполнен, попробуйте позже.");
    data = createRoom(await readBody(req));
  } else if (rawId === "public" && !action) {
    if (req.method !== "GET") throw new HttpError(405, "Метод не поддерживается.");
    data = publicRooms();
  } else if (!action) {
    if (req.method !== "GET") throw new HttpError(405, "Метод не поддерживается.");
    const r = getRoomOrMiss(rawId, ip);
    data = { room: r.passHash ? { id: r.id, locked: true, title: r.title || "" } : roomDto(r) };
  } else {
    if (req.method !== "POST") throw new HttpError(405, "Метод не поддерживается.");
    const room = getRoomOrMiss(rawId, ip);
    const body = await readBody(req);
    if (action !== "join" && action !== "leave" && !hasAccess(room, String(body.clientId ?? ""))) {
      throw new HttpError(401, "Комната закрыта паролем.", { code: "locked" });
    }
    switch (action) {
      case "join": data = joinRoom(room, body, ip); break;
      case "sync": data = sync(room, body); break;
      case "state": data = setState(room, body); break;
      case "source": data = setSource(room, body); break;
      case "queue": data = queueAction(room, body); break;
      case "settings": data = setSettings(room, body); break;
      case "messages": data = postMessage(room, body); break;
      case "leave": data = leave(room, body); break;
      default: throw new HttpError(404, "Не найдено.");
    }
  }
  sendJson(res, 200, data);
}

function sendJson(res, status, data) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(data));
}

// ---------- статические файлы ----------
const MIME = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png",
  ".ico": "image/x-icon", ".json": "application/json", ".txt": "text/plain; charset=utf-8",
};

function serveFile(res, file) {
  fs.readFile(file, (err, buf) => {
    if (err) {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      return res.end("Не найдено");
    }
    res.writeHead(200, {
      "content-type": MIME[path.extname(file).toLowerCase()] || "application/octet-stream",
      "cache-control": "no-cache",
    });
    res.end(buf);
  });
}

function serveStatic(res, pathname) {
  let rel;
  try { rel = decodeURIComponent(pathname); } catch { rel = "/"; }
  if (rel === "/" || rel.startsWith("/r/")) rel = "/index.html";
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403);
    return res.end();
  }
  serveFile(res, file);
}

// ---------- сервер ----------
const server = http.createServer(async (req, res) => {
  try {
    for (const [k, v] of Object.entries(SEC_HEADERS)) res.setHeader(k, v);
    if (req.headers["x-forwarded-proto"] === "https") res.setHeader("strict-transport-security", "max-age=31536000");
    const { pathname } = new URL(req.url, "http://localhost");
    if (pathname === "/healthz") {
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
      return res.end("ok");
    }
    if (pathname === "/api/rooms" || pathname.startsWith("/api/rooms/")) return await handleApi(req, res, pathname);
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405);
      return res.end();
    }
    serveStatic(res, pathname);
  } catch (e) {
    if (e instanceof HttpError) return sendJson(res, e.status, { error: e.message, ...(e.extra || {}) });
    console.error("Ошибка:", e);
    sendJson(res, 500, { error: "Внутренняя ошибка сервера." });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`«Мёртвый просмотр» запущен: http://localhost:${PORT}`);
});
