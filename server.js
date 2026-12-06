#!/usr/bin/env node
'use strict';
/**
 * Local Jeopardy! server. Zero dependencies: needs only Node.js 18+.
 *
 *   node server.js            (or: npm start)
 *
 * Pages:
 *   /host      host console (laptop) - protected by the host PIN printed at startup
 *   /display   TV board (open on the machine plugged into the TV)
 *   /play      player buzzer (phones)
 *
 * Environment: PORT (default 3000), HOST_PIN (default: random, saved in data/host-pin.txt),
 *   PUBLIC_HOST / PUBLIC_PORT (address phones use to reach this machine; set these when running in
 *   Docker, where the server can't see the host's LAN IP. Default: detected IP and PORT)
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { Game, GameError } = require('./lib/game');
const archive = require('./lib/jarchive');
const { Leaderboard, normalizeUid } = require('./lib/leaderboard');

const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_HOST = (process.env.PUBLIC_HOST || '').trim();
const PUBLIC_PORT = Number(process.env.PUBLIC_PORT) || PORT;
const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const GAMES_DIR = path.join(ROOT, 'games');
const DATA_DIR = path.join(ROOT, 'data');
const SOUNDS_DIR = path.join(ROOT, 'sounds'); // your own sound files (see sounds/README.md)
const FONTS_DIR = path.join(ROOT, 'fonts'); // your own font files (see fonts/README.md)
const FONT_TYPES = { '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf', '.otf': 'font/otf' };
const SOUND_TYPES = { '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.wav': 'audio/wav', '.ogg': 'audio/ogg' };
const STATE_FILE = path.join(DATA_DIR, 'state.json');
fs.mkdirSync(GAMES_DIR, { recursive: true });
fs.mkdirSync(DATA_DIR, { recursive: true });

// ---------- host PIN ----------
function loadPin() {
  if (process.env.HOST_PIN) return String(process.env.HOST_PIN);
  const f = path.join(DATA_DIR, 'host-pin.txt');
  try { const p = fs.readFileSync(f, 'utf8').trim(); if (p) return p; } catch {}
  const p = String(crypto.randomInt(1000, 10000));
  fs.writeFileSync(f, p + '\n');
  return p;
}
const HOST_PIN = loadPin();

// ---------- LAN address ----------
function lanAddresses() {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family !== 'IPv4' && a.family !== 4) continue;
      if (a.internal) continue;
      out.push({ name, address: a.address });
    }
  }
  const score = (ip) => (ip.startsWith('192.168.') ? 0 : ip.startsWith('10.') ? 1 : /^172\.(1[6-9]|2\d|3[01])\./.test(ip) ? 2 : 3);
  return out.sort((a, b) => score(a.address) - score(b.address));
}

// ---------- games on disk ----------
function safeGameFile(file) {
  const base = path.basename(String(file || ''));
  if (!/^[\w.\-]+\.json$/.test(base)) throw new GameError('Invalid game file name.');
  return path.join(GAMES_DIR, base);
}

function readGame(file) {
  return JSON.parse(fs.readFileSync(safeGameFile(file), 'utf8'));
}

// Which games have been played: { "jarchive-7141.json": { playedAt: ISO date } }. Kept in data/played.json.
const PLAYED_FILE = path.join(DATA_DIR, 'played.json');
let played = {};
try { played = JSON.parse(fs.readFileSync(PLAYED_FILE, 'utf8')) || {}; } catch {}
function setPlayed(file, isPlayed) {
  const base = path.basename(safeGameFile(file));
  if (isPlayed) played[base] = { playedAt: new Date().toISOString() };
  else delete played[base];
  try { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(PLAYED_FILE, JSON.stringify(played, null, 2)); }
  catch (e) { console.error('Could not save played games:', e.message); }
}
function lastPlayedFile() {
  return Object.entries(played).sort((a, b) => String(b[1].playedAt).localeCompare(String(a[1].playedAt)))
    .map(([f]) => f).find((f) => fs.existsSync(path.join(GAMES_DIR, f))) || null;
}

function listLocalGames() {
  const out = [];
  for (const f of fs.readdirSync(GAMES_DIR)) {
    if (!f.endsWith('.json')) continue;
    try {
      const g = readGame(f);
      out.push({ file: f, ...archive.summarize(g), jarchiveId: g.jarchiveId || null, played: !!played[f], playedAt: played[f] ? played[f].playedAt : null });
    } catch (e) {
      out.push({ file: f, title: f, error: 'Could not read: ' + e.message });
    }
  }
  return out.sort((a, b) => String(b.airDate || '').localeCompare(String(a.airDate || '')) || a.file.localeCompare(b.file));
}

// ---------- game + persistence ----------
const game = new Game({ maxPlayers: Number(process.env.MAX_PLAYERS) || 3 });
// Wins and winnings per player id, kept in data/leaderboard.json.
const leaderboard = new Leaderboard(path.join(DATA_DIR, 'leaderboard.json'));
game.records = leaderboard;

try {
  const saved = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  let data = null;
  if (saved.gameFile) { try { data = readGame(saved.gameFile); } catch {} }
  game.restore(saved, data);
  console.log(`Restored saved game state (${saved.state?.phase || 'lobby'}).`);
} catch {}

let saveTimer = null;
function saveSoon() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    fs.writeFile(STATE_FILE + '.tmp', JSON.stringify(game.serialize()), (err) => {
      if (!err) fs.rename(STATE_FILE + '.tmp', STATE_FILE, () => {});
    });
  }, 400);
}

// ---------- server-sent events ----------
const clients = new Set(); // { res, role, token }

function slotOf(client) { return client.role === 'player' ? game.slotForToken(client.token) : -1; }

function send(client) {
  const v = game.view(client.role, slotOf(client));
  if (client.role === 'player' && v.me === undefined) v.kicked = !!client.token;
  client.res.write(`data: ${JSON.stringify(v)}\n\n`);
}

function broadcast(filter) {
  for (const c of clients) {
    if (filter && !filter(c)) continue;
    try { send(c); } catch {}
  }
}

function refreshConnected() {
  const set = new Set();
  for (const c of clients) if (c.role === 'player' && c.token) set.add(c.token);
  const before = [...game.connected].sort().join();
  game.connected = set;
  return before !== [...set].sort().join();
}

game.on('change', () => {
  broadcast(); saveSoon();
  // A game that reaches the final scores counts as played.
  if (game.s.phase === 'gameover' && game.gameFile && !played[game.gameFile]) setPlayed(game.gameFile, true);
});
game.on('host-change', () => { broadcast((c) => c.role === 'host'); saveSoon(); });

setInterval(() => { for (const c of clients) { try { c.res.write(': ping\n\n'); } catch {} } }, 15000);

// ---------- http helpers ----------
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
};

function json(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => { data += chunk; if (data.length > 1e6) { reject(new Error('Body too large')); req.destroy(); } });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch { reject(new GameError('Bad JSON')); } });
    req.on('error', reject);
  });
}

function serveStatic(res, file) {
  const full = path.join(PUBLIC_DIR, file);
  if (!full.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end(); }
  fs.readFile(full, (err, buf) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(full)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(buf);
  });
}

const PAGES = {
  '/': 'index.html',
  '/host': 'host.html',
  '/display': 'display.html', '/tv': 'display.html',
  '/play': 'play.html', '/join': 'play.html', '/p': 'play.html',
};

// ---------- API ----------
const archiveQueue = { busy: false };

async function hostAction(action, b) {
  switch (action) {
    case 'load': {
      const data = readGame(b.file);
      game.loadGame(data, path.basename(b.file));
      return {};
    }
    case 'start': game.start(); return {};
    case 'skipIntro': game.skipIntro(); return {};
    case 'newGame': game.newGame(); return {};
    case 'select': game.selectClue(b.col, b.row); return {};
    case 'arm': game.arm(); return {};
    case 'judge': game.judge(!!b.correct); return {};
    case 'reveal': game.reveal(); return {};
    case 'board': game.toBoard({ markUsed: b.markUsed !== false }); return {};
    case 'nextRound': game.nextRound(); return {};
    case 'finish': game.finish(); return {};
    case 'fmkDraw': game.fmkDraw(); return {};
    case 'fmkStartRound': game.fmkStartRound(); return {};
    case 'undo': game.undo(); return {};
    case 'control': game.setControl(b.slot); return {};
    case 'ddPlayer': game.setDDPlayer(b.slot); return {};
    case 'wager': game.submitWager(b.slot, b.amount, true); return {};
    case 'adjust': game.adjustScore(b.slot, b.delta); return {};
    case 'setScore': game.setScore(b.slot, b.score); return {};
    case 'rename': game.rename(b.slot, b.name); return {};
    case 'kick': game.kick(b.slot); return {};
    case 'clearSig': game.clearSig(b.slot); return {};
    case 'addPlayer': return game.join(b.name, null, undefined, { noPhone: true, uid: b.uid || undefined });
    case 'setUid': game.setUid(b.slot, b.uid); return {};
    case 'leaderboard': return { players: leaderboard.totals() };
    case 'settings': game.updateSettings(b || {}); return {};
    case 'buzz': return game.buzz(b.slot, b.armSeq, b.reaction); // Joy-Con / gamepad attached to the host laptop
    case 'finalShowClue': game.finalShowClue(); return {};
    case 'finalLock': game.finalLock(); return {};
    case 'finalShowAnswer': game.finalShowAnswer(b.slot); return {};
    case 'finalJudge': if (game.settings.hostless) game.selfJudge(b.slot, !!b.correct); else game.finalJudge(b.slot, !!b.correct); return {};
    case 'selfJudge': game.selfJudge(b.slot, !!b.correct); return {}; // hostless: on behalf of a player (Joy-Con on this laptop, or an override)
    case 'finalShowResponse': game.finalShowResponse(); return {};
    case 'games': return { games: listLocalGames(), lastPlayed: lastPlayedFile() };
    case 'markPlayed': setPlayed(b.file, !!b.played); return { games: listLocalGames(), lastPlayed: lastPlayedFile() };
    case 'downloadNext': {
      // The game that aired after b.file (default: the last game played, else the loaded game).
      const from = b.file || lastPlayedFile() || game.gameFile;
      if (!from) throw new GameError('Play a game first, or pick one to start from.');
      const src = readGame(from);
      if (archiveQueue.busy) throw new GameError('A download is already running. Try again in a moment.');
      archiveQueue.busy = true;
      try {
        const have = (id) => { try { return readGame(`jarchive-${id}.json`); } catch { return null; } };
        const r = await archive.findNextGame(src, GAMES_DIR, have).catch((e) => { throw new GameError(e.message); });
        const file = `${r.game.id}.json`;
        return { file, title: r.game.title, airDate: r.game.airDate, alreadyHad: r.alreadyHad, from, games: listLocalGames(), lastPlayed: lastPlayedFile() };
      } finally { archiveQueue.busy = false; }
    }
    case 'deleteGame': {
      const f = safeGameFile(b.file);
      if (path.basename(f) === game.gameFile) throw new GameError('That game is currently loaded.');
      fs.unlinkSync(f);
      return { games: listLocalGames() };
    }
    case 'archiveSeasons': return { seasons: await archive.listSeasons() };
    case 'archiveSeason': {
      const games = await archive.listSeasonGames(b.season);
      const have = new Set(listLocalGames().map((g) => g.file));
      return { games: games.map((g) => ({ ...g, downloaded: have.has(`jarchive-${g.id}.json`) })) };
    }
    case 'archiveDownload': {
      const ids = (Array.isArray(b.ids) ? b.ids : [b.id]).map((x) => parseInt(x, 10)).filter(Boolean).slice(0, 20);
      if (!ids.length) throw new GameError('Enter a J! Archive game id.');
      if (archiveQueue.busy) throw new GameError('A download is already running. Try again in a moment.');
      archiveQueue.busy = true;
      const results = [];
      try {
        for (let i = 0; i < ids.length; i++) {
          if (i) await archive.sleep(archive.POLITE_DELAY_MS);
          try { results.push({ ok: true, ...(await archive.downloadGame(ids[i], GAMES_DIR)) }); }
          catch (e) { results.push({ ok: false, id: ids[i], error: e.message }); }
        }
      } finally { archiveQueue.busy = false; }
      return { results, games: listLocalGames() };
    }
    default: throw new GameError(`Unknown action "${action}".`);
  }
}

async function handleApi(req, res, url) {
  const parts = url.pathname.split('/').filter(Boolean); // ['api', ...]
  const b = req.method === 'POST' ? await readBody(req) : Object.fromEntries(url.searchParams);

  if (parts[1] === 'info') {
    return json(res, 200, { joinUrl: game.joinUrl, addresses: lanAddresses().map((a) => a.address), port: PORT });
  }

  if (parts[1] === 'host') {
    const pin = req.headers['x-host-pin'] || b.pin;
    if (String(pin) !== HOST_PIN) return json(res, 401, { error: 'Wrong host PIN. It is printed in the server window.' });
    if (parts[2] === 'check') return json(res, 200, { ok: true });
    const result = await hostAction(parts[2], b);
    return json(res, 200, { ok: true, ...result });
  }

  if (parts[1] === 'join' && req.method === 'POST') {
    // Phones join with a drawn name only; typed names come from the host console (players without a phone).
    // New players also give a player id, which their leaderboard record follows.
    if (game.slotForToken(b.token) < 0 && !normalizeUid(b.uid)) throw new GameError('Type a player ID for the leaderboard (letters and numbers).');
    return json(res, 200, game.join('', b.token, b.sig || undefined, { uid: b.uid }));
  }

  if (parts[1] === 'player') {
    const slot = game.slotForToken(b.token);
    if (slot < 0) return json(res, 403, { error: 'You are not in the game. Join again.', kicked: true });
    switch (parts[2]) {
      case 'buzz': return json(res, 200, game.buzz(slot, b.armSeq, b.reaction));
      case 'wager': game.submitWager(slot, b.amount); return json(res, 200, { ok: true });
      case 'final-answer': game.submitFinalAnswer(slot, b.text); return json(res, 200, { ok: true });
      case 'select': game.playerSelect(slot, b.col, b.row); return json(res, 200, { ok: true });
      case 'start': game.playerStart(); return json(res, 200, { ok: true });
      case 'fmk': game.submitFmk(slot, b.names); return json(res, 200, { ok: true });
      case 'next-round': game.playerNextRound(slot); return json(res, 200, { ok: true });
      case 'fmk-next': game.playerFmkNext(slot); return json(res, 200, { ok: true });
      case 'judge': game.selfJudge(slot, !!b.correct); return json(res, 200, { ok: true });
      case 'final-drawing': game.submitFinalDrawing(slot, b.drawing || null); return json(res, 200, { ok: true });
      case 'profile':
        if (!b.sig) throw new GameError('Draw your name first.');
        game.join('', b.token, b.sig); return json(res, 200, { ok: true });
      case 'leave': game.kick(slot); return json(res, 200, { ok: true });
    }
  }
  return json(res, 404, { error: 'Not found' });
}

// Drawn names are served as images (cached by version) so they aren't resent with every update.
function serveSig(res, slot) {
  const sig = game.sigs[slot];
  if (!sig || !game.s.players[slot]?.token) { res.writeHead(404); return res.end(); }
  const buf = Buffer.from(sig.data.slice(sig.data.indexOf(',') + 1), 'base64');
  res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': buf.length, 'Cache-Control': 'public, max-age=31536000, immutable' });
  res.end(buf);
}

// Drawn Final Jeopardy! responses: the host (with its PIN) sees them live; the TV and phones only once shown.
function serveFinalDrawing(res, slot, url) {
  const d = game.finalDrawingFor(slot, url.searchParams.get('pin') === HOST_PIN);
  if (!d) { res.writeHead(404); return res.end(); }
  const buf = Buffer.from(d.data.slice(d.data.indexOf(',') + 1), 'base64');
  res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': buf.length, 'Cache-Control': 'private, max-age=31536000, immutable' });
  res.end(buf);
}

// Font files in fonts/ become CSS fonts the pages use:
//   a name containing "parody" (Gyparody / Geoparody) or starting with "board" -> the board font (categories, $ values, names)
//   a name containing "korinna" or starting with "clue"                      -> the clue font
// Names with heavy/bold/black/hv/bd get weight 700, others 400.
function fontsCss(res) {
  fs.readdir(FONTS_DIR, (err, names) => {
    const rules = [];
    for (const n of err ? [] : names.sort()) {
      const ext = path.extname(n).toLowerCase();
      if (!FONT_TYPES[ext]) continue;
      const base = path.basename(n, ext).toLowerCase();
      const family = /parody/.test(base) || base.startsWith('board') ? 'Board Font' : /korinna/.test(base) || base.startsWith('clue') ? 'Clue Font' : null;
      if (!family) continue;
      const weight = /heavy|bold|black|(^|[^a-z])(hv|bd)([^a-z]|$)/.test(base) ? 700 : 400;
      const fmt = { '.woff2': 'woff2', '.woff': 'woff', '.ttf': 'truetype', '.otf': 'opentype' }[ext];
      rules.push(`@font-face { font-family: '${family}'; src: url('/fonts/${encodeURIComponent(n)}') format('${fmt}'); font-weight: ${weight}; font-display: swap; }`);
    }
    // If only one weight was supplied, use it for bold text too.
    for (const fam of ['Board Font', 'Clue Font']) {
      const mine = rules.filter((r) => r.includes(`'${fam}'`));
      if (mine.length === 1 && /font-weight: 400/.test(mine[0])) rules.push(mine[0].replace('font-weight: 400', 'font-weight: 700'));
    }
    const body = `/* Generated from the fonts folder (${rules.length} rule${rules.length === 1 ? '' : 's'}) */\n${rules.join('\n')}\n`;
    res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8', 'Cache-Control': 'no-cache' });
    res.end(body);
  });
}

function serveFont(res, name) {
  const ext = path.extname(name).toLowerCase();
  if (!FONT_TYPES[ext] || !/^[\w .()-]+\.[a-z0-9]+$/i.test(name)) { res.writeHead(404); return res.end(); }
  fs.readFile(path.join(FONTS_DIR, name), (err, buf) => {
    if (err) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'Content-Type': FONT_TYPES[ext], 'Content-Length': buf.length, 'Cache-Control': 'no-cache' });
    res.end(buf);
  });
}

// The game only plays intro music (and offers Skip intro) when there's a sounds/intro file.
game.introAvailable = () => {
  try { return fs.readdirSync(SOUNDS_DIR).some((n) => path.basename(n, path.extname(n)).toLowerCase() === 'intro' && SOUND_TYPES[path.extname(n).toLowerCase()]); }
  catch { return false; }
};

// Lists the sound files in sounds/ as { name: url }, e.g. { 'daily-double': '/sounds/daily-double.mp3' }.
function listSounds(res) {
  fs.readdir(SOUNDS_DIR, (err, names) => {
    const files = {};
    for (const n of err ? [] : names.sort()) {
      const ext = path.extname(n).toLowerCase();
      const base = path.basename(n, path.extname(n)).toLowerCase();
      if (SOUND_TYPES[ext] && /^[\w-]+$/.test(base) && !files[base]) files[base] = '/sounds/' + encodeURIComponent(n);
    }
    json(res, 200, { files });
  });
}

function serveSound(res, name) {
  const ext = path.extname(name).toLowerCase();
  if (!SOUND_TYPES[ext] || !/^[\w-]+\.[a-z0-9]+$/i.test(name)) { res.writeHead(404); return res.end(); }
  fs.readFile(path.join(SOUNDS_DIR, name), (err, buf) => {
    if (err) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'Content-Type': SOUND_TYPES[ext], 'Content-Length': buf.length, 'Cache-Control': 'no-cache' });
    res.end(buf);
  });
}

function handleEvents(req, res, url) {
  const role = url.searchParams.get('role');
  if (!['host', 'display', 'player'].includes(role)) { res.writeHead(400); return res.end(); }
  if (role === 'host' && url.searchParams.get('pin') !== HOST_PIN) { res.writeHead(401); return res.end(); }
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.socket.setNoDelay(true);
  res.socket.setKeepAlive(true);
  res.write('retry: 1000\n\n');
  const client = { res, role, token: url.searchParams.get('token') || null };
  clients.add(client);
  if (refreshConnected()) broadcast(); else send(client);
  req.on('close', () => {
    clients.delete(client);
    if (refreshConnected()) broadcast();
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (url.pathname === '/events') return handleEvents(req, res, url);
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    const sigM = url.pathname.match(/^\/sig\/(\d+)$/);
    if (sigM) return serveSig(res, Number(sigM[1]));
    if (url.pathname === '/sounds') return listSounds(res);
    if (url.pathname === '/fonts.css') return fontsCss(res);
    const fontM = url.pathname.match(/^\/fonts\/([^/]+)$/);
    if (fontM) return serveFont(res, decodeURIComponent(fontM[1]));
    const sndM = url.pathname.match(/^\/sounds\/([^/]+)$/);
    if (sndM) return serveSound(res, decodeURIComponent(sndM[1]));
    const fdM = url.pathname.match(/^\/final-drawing\/(\d+)$/);
    if (fdM) return serveFinalDrawing(res, Number(fdM[1]), url);
    if (PAGES[url.pathname]) return serveStatic(res, PAGES[url.pathname]);
    if (req.method === 'GET' && /^\/[\w\-]+\.(js|css|png|svg|ico|webmanifest)$/.test(url.pathname)) return serveStatic(res, url.pathname.slice(1));
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
  } catch (err) {
    const expected = err instanceof GameError;
    if (!expected) console.error(err);
    if (!res.headersSent) json(res, expected ? 400 : 500, { error: err.message || 'Server error' });
  }
});

server.listen(PORT, '0.0.0.0', () => {
  const addrs = lanAddresses();
  const ip = PUBLIC_HOST || addrs[0]?.address || 'localhost';
  const port = PUBLIC_HOST ? PUBLIC_PORT : PORT;
  game.joinUrl = `http://${ip}:${port}/play`;
  const line = '─'.repeat(58);
  console.log(`\n${line}\n  JEOPARDY! is running\n${line}`);
  console.log(`  Host console : http://localhost:${PORT}/host`);
  console.log(`  Host PIN     : ${HOST_PIN}`);
  console.log(`  TV display   : http://${ip}:${port}/display`);
  console.log(`  Players join : ${game.joinUrl}`);
  if (!PUBLIC_HOST && addrs.length > 1) console.log(`  Other addresses: ${addrs.slice(1).map((a) => `${a.address} (${a.name})`).join(', ')}`);
  console.log(`${line}\n  Games folder : ${GAMES_DIR}\n  Press Ctrl+C to stop.\n`);
});
