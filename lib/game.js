'use strict';
/**
 * Game state machine. Pure logic + timers; the server wires it to HTTP.
 *
 * Phases:
 *   lobby          players join, host picks a game
 *   board          board is shown, host picks the clue the player in control calls
 *   dd_wager       Daily Double found; waiting for the wager
 *   fmk_names      optional, right after the start: players send in names on their phones for the
 *                  Fuck, Marry, Kill break (kept hidden), then the Jeopardy! round begins
 *   fmk            the break before Double Jeopardy!: three of those names are drawn at random for the TV
 *   clue           clue on screen; host opens buzzers, judges responses, reveals
 *   final_category Final Jeopardy! category shown; eligible players wager
 *   final_clue     clue shown; players draw (or type) responses on their phones (timed)
 *   final_judging  host reveals and judges each response
 *   gameover
 */

const EventEmitter = require('events');
const crypto = require('crypto');
const { normalizeUid } = require('./leaderboard');

const DEFAULT_SETTINGS = {
  maxPlayers: 3,
  buzzWindowMs: 5000,      // how long buzzers stay open with nobody ringing in
  answerWindowMs: 5000,    // visual countdown after someone rings in
  earlyLockoutMs: 250,     // penalty for ringing in before buzzers open
  buzzCollectMs: 150,      // after the first buzz arrives, wait this long for faster (latency-compensated) buzzes
  finalAnswerMs: 30000,    // Final Jeopardy! think time
  autoRearm: true,         // reopen buzzers automatically after a wrong answer
  casualFinal: true,       // everyone plays Final Jeopardy! (negative -x may wager up to x-1; $0 wagers nothing but still answers)
  easyHost: false,         // Easy Host Mode: buzzers open as soon as a clue appears; ring-in time includes time to read the clue
  drawFinal: true,         // players draw Final Jeopardy! responses with a finger (off: they type them)
  hostless: false,         // Hostless mode: players pick clues, reveal the response and judge themselves
  hostlessHideResponse: true, // Hostless: only the answerer sees the response until someone is right or everyone has tried
  readableText: false,     // Accessibility: show clues and responses as written (no all caps)
  fmkBreak: false,         // Fuck, Marry, Kill break between Jeopardy! and Double Jeopardy!
};

const MAX_SIG_BYTES = 400000; // drawn-name images (base64 PNG data URL)
const MAX_DRAWING_BYTES = 900000; // drawn Final Jeopardy! responses

const ROUND_BASE = { J: 200, DJ: 400 };
const ROUND_ORDER = ['J', 'DJ', 'FJ'];
const ROUND_NAMES = { J: 'Jeopardy!', DJ: 'Double Jeopardy!', FJ: 'Final Jeopardy!' };
const MAX_UNDO = 50;
const MAX_SEATS = 8;
// Hostless mode pauses (ms) so everyone can see what happened before the game moves on.
const HOSTLESS_DELAYS = { board: 4000, nobody: 5000, round: 3000, fjClue: 2500, fjNext: 3500, fjEnd: 12000, judge: 500, fmkMin: 3000 };
// judge: right/wrong only counts this long after the response appears (stops accidental taps)
const DOUBLE_TAP_MS = 700; // ignore a second press this soon after ringing in (accidental double tap)
const FMK_PICKS = 3;          // names drawn for Fuck, Marry, Kill
const FMK_NAME_MAX = 40;

const clone = (x) => JSON.parse(JSON.stringify(x));
const emptyPlayer = () => ({ name: null, token: null, score: 0 });

class GameError extends Error {}
const fail = (msg) => { throw new GameError(msg); };

class Game extends EventEmitter {
  constructor(settings = {}) {
    super();
    this.settings = { ...DEFAULT_SETTINGS, ...settings };
    this.data = null;           // loaded game JSON
    this.gameFile = null;
    this.joinUrl = null;
    this.connected = new Set(); // tokens with a live connection
    this.armSeq = 0;
    this.fxSeq = 0;
    this.lockUntil = {};        // slot -> ms timestamp (early-buzz lockout)
    this.pending = [];          // buzzes collected during buzzCollectMs
    this.timers = {};
    this.delays = { ...HOSTLESS_DELAYS };
    this.undoStack = [];
    this.sigs = {};             // slot -> { data, w, h, v } drawn names (kept out of undo history)
    this.sigSeq = 0;
    this.finalDrawings = {};    // slot -> { data, w, h, v } drawn Final Jeopardy! responses (kept out of undo history)
    this.drawSeq = 0;
    // Leaderboard hooks, set by the server: record(gameId, result) / unrecord(gameId) / stats(uid) / lastChampions()
    this.records = null;
    this.s = this.freshState(Array.from({ length: this.settings.maxPlayers }, emptyPlayer));
  }

  freshState(players) {
    return {
      phase: 'lobby',
      round: null,
      used: {},
      players,
      control: null,
      clue: null,
      final: null,
      fx: { seq: this.fxSeq, type: null },
    };
  }

  // ---------- helpers ----------
  changed() { this.emit('change'); }
  fx(type) { this.s.fx = { seq: ++this.fxSeq, type }; }
  snapshot() {
    this.undoStack.push(clone(this.s));
    if (this.undoStack.length > MAX_UNDO) this.undoStack.shift();
  }
  // Run fn after ms (hostless auto-advance). If the game has moved on and fn fails, ignore it.
  later(name, ms, fn) {
    this.clearTimer(name);
    this.timers[name] = setTimeout(() => { delete this.timers[name]; try { fn(); } catch (e) { if (!(e instanceof GameError)) throw e; } }, ms);
  }
  clearTimer(name) { if (this.timers[name]) { clearTimeout(this.timers[name]); delete this.timers[name]; } }
  clearAllTimers() { for (const k of Object.keys(this.timers)) this.clearTimer(k); this.pending = []; }
  joinedSlots() { return this.s.players.map((p, i) => (p.token ? i : -1)).filter((i) => i >= 0); }
  checkSlot(slot) {
    slot = Number(slot);
    if (!Number.isInteger(slot) || slot < 0 || slot >= this.s.players.length) fail('Unknown player.');
    return slot;
  }
  roundData(round = this.s.round) { return this.data?.rounds?.[round] || null; }

  rowValues(round = this.s.round) {
    const r = this.roundData(round);
    const base = ROUND_BASE[round] || 200;
    return [0, 1, 2, 3, 4].map((row) => {
      const counts = {};
      if (r?.clues) for (const col of r.clues) {
        const c = col?.[row];
        if (c && !c.dd && c.value) counts[c.value] = (counts[c.value] || 0) + 1;
      }
      let best = null;
      for (const [v, n] of Object.entries(counts)) if (best === null || n > counts[best]) best = v;
      return best ? Number(best) : base * (row + 1);
    });
  }
  roundMax(round = this.s.round) { return Math.max(...this.rowValues(round)); }

