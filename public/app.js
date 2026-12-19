// Мёртвый просмотр — совместный просмотр. Состояние комнаты хранится на сервере,
// клиенты опрашивают его и подстраивают свой плеер под общее время.

const $ = (id) => document.getElementById(id);
const API = "/api/rooms";
const POLL_MS = 1500;
const POLL_HIDDEN_MS = 4000;
const SUPPRESS_MS = 1800; // after applying a remote change, ignore player events for this long
const DRIFT_LIMIT = 2; // seconds of drift tolerated while playing before re-seeking

// ---------- identity ----------
const clientId = (() => {
  let id = localStorage.getItem("seans.cid");
  if (!id || !/^[A-Za-z0-9_-]{8,64}$/.test(id)) {
    id = crypto.randomUUID ? crypto.randomUUID().replace(/-/g, "") : Array.from({ length: 24 }, () => Math.floor(Math.random() * 36).toString(36)).join("");
    localStorage.setItem("seans.cid", id);
  }
  return id;
})();
let myName = localStorage.getItem("seans.name") || "";
const saveName = (name) => {
  myName = name.trim().slice(0, 32);
  localStorage.setItem("seans.name", myName);
};

// ---------- helpers ----------
async function api(path, body, method = "POST") {
  const res = await fetch(API + path, {
    method,
    headers: body ? { "content-type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = {};
  try {
    data = await res.json();
  } catch {}
  if (!res.ok) {
    const err = new Error(data.error || `Ошибка сервера (${res.status})`);
    err.status = res.status;
    err.code = data.code;
    if (res.status === 401 && data.code === "locked") onLocked();
    throw err;
  }
  return data;
}

function fmt(sec) {
  sec = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return (h ? `${h}:${String(m).padStart(2, "0")}` : `${m}`) + `:${String(s).padStart(2, "0")}`;
}

function toast(text) {
  const el = document.createElement("div");
  el.className = "toast";
  el.textContent = text;
  $("toasts").appendChild(el);
  setTimeout(() => el.remove(), 3300);
  while ($("toasts").children.length > 3) $("toasts").firstChild.remove();
}

function nameColor(name) {
  let h = 0;
  for (const ch of name) h = (h * 31 + ch.codePointAt(0)) % 360;
  return `hsl(${h} 85% 70%)`;
}

function setConn(state, text) {
  $("conn").dataset.state = state;
  $("connText").textContent = text;
}

// ---------- clock sync (server time vs local time) ----------
const clock = { offset: 0, samples: [] };
function addClockSample(serverTime, t0, t1) {
  clock.samples.push({ rtt: t1 - t0, offset: serverTime - (t0 + t1) / 2 });
  if (clock.samples.length > 10) clock.samples.shift();
  clock.offset = clock.samples.reduce((a, b) => (b.rtt < a.rtt ? b : a)).offset;
}
const serverNow = () => Date.now() + clock.offset;

// ---------- session state ----------
const S = {
  roomId: null,
  active: false,
  room: null,
  knownVersion: -1,
  appliedVersion: -1,
  seenMsgIds: new Set(),
  lastMsgId: 0,
  player: null,
  playerKey: "",
  pollTimer: null,
  polling: false,
  failCount: 0,
  suppressUntil: 0,
  reportTimer: null,
  reporting: false,
  sawSeek: false,
  overlay: false,
  localFiles: new Map(), // file name -> object URL
  modalMode: "join",
  qv: -1,
  advancing: null,
  members: [],
  lastDenyToast: 0,
};

function targetPos(room = S.room) {
  if (!room) return 0;
  let t = room.position + (room.playing ? Math.max(0, (serverNow() - room.updatedAt) / 1000) * (room.rate || 1) : 0);
  const d = S.player?.duration?.();
  if (d && Number.isFinite(d) && d > 0) t = Math.min(t, d);
  return t;
}

// ---------- права: лидер / все ----------
const canControl = (room = S.room) => !room || (room.mode || "all") !== "leader" || room.leaderId === clientId;
const memberName = (id) => S.members.find((m) => m.clientId === id)?.name || null;
const canAssignLeader = (room = S.room) => !!room && (!room.ownerId || room.ownerId === clientId || room.leaderId === clientId);

// ---------- субтитры (.srt / .vtt / .ass) → WebVTT ----------
function srtToVtt(text) {
  const body = text.replace(/\r/g, "").replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, "$1.$2");
  return "WEBVTT\n\n" + body;
}
function assToVtt(text) {
  const lines = text.replace(/\r/g, "").split("\n");
  let inEvents = false, fmt = null;
  const cues = [];
  const time = (t) => {
    const m = t.trim().match(/^(\d+):(\d{2}):(\d{2})[.](\d{1,2})$/);
    if (!m) return null;
    return `${m[1].padStart(2, "0")}:${m[2]}:${m[3]}.${m[4].padEnd(2, "0")}0`;
  };
  for (const line of lines) {
    if (/^\[.*\]\s*$/.test(line)) { inEvents = /^\[events\]/i.test(line.trim()); continue; }
    if (!inEvents) continue;
    if (/^format:/i.test(line)) { fmt = line.slice(7).split(",").map((x) => x.trim().toLowerCase()); continue; }
    if (!/^dialogue:/i.test(line) || !fmt) continue;
    const parts = line.slice(9).split(",");
    const n = fmt.length;
    const head = parts.slice(0, n - 1);
    const txt = parts.slice(n - 1).join(",");
    const start = time(head[fmt.indexOf("start")] || ""), end = time(head[fmt.indexOf("end")] || "");
    if (!start || !end) continue;
    const clean = txt.replace(/\{[^}]*\}/g, "").replace(/\\N/gi, "\n").replace(/\\h/g, " ").trim();
    if (clean) cues.push({ start, end, clean });
  }
  if (!cues.length) throw new Error("В файле .ass не нашлось реплик.");
  cues.sort((a, b) => a.start.localeCompare(b.start));
  return "WEBVTT\n\n" + cues.map((c) => `${c.start} --> ${c.end}\n${c.clean}`).join("\n\n");
}
function subsToVtt(text, name = "") {
  text = text.replace(/^\uFEFF/, "");
  if (/^\s*WEBVTT/.test(text)) return text;
  if (/\.(ass|ssa)$/i.test(name) || /\[Events\]/i.test(text)) return assToVtt(text);
  return srtToVtt(text);
}
async function readTextFile(file) {
  const buf = await file.arrayBuffer();
  let text = new TextDecoder("utf-8").decode(buf);
  if (text.includes("\uFFFD")) text = new TextDecoder("windows-1251").decode(buf);
  return text;
}

// =====================================================================
// Players. Each adapter exposes: ready, play(), pause(), seek(t, wantPlaying),
// getTime(), isPlaying(), isBuffering(), duration(), destroy()
// =====================================================================

class VideoPlayer {
  constructor(host, src, h) {
    this.h = h;
    this.ready = false;
    const v = (this.v = document.createElement("video"));
    v.controls = true;
    v.playsInline = true;
    v.preload = "auto";
    host.appendChild(v);
    v.addEventListener("loadedmetadata", () => {
      if (!this.ready) {
        this.ready = true;
        h.onReady();
      }
    });
    v.addEventListener("play", () => h.onLocal("play"));
    v.addEventListener("pause", () => h.onLocal("pause"));
    v.addEventListener("seeked", () => h.onLocal("seek"));
    v.addEventListener("playing", () => h.onPlaying());
    v.addEventListener("error", () =>
      h.onError("Не удалось открыть видео. Проверь, что ссылка ведёт прямо на файл и что сервер разрешает его показ на других сайтах. Некоторые форматы (например, MKV со звуком AC3) браузер может не поддерживать."),
    );
    if (/\.m3u8(\?|#|$)/i.test(src) && !v.canPlayType("application/vnd.apple.mpegurl")) this.attachHls(src);
    else v.src = src;
  }
  async attachHls(src) {
    try {
      if (!window.Hls) {
        await new Promise((res, rej) => {
          const s = document.createElement("script");
          s.src = "https://cdn.jsdelivr.net/npm/hls.js@1/dist/hls.min.js";
          s.onload = res;
          s.onerror = rej;
          document.head.appendChild(s);
        });
      }
      if (this.dead) return;
      if (!window.Hls.isSupported()) return this.h.onError("Этот браузер не умеет воспроизводить потоки .m3u8.");
      this.hls = new window.Hls();
      this.hls.on(window.Hls.Events.AUDIO_TRACKS_UPDATED, () => this.h.onTracks?.());
      this.hls.on(window.Hls.Events.AUDIO_TRACK_SWITCHED, () => this.h.onTracks?.());
      this.hls.on(window.Hls.Events.ERROR, (_e, data) => {
        if (data.fatal) this.h.onError("Не удалось загрузить поток .m3u8. Возможно, сервер запрещает его показ на других сайтах.");
      });
      this.hls.loadSource(src);
      this.hls.attachMedia(this.v);
    } catch {
      this.h.onError("Не удалось загрузить проигрыватель потоков. Проверь интернет.");
    }
  }
  setSubtitles(vtt, label) {
    this.clearSubtitles();
    this.subUrl = URL.createObjectURL(new Blob([vtt], { type: "text/vtt" }));
    const t = document.createElement("track");
    t.kind = "subtitles";
    t.label = label || "Субтитры";
    t.srclang = "ru";
    t.default = true;
    t.src = this.subUrl;
    this.v.appendChild(t);
    this.subTrack = t;
    t.track.mode = "showing";
  }
  clearSubtitles() {
    this.subTrack?.remove();
    this.subTrack = null;
    if (this.subUrl) URL.revokeObjectURL(this.subUrl);
    this.subUrl = null;
  }
  audioList() { return this.hls?.audioTracks?.map((t, i) => ({ i, name: t.name || t.lang || `Дорожка ${i + 1}` })) || []; }
  audioIndex() { return this.hls?.audioTrack ?? 0; }
  setAudio(i) { if (this.hls) this.hls.audioTrack = i; }
  play() { return this.v.play(); }
  pause() { this.v.pause(); }
  seek(t) {
    const d = this.duration();
    this.v.currentTime = d ? Math.min(t, Math.max(0, d - 0.25)) : t;
  }
  getTime() { return this.v.currentTime || 0; }
  isPlaying() { return !this.v.paused && !this.v.ended; }
  isBuffering() { return !this.v.paused && this.v.readyState < 3; }
  duration() { return Number.isFinite(this.v.duration) ? this.v.duration : 0; }
  destroy() {
    this.dead = true;
    this.clearSubtitles();
    this.hls?.destroy();
    this.v.pause();
    this.v.removeAttribute("src");
    this.v.load();
    this.v.remove();
  }
}

let ytApiPromise = null;
function loadYouTubeApi() {
  if (window.YT?.Player) return Promise.resolve(window.YT);
  if (ytApiPromise) return ytApiPromise;
  ytApiPromise = new Promise((resolve, reject) => {
    const prev = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => {
      prev?.();
      resolve(window.YT);
    };
    const s = document.createElement("script");
    s.src = "https://www.youtube.com/iframe_api";
    s.onerror = () => {
      ytApiPromise = null;
      reject(new Error("Не удалось загрузить YouTube. Проверь интернет или блокировщик рекламы."));
    };
    document.head.appendChild(s);
  });
  return ytApiPromise;
}

const YT_ERRORS = {
  2: "Некорректная ссылка на YouTube-видео.",
  5: "YouTube не смог воспроизвести это видео в браузере.",
  100: "Видео удалено или скрыто владельцем.",
  101: "Владелец видео запретил показ на других сайтах. Попробуй другое видео.",
  150: "Владелец видео запретил показ на других сайтах. Попробуй другое видео.",
};

class YouTubePlayer {
  constructor(host, videoId, h) {
    this.h = h;
    this.id = videoId;
    this.ready = false;
    this.state = -1; // YT state
    this.steady = -1; // last non-buffering state
    this.pendingStart = 0;
    const div = document.createElement("div");
    host.appendChild(div);
    loadYouTubeApi()
      .then((YT) => {
        if (this.dead) return;
        this.p = new YT.Player(div, {
          videoId,
          width: "100%",
          height: "100%",
          playerVars: { playsinline: 1, rel: 0, modestbranding: 1, origin: location.origin },
          events: {
            onReady: () => {
              this.ready = true;
              this.resetTick();
              this.tick = setInterval(() => this.checkSeek(), 500);
              h.onReady();
            },
            onStateChange: (e) => this.onState(e.data),
            onError: (e) => h.onError(YT_ERRORS[e.data] || "YouTube не смог открыть это видео."),
          },
        });
      })
      .catch((e) => h.onError(e.message));
  }
  onState(s) {
    this.state = s;
    if (s === 1 || s === 2 || s === 0) {
      this.pendingStart = null;
      const prev = this.steady;
      this.steady = s;
      if (s === 1) this.h.onPlaying();
      if (prev !== s) this.h.onLocal(s === 1 ? "play" : "pause");
    }
    this.resetTick();
  }
  resetTick() {
    this.lastT = this.getTime();
    this.lastAt = performance.now();
  }
  checkSeek() {
    if (!this.ready || this.state === -1 || this.state === 5) return;
    const now = performance.now();
    const t = this.getTime();
    const expected = this.lastT + (this.state === 1 ? (now - this.lastAt) / 1000 : 0);
    this.lastT = t;
    this.lastAt = now;
    if (Math.abs(t - expected) > 1.5) this.h.onLocal("seek");
  }
  play() {
    if (this.state === -1 || this.state === 5) this.p.loadVideoById({ videoId: this.id, startSeconds: this.pendingStart || 0 });
    else this.p.playVideo();
    return Promise.resolve();
  }
  pause() {
    if (this.state === 1 || this.state === 3) this.p.pauseVideo();
  }
  seek(t, wantPlaying) {
    if (this.state === -1 || this.state === 5) {
      // Not started yet: seekTo would start playback, so cue/load at the position instead.
      this.pendingStart = t;
      if (wantPlaying) this.p.loadVideoById({ videoId: this.id, startSeconds: t });
      else this.p.cueVideoById({ videoId: this.id, startSeconds: t });
    } else {
      this.p.seekTo(t, true);
    }
    this.resetTick();
  }
  getTime() {
    if ((this.state === -1 || this.state === 5) && this.pendingStart != null) return this.pendingStart;
    return this.p?.getCurrentTime?.() || 0;
  }
  isPlaying() { return this.steady === 1 && this.state !== 2; }
  isBuffering() { return this.state === 3; }
  duration() { return this.p?.getDuration?.() || 0; }
  destroy() {
    this.dead = true;
    clearInterval(this.tick);
    try { this.p?.destroy(); } catch {}
  }
}

class RutubePlayer {
  constructor(host, embedUrl, h) {
    this.h = h;
    this.ready = false;
    this.playing = false;
    this.t = 0;
    this.tAt = performance.now();
    this.dur = 0;
    const f = (this.f = document.createElement("iframe"));
    f.src = embedUrl;
    f.allow = "autoplay; fullscreen; picture-in-picture; encrypted-media; clipboard-write";
    f.allowFullscreen = true;
    host.appendChild(f);
    this.onMsg = (e) => {
      if (e.source !== f.contentWindow) return;
      let m = e.data;
      if (typeof m === "string") {
        try { m = JSON.parse(m); } catch { return; }
      }
      if (!m || typeof m.type !== "string") return;
      const d = m.data || {};
      switch (m.type) {
        case "player:ready":
          this.markReady();
          break;
        case "player:changeState": {
          this.markReady();
          const playing = d.state === "playing";
          if (playing !== this.playing) {
            this.t = this.getTime();
            this.tAt = performance.now();
            this.playing = playing;
            if (playing) h.onPlaying();
            h.onLocal(playing ? "play" : "pause");
          }
          break;
        }
        case "player:currentTime": {
          const nt = Number(d.time);
          if (!Number.isFinite(nt)) break;
          const predicted = this.getTime();
          this.t = nt;
          this.tAt = performance.now();
          if (Math.abs(nt - predicted) > 2.5) h.onLocal("seek");
          break;
        }
        case "player:durationChange":
          this.dur = Number(d.duration) || 0;
          break;
        case "player:error":
          h.onError("Rutube не смог воспроизвести это видео.");
          break;
      }
    };
    window.addEventListener("message", this.onMsg);
    // Fallback if the embed never announces readiness
    f.addEventListener("load", () => setTimeout(() => this.markReady(), 3000));
  }
  markReady() {
    if (this.ready || this.dead) return;
    this.ready = true;
    this.h.onReady();
  }
  send(type, data = {}) {
    this.f.contentWindow?.postMessage(JSON.stringify({ type, data }), "*");
  }
  play() { this.send("player:play"); return Promise.resolve(); }
  pause() { this.send("player:pause"); }
  seek(t) {
    this.send("player:setCurrentTime", { time: t });
    this.t = t;
    this.tAt = performance.now();
  }
  getTime() { return this.t + (this.playing ? (performance.now() - this.tAt) / 1000 : 0); }
  isPlaying() { return this.playing; }
  isBuffering() { return false; }
  duration() { return this.dur; }
  destroy() {
    this.dead = true;
    window.removeEventListener("message", this.onMsg);
    this.f.remove();
  }
}

// ---------- URL parsing ----------
function parseYouTube(u) {
  const host = u.hostname.replace(/^(www|m|music)\./, "");
  let id = null;
  if (host === "youtu.be") id = u.pathname.slice(1).split("/")[0];
  else if (host === "youtube.com" || host === "youtube-nocookie.com") {
    if (u.pathname === "/watch") id = u.searchParams.get("v");
    else id = u.pathname.match(/^\/(?:embed|shorts|live|v)\/([\w-]{11})/)?.[1];
  }
  return id && /^[\w-]{11}$/.test(id) ? id : null;
}

function parseRutube(u) {
  if (!/(^|\.)rutube\.ru$/.test(u.hostname)) return null;
  const id = u.pathname.match(/\/(?:video|play\/embed|shorts)\/(?:private\/)?([a-f0-9]{32})/i)?.[1];
  if (!id) return null;
  const p = u.searchParams.get("p");
  return `https://rutube.ru/play/embed/${id}${p ? `?p=${encodeURIComponent(p)}` : ""}`;
}

const STREAMING_SITES = /(^|\.)(vk\.com|vkvideo\.ru|ok\.ru|kinopoisk\.ru|ivi\.ru|okko\.tv|start\.ru|wink\.ru|kion\.ru|more\.tv|premier\.one|netflix\.com|primevideo\.com|disneyplus\.com|hbomax\.com|max\.com|twitch\.tv)$/i;

async function youtubeTitle(url) {
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 2500);
    const res = await fetch(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(url)}`, { signal: ctrl.signal });
    clearTimeout(timer);
    if (res.ok) return (await res.json()).title || "";
  } catch {}
  return "";
}

async function sourceFromInput(raw) {
  let text = raw.trim();
  if (!text) throw new Error("Вставь ссылку на видео.");
  if (!/^https?:\/\//i.test(text)) text = "https://" + text;
  let u;
  try {
    u = new URL(text);
  } catch {
    throw new Error("Похоже, это не ссылка. Скопируй адрес видео целиком.");
  }
  const yt = parseYouTube(u);
  if (yt) {
    const url = `https://www.youtube.com/watch?v=${yt}`;
    return { type: "youtube", url, title: (await youtubeTitle(url)) || "Видео с YouTube" };
  }
  if (/(^|\.)rutube\.ru$/.test(u.hostname)) {
    if (!parseRutube(u)) throw new Error("Не получилось распознать ссылку Rutube. Открой видео и скопируй адрес вида rutube.ru/video/…");
    return { type: "rutube", url: u.href, title: "Видео с Rutube" };
  }
  if (STREAMING_SITES.test(u.hostname))
    throw new Error("Страницы онлайн-кинотеатров и соцсетей не подходят — их плееры нельзя синхронизировать. Нужна ссылка на YouTube, Rutube или прямо на видеофайл.");
  if (u.protocol === "http:" && location.protocol === "https:")
    throw new Error("Ссылка начинается с http:// — браузер заблокирует такое видео на защищённом сайте. Нужна ссылка https://.");
  let name = "";
  try {
    name = decodeURIComponent(u.pathname.split("/").filter(Boolean).pop() || "");
  } catch {}
  return { type: "video", url: u.href, title: name || u.hostname };
}

// =====================================================================
// Player lifecycle & synchronisation
// =====================================================================

const sourceKey = (src) => (src ? `${src.type}|${src.url}|${src.title}` : "");

function setEmpty(title, text, action) {
  const box = $("screenEmpty");
  box.hidden = false;
  box.innerHTML = '<div class="reel" aria-hidden="true"></div>';
  const h = document.createElement("h2");
  h.textContent = title;
  const p = document.createElement("p");
  p.textContent = text;
  box.append(h, p);
  if (action) box.append(action);
}

function destroyPlayer() {
  try { S.player?.destroy(); } catch {}
  S.player = null;
  $("playerHost").innerHTML = "";
  $("resyncBtn").disabled = true;
  updateTools();
}

// Панель под плеером: субтитры и озвучка (только для обычного видео / файла / потока)
function updateTools() {
  const p = S.player;
  const isVideo = p instanceof VideoPlayer;
  $("tools").hidden = !isVideo;
  if (!isVideo) return;
  $("subsOffBtn").hidden = !p.subTrack;
  const list = p.audioList();
  $("audioWrap").hidden = list.length < 2;
  const sel = $("audioSelect");
  sel.innerHTML = "";
  for (const a of list) {
    const o = document.createElement("option");
    o.value = String(a.i);
    o.textContent = a.name;
    sel.append(o);
  }
  sel.value = String(p.audioIndex());
}

function showOverlay() {
  S.overlay = true;
  $("overlay").hidden = false;
}
function hideOverlay() {
  S.overlay = false;
  $("overlay").hidden = true;
}

function loadSource(src) {
  destroyPlayer();
  hideOverlay();
  S.playerKey = sourceKey(src);
  S.appliedVersion = -1;
  if (!src) {
    setEmpty("Экран пока пуст", "Вставь ссылку на YouTube, Rutube или видеофайл ниже — она включится у всех в комнате.");
    return;
  }
  if (src.type === "file" && !S.localFiles.has(src.title)) {
    const btn = document.createElement("label");
    btn.className = "btn btn-primary";
    btn.textContent = "Выбрать файл";
    const input = document.createElement("input");
    input.type = "file";
    input.accept = "video/*,.mkv,.mp4,.webm,.mov,.m4v";
    input.hidden = true;
    input.onchange = () => {
      const file = input.files?.[0];
      if (!file) return;
      if (file.name !== src.title) toast(`Выбран «${file.name}» — надеемся, это тот же фильм 🙂`);
      S.localFiles.set(src.title, URL.createObjectURL(file));
      loadSource(src);
    };
    btn.append(input);
    setEmpty(`Открой у себя «${src.title}»`, "В комнате смотрят файл с компьютера. Выбери свою копию этого фильма — воспроизведение синхронизируется с остальными.", btn);
    return;
  }

  $("screenEmpty").hidden = true;
  let player;
  const handlers = {
    onReady: () => {
      if (S.player !== player) return;
      $("resyncBtn").disabled = false;
      applyState();
    },
    onLocal: (kind) => S.player === player && onLocal(kind),
    onPlaying: () => S.player === player && hideOverlay(),
    onTracks: () => S.player === player && updateTools(),
    onError: (msg) => {
      if (S.player !== player) return;
      destroyPlayer();
      setEmpty("Не получается показать видео", msg);
    },
  };
  const host = $("playerHost");
  try {
    if (src.type === "youtube") {
      const id = parseYouTube(new URL(src.url));
      if (!id) throw new Error("Некорректная ссылка на YouTube.");
      player = new YouTubePlayer(host, id, handlers);
    } else if (src.type === "rutube") {
      const embed = parseRutube(new URL(src.url));
      if (!embed) throw new Error("Некорректная ссылка на Rutube.");
      player = new RutubePlayer(host, embed, handlers);
    } else if (src.type === "file") {
      player = new VideoPlayer(host, S.localFiles.get(src.title), handlers);
    } else {
      if (new URL(src.url).protocol === "http:" && location.protocol === "https:")
        throw new Error("Видео доступно только по http:// — браузер блокирует его на защищённом сайте.");
      player = new VideoPlayer(host, src.url, handlers);
    }
    S.player = player;
    updateTools();
  } catch (e) {
    setEmpty("Не получается показать видео", e.message);
  }
}

// Bring the local player to the room's state.
function applyState() {
  const p = S.player, room = S.room;
  if (!p?.ready || !room) return;
  S.appliedVersion = room.version;
  S.suppressUntil = performance.now() + SUPPRESS_MS;
  const target = targetPos(room);
  const d = p.duration();
  const ended = d > 0 && target >= d - 0.5;
  if (Math.abs(p.getTime() - target) > 0.8) p.seek(target, room.playing && !ended);
  if (room.playing && !ended) tryPlay();
  else {
    p.pause();
    hideOverlay();
  }
}

async function tryPlay() {
  const p = S.player;
  try {
    await p.play();
  } catch {
    if (S.player === p) showOverlay();
    return;
  }
  setTimeout(() => {
    if (S.player === p && S.room?.playing && !p.isPlaying() && !p.isBuffering()) showOverlay();
  }, 3000);
}

// Called on each poll when nothing new happened: correct drift and stray state.
function enforce() {
  const p = S.player, room = S.room;
  if (!p?.ready || !room) return;
  if (performance.now() < S.suppressUntil || S.reportTimer || S.reporting) return;
  if (!room.playing) {
    if (p.isPlaying()) {
      S.suppressUntil = performance.now() + SUPPRESS_MS;
      p.pause();
    }
    return;
  }
  const target = targetPos(room);
  const d = p.duration();
  if (d > 0 && target >= d - 0.5) return; // finished
  if (!p.isPlaying()) {
    if (!S.overlay && !p.isBuffering()) {
      S.suppressUntil = performance.now() + SUPPRESS_MS;
      if (Math.abs(p.getTime() - target) > 0.8) p.seek(target, true);
      tryPlay();
    }
    return;
  }
  if (Math.abs(p.getTime() - target) > DRIFT_LIMIT) {
    S.suppressUntil = performance.now() + SUPPRESS_MS;
    p.seek(target, true);
  }
}

// The local user interacted with the player.
function onLocal(kind) {
  if (!S.room || !S.player?.ready) return;
  if (performance.now() < S.suppressUntil) return;
  if (!canControl()) {
    // Режим «только лидер»: действие зрителя не передаём, а возвращаем плеер к общему состоянию
    clearTimeout(S.reportTimer);
    S.reportTimer = setTimeout(revertLocal, 300);
    return;
  }
  if (kind === "seek") S.sawSeek = true;
  clearTimeout(S.reportTimer);
  S.reportTimer = setTimeout(report, 300);
}

function revertLocal() {
  S.reportTimer = null;
  if (!S.player?.ready || !S.room || canControl() || performance.now() < S.suppressUntil) return;
  applyState();
  if (Date.now() - S.lastDenyToast > 4000) {
    S.lastDenyToast = Date.now();
    const n = memberName(S.room.leaderId);
    toast(n ? `Сейчас управляет лидер: ${n}` : "Сейчас управляет лидер комнаты");
  }
}

async function report() {
  S.reportTimer = null;
  const sawSeek = S.sawSeek;
  S.sawSeek = false;
  const p = S.player, room = S.room;
  if (!p?.ready || !room || performance.now() < S.suppressUntil) return;
  const playing = p.isPlaying();
  const position = p.getTime();
  const target = targetPos(room);
  if (playing === room.playing) {
    if (Math.abs(position - target) < 1.5) return; // already in sync
    if (!sawSeek) {
      // e.g. pressed play on a stale player: catch up instead of dragging everyone back
      S.suppressUntil = performance.now() + SUPPRESS_MS;
      p.seek(target, room.playing);
      return;
    }
  }
  S.reporting = true;
  try {
    const data = await api(`/${S.roomId}/state`, { clientId, name: myName, playing, position, rate: 1 });
    hideOverlay();
    if (data.room.version >= S.knownVersion) {
      S.appliedVersion = data.room.version; // the local player already shows this state
      S.room = data.room;
      S.knownVersion = data.room.version;
    }
  } catch (e) {
    toast("Не удалось передать действие: " + e.message);
  } finally {
    S.reporting = false;
  }
}

function describeChange(prev, room) {
  if (!prev || !room.by || sourceKey(prev.source) !== sourceKey(room.source)) return;
  if (prev.playing !== room.playing) toast(room.playing ? `${room.by} ▶ включает воспроизведение` : `${room.by} ⏸ ставит на паузу`);
  else toast(`${room.by} ⏩ перематывает на ${fmt(room.position)}`);
}

function onRoom(room) {
  if ((room.qv || 0) >= S.qv) {
    S.qv = room.qv || 0;
    renderQueue(room);
  }
  if (room.version < S.knownVersion) return; // stale response
  const prev = S.room;
  S.room = room;
  S.knownVersion = room.version;
  renderRoomMeta(room);
  $("nowTitle").textContent = room.source ? room.source.title || room.source.url : "—";
  if (sourceKey(room.source) !== S.playerKey) {
    loadSource(room.source);
    return;
  }
  if (!S.player?.ready) return;
  if (room.version !== S.appliedVersion) {
    if (S.appliedVersion !== -1 && prev && prev.version !== room.version) describeChange(prev, room);
    applyState();
  } else enforce();
}

// =====================================================================
// Room: polling, chat, members
// =====================================================================

function schedulePoll(delay) {
  clearTimeout(S.pollTimer);
  if (!S.active || S.paused) return;
  if (delay == null) delay = document.hidden ? POLL_HIDDEN_MS : S.failCount ? Math.min(8000, POLL_MS * (S.failCount + 1)) : POLL_MS;
  S.pollTimer = setTimeout(poll, delay);
}

async function poll() {
  if (!S.active || S.polling) return;
  S.polling = true;
  const roomId = S.roomId;
  const t0 = Date.now();
  try {
    const data = await api(`/${roomId}/sync`, { clientId, name: myName, after: S.lastMsgId });
    if (!S.active || S.roomId !== roomId) return;
    addClockSample(data.now, t0, Date.now());
    if (S.failCount) toast("Связь восстановлена");
    S.failCount = 0;
    setConn("online", "В комнате");
    renderMembers(data.members, data.room);
    addMessages(data.messages);
    onRoom(data.room);
    maybeAdvance();
  } catch (e) {
    if (!S.active || S.roomId !== roomId) return;
    if (e.code === "locked") return;
    if (e.status === 404) {
      exitRoom(false);
      goHome("Комната не найдена — проверь код или создай новую.");
      return;
    }
    S.failCount++;
    setConn("error", "Нет связи, переподключаюсь…");
  } finally {
    S.polling = false;
    if (S.roomId === roomId) schedulePoll();
  }
}

function renderRoomMeta(room) {
  const title = room.title || "";
  $("roomTitleLabel").textContent = (room.locked ? "🔒 " : "") + (title || "Комната");
  document.title = `${title || "Комната " + S.roomId} — Мёртвый просмотр`;
  const badge = $("modeBadge");
  badge.textContent = "";
  if (room.mode === "leader") {
    const b = document.createElement("b");
    b.textContent = memberName(room.leaderId) || "лидер не в комнате";
    badge.append("👑 Управляет только лидер: ", b);
    if (room.leaderId === clientId) badge.append(" (это ты)");
  } else badge.append("Управлять может любой в комнате");
  const ctl = canControl(room);
  $("screen").classList.toggle("viewer-mode", !ctl);
  $("sourceForm").classList.toggle("locked", !ctl);
  for (const el of $("sourceForm").querySelectorAll("input,button")) el.disabled = !ctl;
  $("sourceUrl").placeholder = ctl ? "Ссылка: youtube.com/…, rutube.ru/video/…, или файл .mp4 / .m3u8" : "Видео выбирает лидер";
  $("hintText").textContent = ctl
    ? room.mode === "leader"
      ? "Ты лидер: пауза, перемотка и смена видео сразу видны всем."
      : "Управлять плеером может любой в комнате: пауза, перемотка и смена видео сразу видны всем."
    : "Ты смотришь в окне плеера — паузой, перемоткой и видео управляет лидер.";
}

function renderMembers(list, room = S.room) {
  S.members = list;
  const assign = canAssignLeader(room);
  const ul = $("people");
  ul.innerHTML = "";
  $("peopleCount").textContent = String(list.length);
  for (const m of list) {
    const li = document.createElement("li");
    li.className = (m.clientId === clientId ? "me" : "") + (room?.leaderId === m.clientId ? " leader" : "");
    const av = document.createElement("span");
    av.className = "avatar";
    av.style.background = nameColor(m.name);
    av.textContent = (m.name[0] || "?").toUpperCase();
    const nm = document.createElement("span");
    nm.textContent = m.clientId === clientId ? `${m.name} (ты)` : m.name;
    li.append(av, nm);
    if (room?.leaderId === m.clientId) {
      const c = document.createElement("span");
      c.className = "crown";
      c.title = "Лидер";
      c.textContent = "👑";
      li.append(c);
    } else if (assign) {
      const bt = document.createElement("button");
      bt.type = "button";
      bt.className = "make-leader";
      bt.title = "Назначить лидером";
      bt.textContent = "👑";
      bt.onclick = () => saveSettings({ leaderId: m.clientId }).catch((e) => toast(e.message));
      li.append(bt);
    }
    ul.append(li);
  }
}

function addMessages(list, forceScroll = false) {
  const log = $("chatLog");
  const nearBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
  let added = false;
  for (const m of list) {
    if (m.id > S.lastMsgId && !forceScroll) S.lastMsgId = m.id;
    if (S.seenMsgIds.has(m.id)) continue;
    S.seenMsgIds.add(m.id);
    log.querySelector(".chat-empty")?.remove();
    const el = document.createElement("div");
    el.className = "msg" + (m.kind === "system" ? " system" : "") + (m.clientId === clientId && m.kind !== "system" ? " mine" : "");
    if (m.kind === "system") el.textContent = m.body;
    else {
      const head = document.createElement("div");
      head.className = "msg-head";
      const b = document.createElement("b");
      b.textContent = m.name;
      b.style.color = nameColor(m.name);
      const time = document.createElement("time");
      time.textContent = new Date(m.createdAt).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
      head.append(b, time);
      const body = document.createElement("div");
      body.className = "msg-body";
      body.textContent = m.body;
      el.append(head, body);
    }
    log.append(el);
    added = true;
  }
  if (added && (nearBottom || forceScroll)) log.scrollTop = log.scrollHeight;
}

function resetRoomUi() {
  $("chatLog").innerHTML = '<p class="chat-empty">Здесь будет чат. Напиши первым!</p>';
  $("people").innerHTML = "";
  $("peopleCount").textContent = "0";
  $("nowTitle").textContent = "—";
  $("sourceError").textContent = "";
  $("modeBadge").textContent = "";
  $("roomTitleLabel").textContent = "Комната";
  $("settingsModal").hidden = true;
  $("queueList").innerHTML = "";
  $("queueCount").textContent = "0";
  S.queueKey = "";
  $("sourceForm").classList.remove("locked");
  $("screen").classList.remove("viewer-mode");
  S.members = [];
  setEmpty("Экран пока пуст", "Вставь ссылку на YouTube, Rutube или видеофайл ниже — она включится у всех в комнате.");
}

function showRoomView(code) {
  $("home").hidden = true;
  $("room").hidden = false;
  $("roomCode").textContent = code;
  document.title = `Комната ${code} — Мёртвый просмотр`;
}

// ---------- пароль комнаты ----------
function onLocked() {
  if (!S.roomId || S.paused) return;
  S.paused = true;
  clearTimeout(S.pollTimer);
  clearTimeout(S.reportTimer);
  S.reportTimer = null;
  destroyPlayer();
  S.playerKey = "";
  S.room = null;
  S.knownVersion = -1;
  S.appliedVersion = -1;
  S.lastMsgId = 0;
  S.seenMsgIds = new Set();
  S.qv = -1;
  resetRoomUi();
  setConn("idle", "Нужен пароль");
  $("pwError").textContent = "";
  $("pwInput").value = "";
  $("pwModal").hidden = false;
  setTimeout(() => $("pwInput").focus(), 50);
}

$("pwForm").onsubmit = async (e) => {
  e.preventDefault();
  const password = $("pwInput").value;
  if (!password || !S.roomId) return;
  $("pwBtn").disabled = true;
  try {
    await api(`/${S.roomId}/join`, { clientId, name: myName, password });
    $("pwModal").hidden = true;
    S.paused = false;
    setConn("connecting", "Подключение…");
    poll();
  } catch (err) {
    $("pwError").textContent = err.message;
    $("pwInput").select();
  } finally {
    $("pwBtn").disabled = false;
  }
};
$("pwCancel").onclick = () => {
  exitRoom(true);
  goHome();
};

function enterRoom(code) {
  exitRoom(false);
  Object.assign(S, {
    roomId: code, active: true, room: null, knownVersion: -1, appliedVersion: -1,
    seenMsgIds: new Set(), lastMsgId: 0, failCount: 0, playerKey: "", sawSeek: false, paused: false, qv: -1, advancing: null,
  });
  $("pwModal").hidden = true;
  resetRoomUi();
  showRoomView(code);
  setConn("connecting", "Подключение…");
  poll();
}

function exitRoom(notify = true) {
  if (!S.roomId) return;
  if (notify) {
    fetch(`${API}/${S.roomId}/leave`, {
      method: "POST",
      keepalive: true,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ clientId, name: myName }),
    }).catch(() => {});
  }
  S.active = false;
  S.paused = false;
  $("pwModal").hidden = true;
  clearTimeout(S.pollTimer);
  clearTimeout(S.reportTimer);
  S.reportTimer = null;
  destroyPlayer();
  hideOverlay();
  S.playerKey = "";
  S.roomId = null;
  S.room = null;
}

