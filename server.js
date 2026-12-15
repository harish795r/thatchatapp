// thatchatapp: 2-person ephemeral chat. All auth happens here, on the server.
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const express = require('express');
const { WebSocketServer } = require('ws');

// Load .env from project root (Node does not do this automatically)
const envPath = path.join(__dirname, '.env');
if (fs.existsSync(envPath) && typeof process.loadEnvFile === 'function') {
  try {
    process.loadEnvFile(envPath);
  } catch (err) {
    console.warn('[WARN] Failed to load .env:', err.message);
  }
}

const PORT = process.env.PORT || 3000;
const PASSWORD = process.env.CHAT_PASSWORD;
if (!PASSWORD || PASSWORD.length < 6) {
  console.error('Set CHAT_PASSWORD (min 6 chars) in .env or as an environment variable.');
  process.exit(1);
}
const IS_PROD = process.env.NODE_ENV === 'production';
const BACKUP_DIR = process.env.BACKUP_DIR || path.join(__dirname, 'backup');
const MAX_IMG_BYTES = 5 * 1024 * 1024;
const MAX_TEXT = 4000;
const SESSION_TTL = 12 * 60 * 60 * 1000;

fs.mkdirSync(BACKUP_DIR, { recursive: true });

// ---------- auth ----------
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest();
const PW_HASH = sha(PASSWORD);
const checkPassword = (input) => crypto.timingSafeEqual(sha(input), PW_HASH);

const sessions = new Map(); // token -> expiry
const attempts = new Map(); // ip -> { fails, lockedUntil }

function getCookie(header, name) {
  if (!header) return null;
  for (const part of header.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return v.join('=');
  }
  return null;
}
function isAuthed(req) {
  const token = getCookie(req.headers.cookie, 'sid');
  if (!token) return false;
  const exp = sessions.get(token);
  if (!exp) return false;
  if (exp < Date.now()) { sessions.delete(token); return false; }
  return true;
}

function clearSidCookie(res) {
  res.set('Set-Cookie', `sid=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${IS_PROD ? '; Secure' : ''}`);
}

function revokeSession(token) {
  if (token) sessions.delete(token);
}

function revokeAllSessions() {
  sessions.clear();
}

// ---------- live chat state (memory) + backup (disk) ----------
let chat = null; // { id, dir, log, clients: Map<ws, slot>, messages: [], images: Map<id,{file,mime}> }

function startChat() {
  const id = new Date().toISOString().replace(/[:.]/g, '-') + '-' + crypto.randomBytes(3).toString('hex');
  const dir = path.join(BACKUP_DIR, id);
  fs.mkdirSync(path.join(dir, 'images'), { recursive: true });
  chat = { id, dir, clients: new Map(), messages: [], images: new Map() };
  backup({ type: 'chat_started' });
}
function backup(entry) {
  if (!chat) return;
  fs.appendFile(path.join(chat.dir, 'chat.jsonl'), JSON.stringify({ t: new Date().toISOString(), ...entry }) + '\n', () => {});
}
function broadcast(obj) {
  const data = JSON.stringify(obj);
  for (const ws of chat.clients.keys()) if (ws.readyState === 1) ws.send(data);
}
function endChat(reason) {
  if (!chat) return;
  const finished = chat;
  chat = null; // live state is gone; backup stays on disk
  // Leaving ends the room for everyone — force password again on return
  revokeAllSessions();
  const data = JSON.stringify({ type: 'ended' });
  for (const ws of finished.clients.keys()) {
    try { if (ws.readyState === 1) ws.send(data); ws.close(4000, 'ended'); } catch {}
  }
  fs.appendFile(path.join(finished.dir, 'chat.jsonl'),
    JSON.stringify({ t: new Date().toISOString(), type: 'chat_ended', reason }) + '\n', () => {});
}

// ---------- http ----------
const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': 'no-store',
    'Content-Security-Policy':
      "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; script-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'",
  });
  next();
});

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'views', isAuthed(req) ? 'chat.html' : 'login.html'));
});

app.post('/login', express.json({ limit: '1kb' }), (req, res) => {
  const ip = req.ip;
  const rec = attempts.get(ip) || { fails: 0, lockedUntil: 0 };
  if (rec.lockedUntil > Date.now()) {
    return res.status(429).json({ error: 'Too many attempts. Try again in a minute.' });
  }
  const pw = req.body && typeof req.body.password === 'string' ? req.body.password : '';
  if (pw && checkPassword(pw)) {
    attempts.delete(ip);
    const token = crypto.randomBytes(32).toString('hex');
    sessions.set(token, Date.now() + SESSION_TTL);
    res.set('Set-Cookie',
      `sid=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_TTL / 1000}${IS_PROD ? '; Secure' : ''}`);
    return res.json({ ok: true });
  }
  rec.fails += 1;
  if (rec.fails >= 5) { rec.lockedUntil = Date.now() + 60_000; rec.fails = 0; }
  attempts.set(ip, rec);
  res.status(401).json({ error: 'Wrong password.' });
});