  roundRemaining(round = this.s.round) {
    const r = this.roundData(round);
    if (!r?.clues) return 0;
    let n = 0;
    r.clues.forEach((col, c) => col.forEach((cl, row) => { if (cl && !this.s.used[`${round}:${c}:${row}`]) n++; }));
    return n;
  }

  availableRounds() { return ROUND_ORDER.filter((r) => this.data?.rounds?.[r]); }

  // ---------- players ----------
  /**
   * Join (or update your profile if token matches).
   * sig: optional drawn name { data: 'data:image/png;base64,...', w, h }, or null to remove it.
   * noPhone: added from the host console for someone playing with only a controller.
   * uid: player id for the leaderboard (stays the same when the name is redrawn).
   */
  join(name, token, sig, { noPhone = false, uid } = {}) {
    name = String(name || '').trim().replace(/\s+/g, ' ').slice(0, 16);
    if (sig !== undefined && sig !== null) sig = this.checkSig(sig);
    if (token) {
      const idx = this.s.players.findIndex((p) => p.token === token);
      if (idx >= 0) {
        if (sig !== undefined) this.applySig(idx, sig);
        if (name) this.s.players[idx].name = name;
        this.changed();
        return { token, slot: idx };
      }
    }
    if (!name && !sig) fail('Draw your name first.');
    uid = this.checkUid(uid);
    const idx = this.s.players.findIndex((p) => !p.token);
    if (idx < 0) fail(`The game is full (${this.s.players.length} players).`);
    const newToken = require('crypto').randomBytes(12).toString('hex');
    this.s.players[idx] = { name: name || `Player ${idx + 1}`, token: newToken, score: 0 };
    if (noPhone) this.s.players[idx].noPhone = true;
    if (uid) this.s.players[idx].uid = uid;
    this.applySig(idx, sig || null);
    this.changed();
    return { token: newToken, slot: idx };
  }

  /** Normalize a player id and make sure nobody else in the game is using it. '' means none. */
  checkUid(uid, exceptSlot = -1) {
    if (uid === undefined || uid === null || uid === '') return '';
    const id = normalizeUid(uid);
    if (!id) fail('Player IDs use letters, numbers, - and _.');
    const other = this.s.players.findIndex((p, i) => i !== exceptSlot && p.token && p.uid === id);
    if (other >= 0) fail(`Player ID "${id}" is already in this game.`);
    return id;
  }

  /** Host: set or clear a player's leaderboard id. */
  setUid(slot, uid) {
    slot = this.checkSlot(slot);
    if (!this.s.players[slot].token) fail('Nobody is in that seat.');
    const id = this.checkUid(uid, slot);
    if (id) this.s.players[slot].uid = id;
    else delete this.s.players[slot].uid;
    this.changed();
  }

  checkSig(sig, maxBytes = MAX_SIG_BYTES) {
    const data = String(sig && sig.data || '');
    if (!/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(data)) fail('That drawing could not be read. Try again.');
    if (data.length > maxBytes) fail('That drawing is too large. Try a simpler one.');
    const w = Math.round(Number(sig.w)), h = Math.round(Number(sig.h));
    if (!(w > 0 && h > 0 && w <= 4000 && h <= 4000)) fail('That drawing could not be read. Try again.');
    return { data, w, h };
  }

  applySig(slot, sig) {
    if (sig) this.sigs[slot] = { ...sig, v: ++this.sigSeq };
    else delete this.sigs[slot];
  }

  clearSig(slot) {
    slot = this.checkSlot(slot);
    delete this.sigs[slot];
    this.changed();
  }

  slotForToken(token) {
    if (!token) return -1;
    return this.s.players.findIndex((p) => p.token === token);
  }

  kick(slot) {
    slot = this.checkSlot(slot);
    this.s.players[slot] = emptyPlayer();
    delete this.sigs[slot];
    if (this.s.control === slot) this.s.control = null;
    this.changed();
  }

  rename(slot, name) {
    slot = this.checkSlot(slot);
    name = String(name || '').trim().slice(0, 16);
    if (!name) fail('Name cannot be empty.');
    this.s.players[slot].name = name;
    this.changed();
  }

  setScore(slot, score) {
    slot = this.checkSlot(slot);
    score = Math.round(Number(score));
    if (!Number.isFinite(score)) fail('Score must be a number.');
    this.snapshot();
    this.s.players[slot].score = score;
    this.changed();
  }

  adjustScore(slot, delta) {
    slot = this.checkSlot(slot);
    delta = Math.round(Number(delta));
    if (!Number.isFinite(delta)) fail('Amount must be a number.');
    this.snapshot();
    this.s.players[slot].score += delta;
    this.changed();
  }

  setControl(slot) {
    if (slot === null || slot === '' || slot === undefined) { this.s.control = null; this.changed(); return; }
    slot = this.checkSlot(slot);
    this.s.control = slot;
    if (this.s.phase === 'dd_wager' && this.s.clue && this.s.clue.wager == null) this.s.clue.ddPlayer = slot;
    this.changed();
  }

  setDDPlayer(slot) {
    slot = this.checkSlot(slot);
    if (this.s.phase !== 'dd_wager') fail('No Daily Double in progress.');
    this.s.clue.ddPlayer = slot;
    this.changed();
  }

  updateSettings(patch) {
    const limits = {
      buzzWindowMs: [1000, 60000], answerWindowMs: [0, 60000], earlyLockoutMs: [0, 2000],
      buzzCollectMs: [0, 1000], finalAnswerMs: [5000, 300000],
    };
    for (const [k, [lo, hi]] of Object.entries(limits)) {
      if (patch[k] !== undefined) {
        const v = Math.round(Number(patch[k]));
        if (!Number.isFinite(v) || v < lo || v > hi) fail(`${k} must be between ${lo} and ${hi}.`);
        this.settings[k] = v;
      }
    }
    if (patch.autoRearm !== undefined) this.settings.autoRearm = !!patch.autoRearm;
    if (patch.casualFinal !== undefined) this.settings.casualFinal = !!patch.casualFinal;
    if (patch.easyHost !== undefined) this.settings.easyHost = !!patch.easyHost;
    if (patch.drawFinal !== undefined) this.settings.drawFinal = !!patch.drawFinal;
    if (patch.hostless !== undefined) this.settings.hostless = !!patch.hostless;
    if (patch.hostlessHideResponse !== undefined) this.settings.hostlessHideResponse = !!patch.hostlessHideResponse;
    if (patch.readableText !== undefined) this.settings.readableText = !!patch.readableText;
    if (patch.fmkBreak !== undefined) this.settings.fmkBreak = !!patch.fmkBreak;
    if (patch.maxPlayers !== undefined) this.setMaxPlayers(patch.maxPlayers);
    this.changed();
  }