function goHome(error = "") {
  if (location.pathname !== "/") history.pushState(null, "", "/");
  $("room").hidden = true;
  $("home").hidden = false;
  $("nameModal").hidden = true;
  document.title = "Мёртвый просмотр — смотрим вместе";
  setConn("idle", "Не в комнате");
  $("homeError").textContent = error;
  $("homeName").value = myName;
}

function askName(mode, onDone) {
  S.modalMode = mode;
  S.onName = onDone;
  $("nameModalLabel").textContent = mode === "rename" ? "Твоё имя в комнате" : "Вход в комнату";
  $("nameModalTitle").textContent = mode === "rename" ? "Как тебя называть?" : "Как тебя зовут?";
  $("nameForm").querySelector("button").textContent = mode === "rename" ? "Сохранить" : "Войти в зал";
  $("nameInput").value = myName;
  $("nameModal").hidden = false;
  setTimeout(() => $("nameInput").focus(), 50);
}

// =====================================================================
// Wiring
// =====================================================================

function codeFromInput(value) {
  const fromLink = value.match(/\/r\/([A-Za-z0-9]{4,12})/);
  return (fromLink ? fromLink[1] : value).replace(/[^A-Za-z0-9]/g, "").toUpperCase();
}

$("homeName").value = myName;

$("createBtn").onclick = async () => {
  const name = $("homeName").value.trim();
  $("homeError").textContent = "";
  if (!name) {
    $("homeError").textContent = "Сначала напиши своё имя — так друзья поймут, кто в зале.";
    $("homeName").focus();
    return;
  }
  saveName(name);
  const btn = $("createBtn");
  btn.disabled = true;
  try {
    const { room } = await api("", { clientId, name });
    history.pushState(null, "", `/r/${room.id}`);
    enterRoom(room.id);
    toast("Комната готова — позови друзей кнопкой «Пригласить»");
  } catch (e) {
    $("homeError").textContent = e.message;
  } finally {
    btn.disabled = false;
  }
};