// Clear session so returning always requires the password again
app.post('/logout', (req, res) => {
  const token = getCookie(req.headers.cookie, 'sid');
  revokeSession(token);
  clearSidCookie(res);
  res.status(204).end();
});

// images of the live chat only, only for logged-in browsers
app.get('/img/:id', (req, res) => {
  if (!isAuthed(req) || !chat) return res.sendStatus(404);
  if (!/^[a-f0-9]{16}$/.test(req.params.id)) return res.sendStatus(404);
  const img = chat.images.get(req.params.id);
  if (!img) return res.sendStatus(404);
  res.type(img.mime).sendFile(img.file);
});

const server = http.createServer(app);

// ---------- websocket ----------
const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_IMG_BYTES * 1.5 });

server.on('upgrade', (req, socket, head) => {
  const origin = req.headers.origin;
  const originOk = origin && new URL(origin).host === req.headers.host;
  if (req.url !== '/ws' || !isAuthed(req) || !originOk) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    return socket.destroy();
  }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
});

wss.on('connection', (ws, req) => {
  ws.sessionToken = getCookie(req.headers.cookie, 'sid');
  if (!chat) startChat();
  if (chat.clients.size >= 2) {
    ws.keepSession = true; // room full — they can retry without retyping the password
    ws.send(JSON.stringify({ type: 'full' }));
    return ws.close(4001, 'full');
  }
  const taken = new Set(chat.clients.values());
  const slot = taken.has('A') ? 'B' : 'A';
  chat.clients.set(ws, slot);
  ws.isAlive = true;
  ws.isTyping = false;
  ws.on('pong', () => { ws.isAlive = true; });

  ws.send(JSON.stringify({ type: 'welcome', slot, history: chat.messages, peers: chat.clients.size }));
  broadcast({ type: 'presence', peers: chat.clients.size });
  backup({ type: 'joined', slot });

  ws.on('message', (raw) => {
    if (!chat || !chat.clients.has(ws)) return;
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    const from = chat.clients.get(ws);
    const ts = Date.now();

    if (msg.type === 'typing' && typeof msg.typing === 'boolean') {
      if (ws.isTyping === msg.typing) return;
      ws.isTyping = msg.typing;
      broadcast({ type: 'typing', from, typing: msg.typing });
    } else if (msg.type === 'text' && typeof msg.text === 'string') {
      const text = msg.text.slice(0, MAX_TEXT).trim();
      if (!text) return;
      const m = { type: 'text', from, text, ts };
      chat.messages.push(m);
      backup(m);
      broadcast(m);
    } else if (msg.type === 'image' && typeof msg.data === 'string') {
      const match = /^data:(image\/(png|jpeg|gif|webp));base64,([A-Za-z0-9+/=]+)$/.exec(msg.data);
      if (!match) return;
      const buf = Buffer.from(match[3], 'base64');
      if (buf.length > MAX_IMG_BYTES) return ws.send(JSON.stringify({ type: 'error', error: 'Image is over 5 MB.' }));
      const id = crypto.randomBytes(8).toString('hex');
      const file = path.join(chat.dir, 'images', `${id}.${match[2] === 'jpeg' ? 'jpg' : match[2]}`);
      fs.writeFileSync(file, buf);
      chat.images.set(id, { file, mime: match[1] });
      const m = { type: 'image', from, id, ts };
      chat.messages.push(m);
      backup({ ...m, file: path.basename(file) });
      broadcast(m);
    }
  });

  // either person leaving ends the chat for both; sessions are wiped so password is required again
  ws.on('close', () => {
    if (chat && chat.clients.has(ws)) endChat(`slot ${chat.clients.get(ws)} left`);
    else if (!ws.keepSession) revokeSession(ws.sessionToken);
  });
  ws.on('error', () => {});
});

// drop dead connections so a vanished tab ends the chat
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    ws.ping();
  }
  const now = Date.now();
  for (const [t, exp] of sessions) if (exp < now) sessions.delete(t);
}, 20_000);

server.listen(PORT, () => console.log(`thatchatapp on :${PORT}  backups -> ${BACKUP_DIR}`));