  /** Change the number of podiums. Seats can only be removed if nobody is sitting in them. */
  setMaxPlayers(n) {
    n = Math.round(Number(n));
    if (!Number.isFinite(n) || n < 1 || n > MAX_SEATS) fail(`Max players must be between 1 and ${MAX_SEATS}.`);
    const players = this.s.players;
    if (n < players.length) {
      const taken = players.slice(n).map((p, i) => (p.token ? `${p.name || 'Player ' + (n + i + 1)} (seat ${n + i + 1})` : null)).filter(Boolean);
      if (taken.length) fail(`Can't go down to ${n} players: ${taken.join(', ')} ${taken.length > 1 ? 'are' : 'is'} still in the game. Remove them first.`);
      players.length = n;
      for (const slot of Object.keys(this.lockUntil)) if (Number(slot) >= n) delete this.lockUntil[slot];
      if (this.s.control !== null && this.s.control >= n) this.s.control = null;
    }
    while (players.length < n) players.push(emptyPlayer());
    this.settings.maxPlayers = n;
  }

  // ---------- game lifecycle ----------
  loadGame(data, file) {
    if (!data?.rounds || (!data.rounds.J && !data.rounds.DJ)) fail('That game file has no playable rounds.');
    this.clearAllTimers();
    this.data = data;
    this.gameFile = file || null;
    this.undoStack = [];
    const players = this.s.players.map((p) => ({ ...p, score: 0 }));
    this.s = this.freshState(players);
    this.changed();
  }

  newGame() {
    // Back to the lobby with the same players and game, scores reset.
    this.clearAllTimers();
    this.undoStack = [];
    this.s = this.freshState(this.s.players.map((p) => ({ ...p, score: 0 })));
    this.changed();
  }

  start() {
    if (!this.data) fail('Load a game first.');
    if (this.s.round) fail('The game has already started.');
    const joined = this.joinedSlots();
    this.nextRound();
    this.s.gameId = crypto.randomBytes(8).toString('hex');
    // Last game's champion, if they're playing, picks the first clue. Otherwise someone at random.
    const champs = this.records ? this.records.lastChampions() : [];
    const returning = joined.filter((i) => this.s.players[i].uid && champs.includes(this.s.players[i].uid));
    const pool = returning.length ? returning : joined;
    if (pool.length) this.s.control = pool[Math.floor(Math.random() * pool.length)];
    this.s.returningChamp = returning.length ? this.s.control : null;
    // Fuck, Marry, Kill: ask for names now, so they've been forgotten by the time they're drawn after the round.
    // Players without a phone (controller only) can't send names, so they aren't asked.
    const withPhones = joined.filter((i) => !this.s.players[i].noPhone);
    if (this.settings.fmkBreak && withPhones.length) {
      this.s.fmk = { per: Math.ceil(FMK_PICKS / withPhones.length), who: withPhones, subs: {}, picks: null };
      this.s.phase = 'fmk_names';
    }
    // Intro music (only if there's a sounds/intro file). Plays on the TV until the host skips it or picks a clue.
    if (this.introAvailable && this.introAvailable()) {
      this.s.intro = true;
      this.fx('intro');
    }
    this.changed();
  }

  skipIntro() {
    if (!this.s.intro) return;
    this.s.intro = false;
    this.changed();
  }

  nextRound() {
    if (!this.data) fail('Load a game first.');
    if (this.s.phase === 'fmk_names') fail('Collect the names first, or start the round without waiting.');
    this.snapshot();
    this.clearAllTimers();
    const avail = this.availableRounds();
    const curIdx = this.s.round ? ROUND_ORDER.indexOf(this.s.round) : -1;
    const next = avail.find((r) => ROUND_ORDER.indexOf(r) > curIdx);
    this.s.clue = null;
    if (this.s.phase === 'fmk') {
      this.s.fmk = null;
      this.s.fmkDone = true;
    } else if (next === 'DJ' && this.settings.fmkBreak && !this.s.fmkDone && this.s.fmk && Object.keys(this.s.fmk.subs).length) {
      this.s.phase = 'fmk';
      this.fmkDraw();
      return;
    }
    if (!next) { this.finish(true); return; }
    this.s.round = next;
    if (next === 'FJ') {
      const fj = this.data.rounds.FJ;
      const casual = !!this.settings.casualFinal;
      this.finalDrawings = {};
      const eligible = this.joinedSlots().filter((i) => casual || this.s.players[i].score > 0);
      this.s.final = {
        casual,
        draw: !!this.settings.drawFinal, // fixed for this Final Jeopardy!, like casual rules
        drawV: {},                       // slot -> version of that player's drawn response
        category: fj.category, comment: fj.comment || '', text: fj.text, response: fj.response, media: fj.media || [],
        eligible, wagers: {}, answers: {}, shown: {}, judged: {}, answerEnds: null, responseShown: false,
      };
      this.s.phase = 'final_category';
      this.fx('final');
      this.maybeAutoFinalClue();
    } else {
      this.s.phase = 'board';
      if (next === 'DJ') {
        // Player with the lowest score picks first in Double Jeopardy!
        const joined = this.joinedSlots();
        if (joined.length) this.s.control = joined.reduce((a, b) => (this.s.players[b].score < this.s.players[a].score ? b : a));
      }
      this.fx('round');
    }
    this.changed();
  }

  // ---------- Fuck, Marry, Kill break ----------
  // Each player sends in enough names that there are at least three: 1 player 3, 2 players 2 each, 3+ players 1 each.
  // Names are collected at the start (fmk_names) and drawn at the break before Double Jeopardy! (fmk).

  fmkWaitingOn() {
    const f = this.s.fmk;
    return f.who.filter((i) => this.s.players[i]?.token && !f.subs[i]);
  }

  submitFmk(slot, names) {
    slot = this.checkSlot(slot);
    const f = this.s.fmk;
    if (this.s.phase !== 'fmk_names' || !f) fail('Not taking names right now.');
    if (!f.who.includes(slot)) fail('You joined after names were asked for. Sit this one out.');
    names = (Array.isArray(names) ? names : [names]).map((n) => String(n || '').trim().replace(/\s+/g, ' ').slice(0, FMK_NAME_MAX));
    if (names.length !== f.per || names.some((n) => !n)) fail(f.per === 1 ? 'Type a name.' : `Type ${f.per} names.`);
    f.subs[slot] = names;
    if (!this.fmkWaitingOn().length) this.fmkStartRound();
    else this.changed();
  }