$("joinForm").onsubmit = async (e) => {
  e.preventDefault();
  $("homeError").textContent = "";
  const code = codeFromInput($("joinCode").value);
  if (code.length < 4) {
    $("homeError").textContent = "Введи код комнаты, который прислали друзья.";
    return;
  }
  try {
    await api(`/${code}`, null, "GET");
  } catch (err) {
    $("homeError").textContent = err.status === 404 ? "Комнаты с таким кодом нет. Проверь код." : err.message;
    return;
  }
  const go = () => {
    history.pushState(null, "", `/r/${code}`);
    enterRoom(code);
  };
  const name = $("homeName").value.trim();
  if (name) {
    saveName(name);
    go();
  } else askName("join", go);
};
$("joinCode").maxLength = 200;

$("nameForm").onsubmit = (e) => {
  e.preventDefault();
  const name = $("nameInput").value.trim();
  if (!name) return;
  const changed = name !== myName;
  saveName(name);
  $("nameModal").hidden = true;
  const cb = S.onName;
  S.onName = null;
  cb?.(changed);
};
$("nameModal").addEventListener("click", (e) => {
  if (e.target === $("nameModal") && S.modalMode === "rename") $("nameModal").hidden = true;
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && S.modalMode === "rename") $("nameModal").hidden = true;
});

