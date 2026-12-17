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
  constructor(status, message) {
    super(message);
    this.status = status;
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

function getRoom(rawId) {
  const id = String(rawId || "").toUpperCase();
  const room = rooms.get(id);
  if (!room) throw new HttpError(404, "Комната не найдена.");
  return room;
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

function setSource(room, body) {
  const clientId = cleanClientId(body.clientId);
  const name = cleanName(body.name);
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
      watching: r.source ? r.source.title : "",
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
  let data;
  if (!rawId) {
    if (req.method !== "POST") throw new HttpError(405, "Метод не поддерживается.");
    data = createRoom(await readBody(req));
  } else if (rawId === "public" && !action) {
    if (req.method !== "GET") throw new HttpError(405, "Метод не поддерживается.");
    data = publicRooms();
  } else if (!action) {
    if (req.method !== "GET") throw new HttpError(405, "Метод не поддерживается.");
    data = { room: roomDto(getRoom(rawId)) };
  } else {
    if (req.method !== "POST") throw new HttpError(405, "Метод не поддерживается.");
    const room = getRoom(rawId);
    const body = await readBody(req);
    switch (action) {
      case "sync": data = sync(room, body); break;
      case "state": data = setState(room, body); break;
      case "source": data = setSource(room, body); break;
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
    if (e instanceof HttpError) return sendJson(res, e.status, { error: e.message });
    console.error("Ошибка:", e);
    sendJson(res, 500, { error: "Внутренняя ошибка сервера." });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`«Мёртвый просмотр» запущен: http://localhost:${PORT}`);
});