  /** Done collecting names (everyone's in, or the host/a player doesn't want to wait): on to the Jeopardy! board. */
  fmkStartRound() {
    if (this.s.phase !== 'fmk_names') fail('Not collecting names right now.');
    this.s.phase = 'board';
    this.fx('round');
    this.changed();
  }

  /** Draw three names at random (different ones where possible). Also used to redraw. */
  fmkDraw() {
    const f = this.s.fmk;
    if (this.s.phase !== 'fmk' || !f) fail('Not in the Fuck, Marry, Kill break.');
    const pool = Object.values(f.subs).flat();
    if (!pool.length) fail('Nobody has sent in a name yet.');
    for (let i = pool.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [pool[i], pool[j]] = [pool[j], pool[i]]; }
    const picks = [], seen = new Set();
    for (const n of pool) if (picks.length < FMK_PICKS && !seen.has(n.toLowerCase())) { seen.add(n.toLowerCase()); picks.push(n); }
    for (const n of pool) if (picks.length < FMK_PICKS && !picks.includes(n)) picks.push(n);
    while (picks.length < FMK_PICKS) picks.push(pool[picks.length % pool.length]);
    f.picks = picks;
    f.drawnAt = Date.now();
    this.fx('dd');
    this.changed();
  }

  /** Hostless: a player moves things along from their phone (start without waiting for names, or on to Double Jeopardy!). */
  playerFmkNext(slot) {
    this.checkSlot(slot);
    if (!this.settings.hostless) fail('The host moves the game on.');
    if (this.s.phase === 'fmk_names') return this.fmkStartRound();
    if (this.s.phase !== 'fmk' || !this.s.fmk) fail('Not in the Fuck, Marry, Kill break.');
    // Stops a stray tap from skipping straight past the names.
    if (Date.now() - (this.s.fmk.drawnAt || 0) < this.delays.fmkMin) fail('Give everyone a moment with these names first.');
    this.nextRound();
  }

  // ---------- clues ----------
  selectClue(col, row) {
    if (this.s.phase !== 'board') fail('Go back to the board first.');
    col = Number(col); row = Number(row);
    const round = this.s.round;
    const r = this.roundData(round);
    const cl = r?.clues?.[col]?.[row];
    if (!cl) fail('There is no clue in that spot.');
    if (this.s.used[`${round}:${col}:${row}`]) fail('That clue has already been played.');
    this.snapshot();
    this.clearAllTimers();
    this.s.intro = false;
    this.s.clue = {
      round, col, row,
      category: r.categories[col]?.name || '',
      categoryComment: r.categories[col]?.comment || '',
      text: cl.text,
      response: cl.response,
      media: cl.media || [],
      value: cl.dd ? null : (cl.value || this.rowValues(round)[row]),
      boardValue: this.rowValues(round)[row],
      dd: !!cl.dd,
      revealed: false,
      tried: [],
      buzzer: null,
      armed: false,
      armSeq: 0,
      windowEnds: null,
      timeUp: false,
      answerEnds: null,
      wager: null,
      ddPlayer: null,
      log: [],
    };
    if (cl.dd) {
      this.s.clue.ddPlayer = this.s.control;
      this.s.phase = 'dd_wager';
      this.fx('dd');
    } else {
      this.s.phase = 'clue';
      this.fx('clue');
      if (this.settings.easyHost || this.settings.hostless) {
        // Easy Host Mode: open the buzzers right away. Players read the clue themselves, so the
        // ring-in time is extended by a rough reading time for this clue.
        this.arm({ snapshot: false, extraMs: this.readingTimeMs(cl.text) });
        return;
      }
    }
    this.changed();
  }

  /** Rough time to read a clue (about 2.5 words a second), between 2 and 15 seconds. */
  readingTimeMs(text) {
    const words = String(text || '').split(/\s+/).filter(Boolean).length;
    return Math.min(15000, Math.max(2000, words * 400));
  }

  ddMaxWager(slot) {
    const score = this.s.players[slot]?.score || 0;
    return Math.max(score, this.roundMax());
  }

  submitWager(slot, amount, byHost = false) {
    slot = this.checkSlot(slot);
    amount = Math.round(Number(amount));
    if (!Number.isFinite(amount)) fail('Wager must be a number.');

    if (this.s.phase === 'dd_wager') {
      const c = this.s.clue;
      if (byHost) c.ddPlayer = slot;
      else if (c.ddPlayer !== slot) fail('It is not your Daily Double.');
      if (c.ddPlayer === null || c.ddPlayer === undefined) fail('Choose which player found the Daily Double.');
      const max = this.ddMaxWager(slot);
      const min = Math.min(5, max);
      if (amount < min || amount > max) fail(`Wager must be between $${min} and $${max.toLocaleString('en-US')}.`);
      this.snapshot();
      c.wager = amount;
      c.value = amount;
      c.buzzer = slot;
      c.buzzAt = Date.now();
      c.answerEnds = null;
      this.s.control = slot;
      this.s.phase = 'clue';
      this.fx('clue');
      this.changed();
      return;
    }

    if (this.s.phase === 'final_category' || (byHost && this.s.phase === 'final_clue')) {
      const f = this.s.final;
      if (!f.eligible.includes(slot)) fail('Only players with a positive score play Final Jeopardy!');
      if (this.s.phase === 'final_clue' && !byHost) fail('Wagers are locked.');
      const max = this.finalMaxWager(slot);
      if (max === 0 && amount !== 0) fail('With your score you can\'t wager, but you still get to answer.');
      if (amount < 0 || amount > max) fail(`Wager must be between $0 and $${max.toLocaleString('en-US')}.`);
      f.wagers[slot] = amount;
      this.maybeAutoFinalClue();
      this.changed();
      return;
    }
    fail('Wagers are not open right now.');
  }

  /**
   * Largest Final Jeopardy! wager for a player.
   * Positive score: up to the score. Casual game only: a score of -x allows up to x-1
   * (so the best result is -$1); a score of $0 allows no wager.
   */
  finalMaxWager(slot) {
    const score = this.s.players[slot]?.score || 0;
    if (score > 0) return score;
    if (score < 0 && this.s.final?.casual) return -score - 1;
    return 0;
  }