$("renameBtn").onclick = () =>
  askName("rename", (changed) => {
    if (changed) poll();
  });

$("leaveBtn").onclick = () => {
  exitRoom(true);
  goHome();
};
document.querySelector("[data-home]").addEventListener("click", (e) => {
  e.preventDefault();
  exitRoom(true);
  goHome();
});

$("shareBtn").onclick = async () => {
  const url = `${location.origin}/r/${S.roomId}`;
  if (navigator.share && matchMedia("(pointer: coarse)").matches) {
    try {
      await navigator.share({ title: "Смотрим вместе", text: "Заходи в комнату на «Мёртвом просмотре»", url });
      return;
    } catch (err) {
      if (err.name === "AbortError") return;
    }
  }
  try {
    await navigator.clipboard.writeText(url);
    toast("Ссылка скопирована — отправь её друзьям");
  } catch {
    prompt("Скопируй ссылку на комнату:", url);
  }
};

$("sourceForm").onsubmit = async (e) => {
  e.preventDefault();
  $("sourceError").textContent = "";
  if (!canControl()) return toast("Видео выбирает лидер комнаты");
  const btn = e.submitter || $("sourceForm").querySelector("button");
  btn.disabled = true;
  try {
    const src = await sourceFromInput($("sourceUrl").value);
    const data = await api(`/${S.roomId}/source`, { clientId, name: myName, ...src });
    $("sourceUrl").value = "";
    onRoom(data.room);
  } catch (err) {
    $("sourceError").textContent = err.message;
  } finally {
    btn.disabled = false;
  }
};