  arm({ snapshot = true, extraMs = 0 } = {}) {
    const c = this.s.clue;
    if (this.s.phase !== 'clue' || !c) fail('No clue is up.');
    if (c.dd) fail('Daily Doubles have no buzzers.');
    if (c.revealed) fail('The response has already been revealed.');
    if (c.buzzer !== null) fail('Someone has already rung in. Judge them first.');
    if (snapshot) this.snapshot();
    this.clearAllTimers();
    c.armed = true;
    c.armSeq = ++this.armSeq;
    c.timeUp = false;
    const windowMs = this.settings.buzzWindowMs + extraMs;
    c.windowEnds = Date.now() + windowMs;
    this.timers.window = setTimeout(() => this.onWindowEnd(c.armSeq), windowMs);
    this.changed();
  }

  onWindowEnd(seq) {
    delete this.timers.window;
    const c = this.s.clue;
    if (!c || c.armSeq !== seq || !c.armed || this.pending.length) return;
    c.armed = false;
    c.timeUp = true;
    c.windowEnds = null;
    this.fx('timeup');
    if (this.settings.hostless) {
      // Nobody rang in: show the response, then go back to the board.
      c.revealed = true;
      this.later('auto', this.delays.nobody, () => this.autoBoard());
    }
    this.changed();
  }

  // ---------- hostless mode ----------
  selfReveal(slot) {
    const c = this.s.clue;
    this.snapshot();
    this.clearTimer('answer');
    c.armed = false;
    c.windowEnds = null;
    c.answerEnds = null;
    c.awaitJudge = slot;
    c.judgeFrom = Date.now() + this.delays.judge;
    if (this.settings.hostlessHideResponse && !c.dd) c.privateFor = slot; // only their phone shows the response
    else c.revealed = true;
    this.changed();
  }

  /** Hostless: a player says whether they were right (after revealing the response, or on their Final Jeopardy! turn). */
  selfJudge(slot, correct) {
    slot = this.checkSlot(slot);
    correct = !!correct;
    if (this.s.phase === 'final_judging') return this.finalSelfJudge(slot, correct);
    const c = this.s.clue;
    if (this.s.phase !== 'clue' || !c || c.awaitJudge !== slot) fail('There is nothing for you to judge right now.');
    if (Date.now() < (c.judgeFrom || 0)) fail('Hang on a moment, then say if you were right.');
    this.snapshot();
    const delta = c.value || 0;
    this.s.players[slot].score += correct ? delta : -delta;
    c.log.push({ slot, correct, delta: correct ? delta : -delta, self: true });
    if (correct) this.s.control = slot;
    c.awaitJudge = null;
    c.judgeFrom = null;
    this.fx(correct ? 'correct' : 'wrong');
    if (!correct && c.privateFor === slot) {
      // Response still hidden: the others get a chance, like a rebound on the show.
      c.privateFor = null;
      c.tried.push(slot);
      c.buzzer = null;
      const remaining = this.joinedSlots().filter((i) => !c.tried.includes(i));
      if (remaining.length) {
        this.changed();
        this.arm({ snapshot: false });
        return;
      }
    }
    c.privateFor = null;
    c.revealed = true;
    c.result = { slot, correct };
    this.later('auto', this.delays.board, () => this.autoBoard());
    this.changed();
  }

  autoBoard() {
    if (this.s.phase === 'clue') this.toBoard();
  }

  /** Hostless: once the board is empty, move on to the next round. */
  maybeAutoNextRound() {
    if (!this.settings.hostless || this.s.phase !== 'board' || this.roundRemaining() > 0) return;
    this.later('auto', this.delays.round, () => {
      if (this.s.phase === 'board' && this.roundRemaining() === 0) this.nextRound();
    });
  }

  /** Hostless: show the Final Jeopardy! clue once every wager is in. */
  maybeAutoFinalClue() {
    const f = this.s.final;
    if (!this.settings.hostless || this.s.phase !== 'final_category' || !f) return;
    const need = f.eligible.filter((i) => this.finalMaxWager(i) > 0);
    if (!f.eligible.length) { this.later('auto', this.delays.fjEnd, () => this.finish()); return; }
    if (need.every((i) => f.wagers[i] !== undefined)) {
      this.later('auto', this.delays.fjClue, () => { if (this.s.phase === 'final_category') this.finalShowClue(); });
    }
  }

  /** Hostless: show the next Final Jeopardy! response on the TV (lowest score first). */
  finalShowTurn() {
    const f = this.s.final;
    const slot = f.order[f.turn];
    if (slot === undefined) {
      f.turn = null;
      f.spotlight = null;
      f.responseShown = true;
      this.later('auto', this.delays.fjEnd, () => { if (this.s.phase === 'final_judging') this.finish(); });
      this.changed();
      return;
    }
    f.shown[slot] = true;
    f.spotlight = slot;
    f.judgeFrom = Date.now() + this.delays.judge;
    this.changed();
  }

  finalSelfJudge(slot, correct) {
    const f = this.s.final;
    if (!this.settings.hostless || f.turn === null || f.turn === undefined || f.order[f.turn] !== slot) fail('It is not your turn to judge.');
    if (Date.now() < (f.judgeFrom || 0)) fail('Hang on a moment, then say if you were right.');
    this.finalJudge(slot, correct);
    this.later('auto', this.delays.fjNext, () => {
      if (this.s.phase !== 'final_judging' || f !== this.s.final) return;
      f.turn += 1;
      this.finalShowTurn();
    });
  }

  /** Hostless: the player in control picks a clue from their phone. */
  playerSelect(slot, col, row) {
    slot = this.checkSlot(slot);
    if (!this.settings.hostless) fail('The host picks the clues.');
    if (this.s.phase !== 'board') fail('Wait for the board.');
    if (this.s.control !== null && this.s.control !== slot) fail(`It's ${this.s.players[this.s.control].name}'s pick.`);
    this.selectClue(col, row);
  }

  /** Hostless: any player can move from the Jeopardy! round on to Double Jeopardy! (via the break, if it's on). */
  playerNextRound(slot) {
    this.checkSlot(slot);
    if (!this.settings.hostless) fail('The host moves the game on.');
    if (this.s.phase !== 'board' || this.s.round !== 'J') fail('You can only do that from the Jeopardy! board.');
    this.nextRound();
  }

  playerStart() {
    if (!this.settings.hostless) fail('The host starts the game.');
    this.start();
  }

  /**
   * A player rang in.
   * armSeq   - the buzzer-open sequence number the client had seen (or -1 if it had not seen one)
   * reaction - ms between the client seeing "buzzers open" and the press (measured on the client,
   *            so phones with slower Wi-Fi are not penalized)
   */
  buzz(slot, armSeq, reaction) {
    slot = this.checkSlot(slot);
    const c = this.s.clue;
    const now = Date.now();
    if (!this.s.players[slot].token) return { ok: false, reason: 'not-joined' };
    // Hostless: the player who rang in (or has the Daily Double) presses again after answering to reveal the response.
    if (this.settings.hostless && this.s.phase === 'clue' && c && c.buzzer === slot && !c.revealed && c.awaitJudge == null) {
      if (now - (c.buzzAt || 0) < DOUBLE_TAP_MS) return { ok: false, reason: 'answering' };
      this.selfReveal(slot);
      return { ok: true, reason: 'revealed' };
    }
    if (this.s.phase !== 'clue' || !c || c.dd || c.revealed || c.buzzer !== null) return { ok: false, reason: 'closed' };
    if (c.tried.includes(slot)) return { ok: false, reason: 'already-tried' };
    if ((this.lockUntil[slot] || 0) > now) return { ok: false, reason: 'locked', until: this.lockUntil[slot] };
    if (!c.armed || Number(armSeq) !== c.armSeq) {
      // Rang in before the buzzers opened (or before this device saw them open): short lockout.
      if (c.timeUp) return { ok: false, reason: 'closed' };
      this.lockUntil[slot] = now + this.settings.earlyLockoutMs;
      this.changed();
      return { ok: false, reason: 'early', until: this.lockUntil[slot] };
    }
    if (this.pending.some((p) => p.slot === slot)) return { ok: true, reason: 'pending' };
    reaction = Math.max(0, Math.min(60000, Number(reaction) || 0));
    this.pending.push({ slot, reaction, at: now });
    if (!this.timers.collect) {
      this.timers.collect = setTimeout(() => this.resolveBuzz(), this.settings.buzzCollectMs);
    }
    return { ok: true, reason: 'pending' };
  }

  resolveBuzz() {
    delete this.timers.collect;
    const c = this.s.clue;
    const pending = this.pending;
    this.pending = [];
    if (!c || !c.armed || !pending.length) return;
    pending.sort((a, b) => a.reaction - b.reaction || a.at - b.at);
    const winner = pending[0];
    this.clearTimer('window');
    c.armed = false;
    c.windowEnds = null;
    c.buzzer = winner.slot;
    c.buzzOrder = pending.map((p) => ({ slot: p.slot, reaction: Math.round(p.reaction) }));
    c.answerEnds = this.settings.answerWindowMs ? Date.now() + this.settings.answerWindowMs : null;
    c.answerTimeUp = false;
    c.buzzAt = Date.now();
    if (c.answerEnds) {
      const seq = c.armSeq, slot = winner.slot;
      this.timers.answer = setTimeout(() => this.onAnswerTimeUp(seq, slot), this.settings.answerWindowMs);
    }
    this.fx('buzz');
    this.changed();
  }

  // The player who rang in ran out of time to answer: sound the time-up signal. The host still judges.
  onAnswerTimeUp(seq, slot) {
    delete this.timers.answer;
    const c = this.s.clue;
    if (!c || c.armSeq !== seq || c.buzzer !== slot || c.revealed) return;
    c.answerTimeUp = true;
    this.fx('timeup');
    this.changed();
  }

  judge(correct) {
    const c = this.s.clue;
    if (this.s.phase !== 'clue' || !c || c.buzzer === null || c.revealed) fail('Nobody is answering right now.');
    this.snapshot();
    const slot = c.buzzer;
    const delta = c.value || 0;
    this.s.players[slot].score += correct ? delta : -delta;
    c.log.push({ slot, correct: !!correct, delta: correct ? delta : -delta });
    this.clearTimer('answer');
    c.answerEnds = null;
    if (correct) {
      this.s.control = slot;
      c.revealed = true;
      c.result = { slot, correct: true };
      this.fx('correct');
    } else if (c.dd) {
      c.revealed = true;
      c.result = { slot, correct: false };
      this.fx('wrong');
    } else {
      c.tried.push(slot);
      c.buzzer = null;
      this.fx('wrong');
      const remaining = this.joinedSlots().filter((i) => !c.tried.includes(i));
      if (!remaining.length) {
        c.revealed = true;
      } else if (this.settings.autoRearm) {
        this.changed();
        this.arm({ snapshot: false });
        return;
      }
    }
    // Host judged during a hostless game: move on by itself like a self-judged clue.
    if (this.settings.hostless && c.revealed) this.later('auto', this.delays.board, () => this.autoBoard());
    this.changed();
  }

  reveal() {
    const c = this.s.clue;
    if (this.s.phase !== 'clue' || !c) fail('No clue is up.');
    this.snapshot();
    this.clearAllTimers();
    c.armed = false;
    c.windowEnds = null;
    c.answerEnds = null;
    if (c.buzzer !== null && !c.result) c.buzzer = null;
    c.revealed = true;
    c.awaitJudge = null;
    c.privateFor = null;
    if (this.settings.hostless) this.later('auto', this.delays.nobody, () => this.autoBoard());
    this.changed();
  }

  toBoard({ markUsed = true } = {}) {
    if (!['clue', 'dd_wager', 'board'].includes(this.s.phase)) fail('Not in a regular round.');
    this.snapshot();
    this.clearAllTimers();
    const c = this.s.clue;
    if (c && markUsed) this.s.used[`${c.round}:${c.col}:${c.row}`] = true;
    this.s.clue = null;
    this.s.phase = 'board';
    this.maybeAutoNextRound();
    this.changed();
  }

  // ---------- Final Jeopardy! ----------
  finalShowClue() {
    if (this.s.phase !== 'final_category') fail('Show the Final Jeopardy! category first.');
    this.snapshot();
    const f = this.s.final;
    for (const slot of f.eligible) if (f.wagers[slot] === undefined) f.wagers[slot] = 0;
    f.answerEnds = Date.now() + this.settings.finalAnswerMs;
    this.s.phase = 'final_clue';
    this.clearTimer('final');
    this.timers.final = setTimeout(() => this.finalLock(true), this.settings.finalAnswerMs + 1500);
    this.fx('think');
    this.changed();
  }

  submitFinalAnswer(slot, text) {
    slot = this.checkSlot(slot);
    const f = this.s.final;
    if (this.s.phase !== 'final_clue' || !f) fail('Responses are closed.');
    if (!f.eligible.includes(slot)) fail('You are not playing Final Jeopardy!');
    f.answers[slot] = String(text || '').slice(0, 200);
    this.emit('host-change');
  }