// ---------- плейлист ----------
function renderQueue(room) {
  const items = room.queue || [];
  const ctl = canControl(room);
  const key = `${ctl}|${items.map((i) => i.id).join(",")}`;
  if (key === S.queueKey) return; // ничего не изменилось — не перерисовываем список
  S.queueKey = key;
  $("queueCount").textContent = String(items.length);
  $("queueBox").classList.toggle("locked", !ctl);
  $("queueNext").disabled = !ctl || !items.length;
  $("queueClear").disabled = !ctl || !items.length;
  $("queueAddBtn").disabled = !ctl;
  const ul = $("queueList");
  ul.innerHTML = "";
  items.forEach((it, i) => {
    const li = document.createElement("li");
    li.className = "queue-item";
    const n = document.createElement("span");
    n.className = "qn";
    n.textContent = String(i + 1);
    const t = document.createElement("span");
    t.className = "qt";
    t.textContent = it.title || it.url;
    t.title = it.url;
    const play = document.createElement("button");
    play.type = "button";
    play.textContent = "▶";
    play.title = "Включить сейчас";
    play.disabled = !ctl;
    play.onclick = () => queueOp({ op: "play", itemId: it.id });
    const del = document.createElement("button");
    del.type = "button";
    del.textContent = "✕";
    del.title = "Убрать из плейлиста";
    del.disabled = !ctl;
    del.onclick = () => queueOp({ op: "remove", itemId: it.id });
    li.append(n, t, play, del);
    ul.append(li);
  });
}