  /** drawing: { data: 'data:image/png;base64,...', w, h }, or null to clear it. */
  submitFinalDrawing(slot, drawing) {
    slot = this.checkSlot(slot);
    const f = this.s.final;
    if (this.s.phase !== 'final_clue' || !f) fail('Responses are closed.');
    if (!f.eligible.includes(slot)) fail('You are not playing Final Jeopardy!');
    if (!f.drawV) f.drawV = {};
    if (drawing) {
      this.finalDrawings[slot] = { ...this.checkSig(drawing, MAX_DRAWING_BYTES), v: ++this.drawSeq };
      f.drawV[slot] = this.drawSeq;
    } else {
      delete this.finalDrawings[slot];
      delete f.drawV[slot];
    }
    this.emit('host-change');
  }

  /** A drawn response may be seen by the host, or by anyone once the host has shown it on the TV. */
  finalDrawingFor(slot, asHost) {
    const f = this.s.final;
    const d = this.finalDrawings[slot];
    if (!f || !d || !f.drawV?.[slot]) return null;
    return asHost || f.shown[slot] ? d : null;
  }

  finalLock(fromTimer = false) {
    this.clearTimer('final');
    if (this.s.phase !== 'final_clue') { if (fromTimer) return; fail('Responses are not open.'); }
    if (!fromTimer) this.snapshot();
    const f = this.s.final;
    f.answerEnds = null;
    f.order = [...f.eligible].sort((a, b) => this.s.players[a].score - this.s.players[b].score);
    this.s.phase = 'final_judging';
    this.fx('timeup');
    if (this.settings.hostless) {
      f.turn = 0;
      this.finalShowTurn();
      return;
    }
    this.changed();
  }

  finalShowAnswer(slot) {
    slot = this.checkSlot(slot);
    if (this.s.phase !== 'final_judging') fail('Not judging Final Jeopardy! yet.');
    this.s.final.shown[slot] = true;
    this.s.final.spotlight = slot;
    this.changed();
  }

  finalJudge(slot, correct) {
    slot = this.checkSlot(slot);
    const f = this.s.final;
    if (this.s.phase !== 'final_judging') fail('Not judging Final Jeopardy! yet.');
    if (!f.eligible.includes(slot)) fail('That player is not in Final Jeopardy!');
    if (f.judged[slot] !== undefined) fail('Already judged. Use Undo to change it.');
    this.snapshot();
    const w = f.wagers[slot] || 0;
    this.s.players[slot].score += correct ? w : -w;
    f.judged[slot] = !!correct;
    f.shown[slot] = true;
    f.spotlight = slot;
    this.fx(correct ? 'correct' : 'wrong');
    this.changed();
  }

  finalShowResponse() {
    if (!['final_judging', 'final_clue'].includes(this.s.phase)) fail('Not in Final Jeopardy!');
    this.s.final.responseShown = true;
    this.changed();
  }

  finish(skipSnapshot = false) {
    if (!skipSnapshot) this.snapshot();
    this.clearAllTimers();
    this.s.clue = null;
    this.s.phase = 'gameover';
    this.recordResult();
    this.fx('end');
    this.changed();
  }

  /** Game over: save the result to the leaderboard and remember the champions' career totals for the TV. */
  recordResult() {
    this.s.champStats = null;
    if (!this.records || !this.s.gameId) return;
    const players = this.joinedSlots().map((i) => {
      const p = this.s.players[i];
      return { slot: i, uid: p.uid || null, name: /^Player \d+$/.test(p.name || '') ? null : p.name, score: p.score };
    });
    this.records.record(this.s.gameId, { file: this.gameFile, title: this.data?.title || null, players: players.map(({ slot, ...p }) => p) });
    const top = Math.max(...players.map((p) => p.score));
    const stats = {};
    for (const p of players) {
      if (p.uid && top > 0 && p.score === top) {
        const t = this.records.stats(p.uid);
        stats[p.slot] = { uid: p.uid, wins: t.wins, winnings: t.winnings, played: t.played };
      }
    }
    this.s.champStats = stats;
  }

  undo() {
    const prev = this.undoStack.pop();
    if (!prev) fail('Nothing to undo.');
    // Undoing the end of the game takes its result back off the leaderboard.
    if (this.s.phase === 'gameover' && prev.phase !== 'gameover' && this.s.gameId && this.records) this.records.unrecord(this.s.gameId);
    this.clearAllTimers();
    // Keep current player identities (someone may have joined since); restore scores only.
    prev.players = this.s.players.map((p, i) => ({ ...p, score: prev.players[i] ? prev.players[i].score : 0 }));
    if (prev.clue) { prev.clue.armed = false; prev.clue.windowEnds = null; prev.clue.answerEnds = null; }
    if (prev.phase === 'final_clue' && prev.final) {
      prev.final.answerEnds = Date.now() + this.settings.finalAnswerMs;
      this.timers.final = setTimeout(() => this.finalLock(true), this.settings.finalAnswerMs + 1500);
    }
    prev.fx = { seq: this.fxSeq, type: null };
    this.s = prev;
    this.changed();
  }

  // ---------- persistence ----------
  serialize() {
    return { gameFile: this.gameFile, settings: this.settings, state: this.s, sigs: this.sigs, sigSeq: this.sigSeq, finalDrawings: this.finalDrawings, drawSeq: this.drawSeq, savedAt: new Date().toISOString() };
  }

  restore(saved, data) {
    if (!saved?.state) return;
    this.data = data || null;
    this.gameFile = saved.gameFile || null;
    this.settings = { ...this.settings, ...(saved.settings || {}) };
    this.sigs = saved.sigs || {};
    this.sigSeq = saved.sigSeq || 0;
    this.finalDrawings = saved.finalDrawings || {};
    this.drawSeq = saved.drawSeq || 0;
    const s = saved.state;
    if (!this.data && s.phase !== 'lobby') { s.phase = 'lobby'; s.round = null; s.clue = null; s.final = null; }
    if (s.clue) { s.clue.armed = false; s.clue.windowEnds = null; s.clue.answerEnds = null; }
    if (s.phase === 'final_clue' && s.final) {
      s.final.answerEnds = Date.now() + this.settings.finalAnswerMs;
      this.timers.final = setTimeout(() => this.finalLock(true), this.settings.finalAnswerMs + 1500);
    }
    this.fxSeq = s.fx?.seq || 0;
    s.fx = { seq: this.fxSeq, type: null };
    this.s = s;
  }