async function queueOp(payload) {
  if (!S.roomId) return null;
  try {
    const data = await api(`/${S.roomId}/queue`, { clientId, name: myName, ...payload });
    onRoom(data.room);
    return data.room;
  } catch (err) {
    if (err.code !== "locked") toast(err.message);
    return null;
  }
}

// Видео закончилось (по времени комнаты) — включаем следующее из плейлиста.
// Сервер пропускает только первый запрос на данную версию, поэтому двойного переключения не будет.
function maybeAdvance() {
  const room = S.room, p = S.player;
  if (!room?.queue?.length || !room.playing || !p?.ready || !canControl(room)) return;
  const d = p.duration();
  if (!(d > 0) || targetPos(room) < d - 0.5) return;
  if (S.advancing === room.version) return;
  S.advancing = room.version;
  queueOp({ op: "next", version: room.version }).then((r) => {
    if (!r) S.advancing = null;
  });
}

$("queueAddBtn").onclick = async () => {
  $("sourceError").textContent = "";
  if (!canControl()) return toast("Плейлист меняет лидер комнаты");
  const btn = $("queueAddBtn");
  btn.disabled = true;
  try {
    const src = await sourceFromInput($("sourceUrl").value);
    if (src.type === "file") throw new Error("В плейлист добавляются только ссылки.");
    const room = await queueOp({ op: "add", ...src });
    if (room) $("sourceUrl").value = "";
  } catch (err) {
    $("sourceError").textContent = err.message;
  } finally {
    btn.disabled = !canControl();
  }
};
$("queueNext").onclick = () => queueOp({ op: "next", version: S.room?.version });
$("queueClear").onclick = () => {
  if (confirm("Очистить плейлист?")) queueOp({ op: "clear" });
};

$("fileInput").onchange = async () => {
  const file = $("fileInput").files?.[0];
  $("fileInput").value = "";
  if (!file || !S.roomId) return;
  if (!canControl()) return toast("Видео выбирает лидер комнаты");
  $("sourceError").textContent = "";
  const old = S.localFiles.get(file.name);
  if (old) URL.revokeObjectURL(old);
  S.localFiles.set(file.name, URL.createObjectURL(file));
  try {
    const data = await api(`/${S.roomId}/source`, { clientId, name: myName, type: "file", title: file.name });
    onRoom(data.room);
    toast("Друзьям нужно открыть у себя этот же файл");
  } catch (err) {
    $("sourceError").textContent = err.message;
  }
};

$("chatForm").onsubmit = async (e) => {
  e.preventDefault();
  const input = $("chatInput");
  const text = input.value.trim();
  if (!text || !S.roomId) return;
  input.value = "";
  try {
    const { message } = await api(`/${S.roomId}/messages`, { clientId, name: myName, text });
    addMessages([message], true);
  } catch (err) {
    input.value = text;
    toast("Сообщение не отправлено: " + err.message);
  }
};

$("resyncBtn").onclick = () => {
  hideOverlay();
  applyState();
  toast("Позиция синхронизирована");
};
$("overlayBtn").onclick = () => {
  hideOverlay();
  applyState();
};

document.addEventListener("visibilitychange", () => {
  if (!document.hidden && S.active) poll();
});
window.addEventListener("pagehide", (e) => {
  if (S.roomId && !e.persisted) {
    navigator.sendBeacon(`${API}/${S.roomId}/leave`, new Blob([JSON.stringify({ clientId, name: myName })], { type: "text/plain" }));
  }
});
window.addEventListener("pageshow", (e) => {
  if (e.persisted && S.active) poll();
});

// ---------- настройки комнаты ----------
async function saveSettings(patch) {
  const data = await api(`/${S.roomId}/settings`, { clientId, name: myName, ...patch });
  onRoom(data.room);
  poll();
  return data.room;
}