  // ---------- views (what each screen is allowed to see) ----------
  view(role, slot = -1) {
    const s = this.s;
    const isHost = role === 'host';
    const now = Date.now();
    const v = {
      role,
      serverNow: now,
      phase: s.phase,
      round: s.round,
      roundName: s.round ? ROUND_NAMES[s.round] : null,
      control: s.control,
      intro: !!s.intro,
      returningChamp: s.returningChamp ?? null,
      champStats: s.phase === 'gameover' ? s.champStats || null : null,
      hostless: !!this.settings.hostless,
      readableText: !!this.settings.readableText,
      rounds: this.availableRounds(),
      fx: s.fx,
      joinUrl: this.joinUrl,
      game: this.data ? { title: this.data.title, airDate: this.data.airDate || null, file: this.gameFile, source: this.data.source || null } : null,
      players: s.players.map((p, i) => ({
        slot: i,
        name: p.name,
        joined: !!p.token,
        score: p.score,
        connected: !!p.token && this.connected.has(p.token),
        uid: p.token ? p.uid || null : null,
        sigV: p.token && this.sigs[i] ? this.sigs[i].v : null,
        sigW: p.token && this.sigs[i] ? this.sigs[i].w : null,
        sigH: p.token && this.sigs[i] ? this.sigs[i].h : null,
      })),
    };

    if (s.round === 'J' || s.round === 'DJ') {
      const r = this.roundData();
      const values = this.rowValues();
      v.board = {
        categories: r.categories.map((c) => ({ name: c.name, comment: isHost ? c.comment : undefined })),
        values,
        cells: r.clues.map((col, c) => col.map((cl, row) => ({
          empty: !cl,
          used: !!s.used[`${s.round}:${c}:${row}`],
          // Hostless: the laptop is a shared screen for fixing mistakes, so it doesn't give away Daily Doubles.
          dd: isHost && cl && !this.settings.hostless ? !!cl.dd : undefined,
        }))),
        remaining: this.roundRemaining(),
      };
    }

    if (s.fmk && (s.phase === 'fmk_names' || s.phase === 'fmk')) {
      const f = s.fmk;
      v.fmk = {
        per: f.per,
        who: f.who,
        sent: f.who.filter((i) => f.subs[i]),
        waiting: this.fmkWaitingOn(),
        picks: f.picks,
        mine: role === 'player' && f.subs[slot] ? f.subs[slot] : null,
      };
    }

    if (s.clue) {
      const c = s.clue;
      const hideText = !isHost && s.phase === 'dd_wager';
      v.clue = {
        round: c.round, col: c.col, row: c.row,
        category: c.category,
        categoryComment: isHost ? c.categoryComment : undefined,
        value: c.value, boardValue: c.boardValue, dd: c.dd, wager: c.wager, ddPlayer: c.ddPlayer,
        text: hideText ? null : c.text,
        media: hideText ? [] : c.media,
        response: isHost || c.revealed || (role === 'player' && c.privateFor != null && c.privateFor === slot) ? c.response : null,
        revealed: c.revealed,
        tried: c.tried, buzzer: c.buzzer, armed: c.armed, armSeq: c.armSeq,
        windowEnds: c.windowEnds, timeUp: c.timeUp, answerEnds: c.answerEnds, answerTimeUp: !!c.answerTimeUp,
        result: c.result || null,
        awaitJudge: c.awaitJudge ?? null,
        judgeIn: c.judgeFrom ? Math.max(0, c.judgeFrom - Date.now()) : 0,
        buzzOrder: isHost ? c.buzzOrder || null : undefined,
        ddMax: s.phase === 'dd_wager' && c.ddPlayer !== null && c.ddPlayer !== undefined ? this.ddMaxWager(c.ddPlayer) : null,
      };
    }

    if (s.final) {
      const f = s.final;
      const showClue = isHost || ['final_clue', 'final_judging', 'gameover'].includes(s.phase);
      const turnSlot = s.phase === 'final_judging' && f.turn !== null && f.turn !== undefined && f.order ? f.order[f.turn] ?? null : null;
      const wagers = {};
      const answers = {};
      const drawings = {};
      for (const i of f.eligible) {
        const mine = i === slot;
        if (isHost || f.judged[i] !== undefined || mine) wagers[i] = f.wagers[i] ?? null;
        if (isHost || f.shown[i] || mine) answers[i] = f.answers[i] ?? '';
        const d = this.finalDrawings[i];
        if ((isHost || f.shown[i]) && d && f.drawV?.[i]) drawings[i] = { v: f.drawV[i], w: d.w, h: d.h };
      }
      v.final = {
        category: f.category,
        comment: isHost ? f.comment : undefined,
        text: showClue ? f.text : null,
        media: showClue ? f.media : [],
        // Hostless: the player whose turn it is sees the correct response privately, to judge themselves.
        response: isHost || f.responseShown || (role === 'player' && turnSlot !== null && turnSlot === slot) ? f.response : null,
        turn: turnSlot,
        judgeIn: f.judgeFrom ? Math.max(0, f.judgeFrom - Date.now()) : 0,
        responseShown: f.responseShown,
        eligible: f.eligible,
        casual: !!f.casual,
        needWager: f.eligible.filter((i) => this.finalMaxWager(i) > 0),
        wagered: f.eligible.filter((i) => f.wagers[i] !== undefined && this.finalMaxWager(i) > 0),
        answered: f.eligible.filter((i) => (f.answers[i] || '').trim() || f.drawV?.[i]),
        draw: !!f.draw,
        wagers, answers, drawings,
        shown: f.shown, judged: f.judged, spotlight: f.spotlight ?? null,
        order: f.order || null,
        answerEnds: f.answerEnds,
      };
    }

    if (isHost) {
      v.settings = this.settings;
      v.canUndo = this.undoStack.length > 0;
      v.roundMax = s.round === 'J' || s.round === 'DJ' ? this.roundMax() : null;
      v.players.forEach((p, i) => { p.lockedUntil = this.lockUntil[i] || 0; });
      if (s.final) v.final.maxWagers = Object.fromEntries(s.final.eligible.map((i) => [i, this.finalMaxWager(i)]));
    }

    if (role === 'player' && slot >= 0) {
      const p = s.players[slot];
      v.me = {
        slot,
        name: p.name,
        score: p.score,
        lockedUntil: this.lockUntil[slot] || 0,
        tried: !!s.clue?.tried.includes(slot),
        ddTurn: s.phase === 'dd_wager' && s.clue?.ddPlayer === slot,
        ddMax: s.phase === 'dd_wager' && s.clue?.ddPlayer === slot ? this.ddMaxWager(slot) : null,
        finalEligible: !!s.final?.eligible.includes(slot),
        finalMax: s.final?.eligible.includes(slot) ? this.finalMaxWager(slot) : null,
      };
    }
    return v;
  }
}

module.exports = { Game, GameError, DEFAULT_SETTINGS, ROUND_NAMES };