function openSettings() {
  const room = S.room;
  if (!room) return;
  const isOwner = !room.ownerId || room.ownerId === clientId;
  const isLeader = room.leaderId === clientId;
  $("setCode").textContent = S.roomId;
  $("setError").textContent = "";
  $("setTitle").value = room.title || "";
  $("setTitle").disabled = !isOwner;
  $("setPassword").value = "";
  $("setPassword").disabled = !isOwner;
  $("setPassClear").checked = false;
  $("setPassClear").disabled = !isOwner || !room.locked;
  $("setPassHint").textContent = room.locked
    ? "Сейчас комната закрыта паролем. Введи новый, чтобы сменить (всем придётся ввести его заново), или отметь «Убрать пароль»."
    : "Без пароля войти может любой, у кого есть ссылка. Пароль: от 4 до 64 символов.";
  for (const r of document.querySelectorAll('input[name="setMode"]')) {
    r.checked = r.value === (room.mode || "all");
    r.disabled = !isOwner;
  }
  for (const r of document.querySelectorAll('input[name="setVis"]')) {
    r.checked = r.value === (room.isPublic ? "public" : "private");
    r.disabled = !isOwner;
  }
  const sel = $("setLeader");
  sel.innerHTML = "";
  if (!S.members.some((m) => m.clientId === room.leaderId)) {
    const o = document.createElement("option");
    o.value = room.leaderId || "";
    o.textContent = room.leaderId ? "Лидер сейчас не в комнате" : "Не назначен";
    sel.append(o);
  }
  for (const m of S.members) {
    const o = document.createElement("option");
    o.value = m.clientId;
    o.textContent = m.clientId === clientId ? `${m.name} (ты)` : m.name;
    sel.append(o);
  }
  sel.value = room.leaderId || "";
  sel.disabled = !(isOwner || isLeader);
  $("setSave").hidden = !(isOwner || isLeader);
  $("setRole").textContent = isOwner
    ? "Ты владелец комнаты: можешь менять всё."
    : isLeader
      ? "Ты лидер: можешь передать лидерство другому. Остальное меняет владелец комнаты."
      : "Настройки меняет владелец комнаты. Здесь можно только посмотреть.";
  $("settingsModal").hidden = false;
}

$("settingsBtn").onclick = openSettings;
$("setCancel").onclick = () => ($("settingsModal").hidden = true);
$("settingsModal").addEventListener("click", (e) => {
  if (e.target === $("settingsModal")) $("settingsModal").hidden = true;
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") $("settingsModal").hidden = true;
});
$("settingsForm").onsubmit = async (e) => {
  e.preventDefault();
  const room = S.room;
  if (!room) return;
  const patch = {};
  const isOwner = !room.ownerId || room.ownerId === clientId;
  if (isOwner) {
    patch.title = $("setTitle").value.trim();
    patch.mode = document.querySelector('input[name="setMode"]:checked')?.value || "all";
    patch.isPublic = document.querySelector('input[name="setVis"]:checked')?.value === "public";
    const pw = $("setPassword").value;
    if ($("setPassClear").checked) patch.password = "";
    else if (pw) {
      if (pw.length < 4) {
        $("setError").textContent = "Пароль: минимум 4 символа.";
        return;
      }
      patch.password = pw;
    }
  }
  const lid = $("setLeader").value;
  if (lid && lid !== room.leaderId) patch.leaderId = lid;
  $("setSave").disabled = true;
  try {
    await saveSettings(patch);
    $("settingsModal").hidden = true;
    toast("Настройки сохранены");
  } catch (err) {
    $("setError").textContent = err.message;
  } finally {
    $("setSave").disabled = false;
  }
};

// ---------- субтитры и озвучка ----------
$("subsInput").onchange = async () => {
  const file = $("subsInput").files?.[0];
  $("subsInput").value = "";
  const p = S.player;
  if (!file || !(p instanceof VideoPlayer)) return;
  try {
    p.setSubtitles(subsToVtt(await readTextFile(file), file.name), file.name);
    updateTools();
    toast("Субтитры включены — они только у тебя");
  } catch (err) {
    toast(err.message || "Не удалось прочитать субтитры");
  }
};
$("subsOffBtn").onclick = () => {
  if (S.player instanceof VideoPlayer) S.player.clearSubtitles();
  updateTools();
};
$("audioSelect").onchange = () => {
  if (S.player instanceof VideoPlayer) S.player.setAudio(Number($("audioSelect").value));
};

// ---------- публичные комнаты ----------
let publicTimer = null;

async function loadPublicRooms() {
  const ul = $("publicList");
  try {
    const { rooms } = await api("/public", null, "GET");
    ul.innerHTML = "";
    if (!rooms.length) {
      const p = document.createElement("li");
      p.className = "public-empty";
      p.textContent = "Пока нет открытых комнат. Создай свою и сделай её публичной в настройках.";
      ul.append(p);
      return;
    }
    for (const r of rooms) {
      const li = document.createElement("li");
      const b = document.createElement("button");
      b.type = "button";
      b.className = "public-item";
      const main = document.createElement("span");
      main.className = "pi-main";
      const t = document.createElement("b");
      t.textContent = (r.locked ? "🔒 " : "") + (r.title || `Комната ${r.id}`);
      const sub = document.createElement("small");
      sub.textContent = (r.locked ? "Нужен пароль" : r.watching ? `Смотрят: ${r.watching}` : "Видео ещё не выбрано") + (r.mode === "leader" ? " · управляет лидер" : "");
      main.append(t, sub);
      const cnt = document.createElement("span");
      cnt.className = "pi-count";
      cnt.textContent = `👥 ${r.count}`;
      b.append(main, cnt);
      b.onclick = () => joinPublic(r.id);
      li.append(b);
      ul.append(li);
    }
  } catch (e) {
    ul.innerHTML = "";
    const p = document.createElement("li");
    p.className = "public-empty";
    p.textContent = "Не удалось загрузить список: " + e.message;
    ul.append(p);
  }
}

function closePublic() {
  $("publicModal").hidden = true;
  clearInterval(publicTimer);
}

function joinPublic(code) {
  closePublic();
  const go = () => {
    history.pushState(null, "", `/r/${code}`);
    enterRoom(code);
  };
  const name = $("homeName").value.trim();
  if (name) {
    saveName(name);
    go();
  } else askName("join", go);
}

$("publicBtn").onclick = () => {
  $("homeError").textContent = "";
  $("publicModal").hidden = false;
  loadPublicRooms();
  clearInterval(publicTimer);
  publicTimer = setInterval(loadPublicRooms, 5000);
};
$("publicRefresh").onclick = loadPublicRooms;
$("publicClose").onclick = closePublic;
$("publicModal").addEventListener("click", (e) => {
  if (e.target === $("publicModal")) closePublic();
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") closePublic();
});

// ---------- routing ----------
function route() {
  const m = location.pathname.match(/^\/r\/([A-Za-z0-9]{4,12})\/?$/);
  if (!m) {
    exitRoom(true);
    goHome();
    return;
  }
  const code = m[1].toUpperCase();
  if (S.roomId === code) return;
  exitRoom(true);
  showRoomView(code);
  resetRoomUi();
  setConn("idle", "Ожидание входа");
  // A click is needed anyway so the browser allows synced playback with sound.
  askName("join", () => enterRoom(code));
}
window.addEventListener("popstate", route);
route();
