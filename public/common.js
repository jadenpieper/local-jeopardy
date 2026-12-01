/* Shared client helpers: live state stream, API calls, buzz timing, gamepads, sounds. */
(function () {
  'use strict';

  const money = (n) => (n < 0 ? '-$' : '$') + Math.abs(Math.round(n || 0)).toLocaleString('en-US');
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const $ = (sel, root = document) => root.querySelector(sel);

  // ----- clock (server timestamps -> local) -----
  let offset = 0;
  const serverNow = () => Date.now() + offset;
  const remaining = (endsAt) => (endsAt ? Math.max(0, endsAt - serverNow()) : 0);

  // ----- live state over server-sent events -----
  function connect(params, onState, onStatus = () => {}) {
    let es = null;
    let closed = false;
    let retry = null;
    function open() {
      es = new EventSource('/events?' + new URLSearchParams(params));
      es.onopen = () => onStatus(true);
      es.onmessage = (e) => {
        const v = JSON.parse(e.data);
        offset = v.serverNow - Date.now();
        armTracker.update(v);
        onState(v);
      };
      es.onerror = () => {
        onStatus(false);
        if (es.readyState === EventSource.CLOSED && !closed) {
          clearTimeout(retry);
          retry = setTimeout(open, 2000);
        }
      };
    }
    open();
    // Phones suspend background tabs; reconnect promptly when the page comes back.
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && es && es.readyState === EventSource.CLOSED && !closed) open();
    });
    return { close() { closed = true; es && es.close(); } };
  }

  async function api(path, body = {}, headers = {}) {
    const res = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
    let data = {};
    try { data = await res.json(); } catch {}
    if (!res.ok) {
      const err = new Error(data.error || `Request failed (${res.status})`);
      Object.assign(err, data, { status: res.status });
      throw err;
    }
    return data;
  }

  // ----- buzz timing -----
  // Each device measures its own reaction time from the moment IT saw the buzzers open,
  // so a phone with slower Wi-Fi is not at a disadvantage.
  const armTracker = {
    seq: -1,
    at: 0,
    update(v) {
      const c = v.clue;
      if (c && c.armed && c.armSeq !== this.seq) {
        this.seq = c.armSeq;
        this.at = performance.now();
      }
    },
    payload(v) {
      const c = v && v.clue;
      const seen = c && c.armed && c.armSeq === this.seq;
      return { armSeq: seen ? this.seq : -1, reaction: seen ? Math.round(performance.now() - this.at) : 0 };
    },
  };

  // ----- gamepads (Joy-Cons and others) -----
  // macOS/Safari and Chrome join a left + right Joy-Con into ONE gamepad ("Joy-Con (L/R)", "Joy-Con L+R").
  // To keep one Joy-Con per player, such a pair can be split back into two "halves" by button number
  // (standard gamepad layout): each half buzzes only for the buttons on that physical Joy-Con.
  const HALF_BUTTONS = {
    L: [4, 6, 8, 10, 12, 13, 14, 15, 17], // L, ZL, minus, left stick click, D-pad, capture
    R: [0, 1, 2, 3, 5, 7, 9, 11, 16],     // B/A/Y/X, R, ZR, plus, right stick click, home
  };
  function isJoyConPair(id) {
    return /joy-?con/i.test(id) && (/\bL\s*[\/+&]\s*R\b/i.test(id) || /product:\s*0*200e\b/i.test(id) || /charging grip/i.test(id));
  }

  function prettyPadName(id) {
    if (isJoyConPair(id)) return 'Joy-Con pair (L+R)';
    if (/joy-?con.*\(L\)/i.test(id)) return 'Joy-Con (L)';
    if (/joy-?con.*\(R\)/i.test(id)) return 'Joy-Con (R)';
    if (/joy-?con/i.test(id)) return 'Joy-Con';
    if (/pro controller/i.test(id)) return 'Pro Controller';
    return id.replace(/\(.*?\)/g, '').replace(/\s+/g, ' ').trim().slice(0, 40) || 'Controller';
  }

  // Turns the browser's gamepads into "units": one per gamepad, or two (left/right half) for a split pair.
  // splitFor(baseKey, gp) returns true/false to force splitting, or undefined to auto-detect pairs.
  function padUnits(pads, splitFor) {
    const units = [];
    for (const gp of pads) {
      const baseKey = gp.index + ':' + gp.id;
      const pair = isJoyConPair(gp.id);
      const forced = splitFor ? splitFor(baseKey, gp) : undefined;
      const split = forced === undefined ? pair : !!forced;
      if (!split) {
        units.push({ key: baseKey, baseKey, index: gp.index, id: gp.id, half: null, pair, split: false, name: prettyPadName(gp.id),
          pressed: () => gp.buttons.some((b) => b && (b.pressed || b.value > 0.5)) });
        continue;
      }
      for (const half of ['L', 'R']) {
        const idx = HALF_BUTTONS[half];
        units.push({ key: baseKey + '#' + half, baseKey, index: gp.index, id: gp.id, half, pair, split: true,
          name: half === 'L' ? 'Left Joy-Con' : 'Right Joy-Con',
          pressed: () => idx.some((i) => { const b = gp.buttons[i]; return b && (b.pressed || b.value > 0.5); }) });
      }
    }
    return units;
  }

  // onPress(unit, key) fires on each new button press. Options: { split: false } never splits
  // (phones: any button buzzes anyway), or { splitFor(baseKey, gp) } to decide per controller.
  // { onHold(unit, key), holdMs } fires once a button has been held that long; { onRelease(unit, key, heldMs) } on release.
  function watchGamepads(onPress, onChange = () => {}, opts = {}) {
    const splitFor = opts.split === false ? () => false : opts.splitFor;
    const holdMs = opts.holdMs || 800;
    const prev = {}, downAt = {}, held = {};
    let lastSig = '';
    const read = () => (navigator.getGamepads ? [...navigator.getGamepads()].filter(Boolean) : []);
    function poll() {
      const units = padUnits(read(), splitFor);
      const sig = units.map((u) => u.key).join('|');
      if (sig !== lastSig) { lastSig = sig; onChange(units); }
      const now = performance.now();
      for (const u of units) {
        const pressed = u.pressed();
        if (pressed && !prev[u.key]) { downAt[u.key] = now; held[u.key] = false; onPress(u, u.key); }
        if (pressed && !held[u.key] && now - downAt[u.key] >= holdMs) { held[u.key] = true; if (opts.onHold) opts.onHold(u, u.key); }
        if (!pressed && prev[u.key] && opts.onRelease) opts.onRelease(u, u.key, now - (downAt[u.key] || now));
        prev[u.key] = pressed;
      }
    }
    setInterval(poll, 4);
    window.addEventListener('gamepadconnected', poll);
    window.addEventListener('gamepaddisconnected', poll);
    return { list: () => padUnits(read(), splitFor), poll };
  }

  // ----- sounds -----
  // Built-in sounds are synthesized. Your own sound files in the project's sounds/ folder replace them
  // (see sounds/README.md): e.g. sounds/daily-double.mp3 for Daily Doubles, sounds/think.mp3 for Final Jeopardy!
  let ctx = null;
  function audio() {
    if (!ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      ctx = new AC();
    }
    if (ctx.state === 'suspended') ctx.resume();
    return ctx;
  }
  function tone(freq, start, dur, type = 'sine', gain = 0.2, endFreq, dest) {
    const a = audio();
    if (!a) return;
    const t0 = a.currentTime + start;
    const o = a.createOscillator();
    const g = a.createGain();
    o.type = type;
    o.frequency.setValueAtTime(freq, t0);
    if (endFreq) o.frequency.exponentialRampToValueAtTime(endFreq, t0 + dur);
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(gain, t0 + 0.01);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    o.connect(g).connect(dest || a.destination);
    o.start(t0);
    o.stop(t0 + dur + 0.05);
  }

  // A bus for a long sound, so it can be faded out and stopped early.
  function bus() {
    const a = audio();
    const g = a.createGain();
    g.connect(a.destination);
    return {
      node: g,
      stop() {
        try {
          g.gain.setTargetAtTime(0.0001, a.currentTime, 0.08);
          setTimeout(() => { try { g.disconnect(); } catch {} }, 600);
        } catch {}
      },
    };
  }

  // Original "thinking" music for Final Jeopardy!: a clock tick over a simple I-vi-IV-V chord loop,
  // getting more urgent in the last five seconds. Runs for durationMs, or until stopped.
  function thinkingMusic(durationMs) {
    const a = audio();
    if (!a) return null;
    const b = bus();
    const beats = Math.max(4, Math.floor((durationMs || 30000) / 500));
    const chords = [[261.6, 329.6, 392.0], [220.0, 261.6, 329.6], [174.6, 220.0, 261.6], [196.0, 246.9, 293.7]];
    for (let i = 0; i < beats; i++) {
      const t = i * 0.5;
      const late = beats - i <= 10;
      tone(i % 2 ? 1100 : 1500, t, 0.05, 'sine', late ? 0.11 : 0.07, null, b.node); // tick-tock
      if (late) tone(i % 2 ? 1650 : 2200, t + 0.25, 0.04, 'sine', 0.05, null, b.node); // double time near the end
      if (i % 4 === 0) {
        const ch = chords[(i / 4) % chords.length];
        ch.forEach((f) => tone(f, t, 1.9, 'triangle', 0.035, null, b.node));
        tone(ch[0] / 2, t, 1.9, 'sine', 0.06, null, b.node);
      }
    }
    return b;
  }

  const sounds = {
    buzz() { tone(1046, 0, 0.12, 'square', 0.12); tone(1318, 0.1, 0.22, 'square', 0.12); },
    timeup() { for (let i = 0; i < 3; i++) tone(330, i * 0.22, 0.18, 'square', 0.15); },
    dd() { tone(220, 0, 0.9, 'sawtooth', 0.12, 1760); tone(330, 0.05, 0.85, 'triangle', 0.1, 2200); },
    correct() { tone(784, 0, 0.12, 'triangle', 0.18); tone(1046, 0.1, 0.25, 'triangle', 0.18); },
    wrong() { tone(160, 0, 0.35, 'sawtooth', 0.12); },
    round() { [523, 659, 784, 1046].forEach((f, i) => tone(f, i * 0.07, 0.2, 'triangle', 0.12)); },
    final() { [392, 523, 659].forEach((f, i) => tone(f, i * 0.18, 0.5, 'triangle', 0.14)); },
    think(opts) { return thinkingMusic(opts.durationMs); },
    intro() { sounds.round(); }, // only used if the TV page was opened before the intro file was added
    end() { [523, 659, 784, 1046, 1318].forEach((f, i) => tone(f, i * 0.1, 0.4, 'triangle', 0.12)); },
    clue() {},
  };

  // Sound type -> file names in sounds/ (without extension), first match wins.
  const SOUND_FILES = {
    dd: ['daily-double'], think: ['think'], intro: ['intro'], buzz: ['buzz'], timeup: ['time-up', 'times-up', 'timeup'],
    correct: ['correct'], wrong: ['wrong'], round: ['round'], final: ['final'], end: ['end'], clue: ['clue'],
  };
  const custom = {};   // file name -> AudioBuffer
  const playing = {};  // sound type -> handle with stop()

  /**
   * Load the audio files from the server's sounds/ folder. Returns a report for the TV to show:
   * { ok, loaded: [names], failed: [names], unused: [names with no matching sound], error }.
   */
  async function loadCustomSounds() {
    const report = { ok: false, loaded: [], failed: [], unused: [], error: null };
    try {
      const r = await fetch('/sounds', { cache: 'no-store' });
      if (!r.ok) { report.error = 'old-server'; return report; }
      const { files } = await r.json();
      const a = audio();
      if (!a) { report.error = 'no-audio'; return report; }
      const known = new Set(Object.values(SOUND_FILES).flat());
      for (const k of Object.keys(custom)) delete custom[k];
      await Promise.all(Object.entries(files || {}).map(async ([name, url]) => {
        if (!known.has(name)) { report.unused.push(name); return; }
        try {
          const res = await fetch(url, { cache: 'no-store' });
          if (!res.ok) throw new Error('HTTP ' + res.status);
          const buf = await res.arrayBuffer();
          custom[name] = await new Promise((ok, bad) => a.decodeAudioData(buf, ok, bad));
          report.loaded.push(name);
        } catch (e) { console.warn('Could not load sound', url, e); report.failed.push(name); }
      }));
      report.ok = true;
    } catch (e) { report.error = String(e && e.message || e); }
    report.loaded.sort(); report.failed.sort(); report.unused.sort();
    return report;
  }

  function playBuffer(buffer) {
    const a = audio();
    const b = bus();
    const src = a.createBufferSource();
    src.buffer = buffer;
    src.connect(b.node);
    src.start();
    return { stop() { b.stop(); setTimeout(() => { try { src.stop(); } catch {} }, 500); } };
  }

  /** Play a sound effect. opts.durationMs: how long the Final Jeopardy! think music should run. */
  function playFx(type, opts = {}) {
    try {
      stopFx(type);
      const name = (SOUND_FILES[type] || []).find((n) => custom[n]);
      const file = name && custom[name];
      const handle = file ? playBuffer(file) : (sounds[type] || (() => null))(opts);
      if (handle && handle.stop) playing[type] = handle;
    } catch {}
  }
  function stopFx(type) {
    const h = playing[type];
    if (h) { delete playing[type]; try { h.stop(); } catch {} }
  }

  // ----- misc -----
  function fitText(el, maxPx, minPx) {
    // Shrink font until the element no longer overflows its box.
    let size = maxPx;
    el.style.fontSize = size + 'px';
    while (size > minPx && (el.scrollHeight > el.clientHeight + 1 || el.scrollWidth > el.clientWidth + 1)) {
      size -= Math.max(1, size * 0.05);
      el.style.fontSize = size + 'px';
    }
  }

  function toast(msg, kind = 'info') {
    let box = document.getElementById('toasts');
    if (!box) { box = document.createElement('div'); box.id = 'toasts'; document.body.appendChild(box); }
    const t = document.createElement('div');
    t.className = 'toast ' + kind;
    t.textContent = msg;
    box.appendChild(t);
    setTimeout(() => t.classList.add('out'), 3200);
    setTimeout(() => t.remove(), 3700);
  }

  /**
   * A player's name as HTML: their drawing if they drew one, otherwise the typed name.
   * The drawing is used as a mask filled with the current text color, so it matches
   * whatever color the surrounding text is (white on blue, dark on gold, and so on).
   */
  function nameHtml(p, extraClass = '') {
    if (!p) return '';
    if (p.sigV) {
      const url = `/sig/${p.slot}?v=${p.sigV}`;
      const ratio = (p.sigW / p.sigH).toFixed(3);
      return `<span class="sig ${extraClass}" role="img" aria-label="${esc(p.name)}" title="${esc(p.name)}" style="aspect-ratio:${ratio};-webkit-mask-image:url('${url}');mask-image:url('${url}')"></span>`;
    }
    return `<span class="${extraClass}">${esc(p.name || (p.slot != null ? `Player ${p.slot + 1}` : ''))}</span>`;
  }

  // A drawn Final Jeopardy! response (white ink PNG), tinted with the text colour like drawn names.
  // d = { v, w, h } from the view; pin is only passed by the host console, which may see drawings early.
  function drawingHtml(slot, d, pin, extraClass = '') {
    if (!d) return '';
    const url = `/final-drawing/${slot}?v=${d.v}${pin ? `&pin=${encodeURIComponent(pin)}` : ''}`;
    return `<span class="drawn ${extraClass}" role="img" aria-label="Drawn response" style="aspect-ratio:${(d.w / d.h).toFixed(3)};-webkit-mask-image:url('${url}');mask-image:url('${url}')"></span>`;
  }

  // Hostless self-judging with a controller: a quick press means right, holding about a second means wrong.
  // isJudging(slot) says whether that player is being asked; judge(slot, correct) sends the answer.
  // Returns handlers to pass to watchGamepads; onPress returns true when the press was taken for judging.
  function judgeByPress(isJudging, judge) {
    const judging = {}; // key -> slot, for presses that started while that player was being asked
    return {
      onPress(slot, key) { if (slot != null && isJudging(slot)) { judging[key] = slot; return true; } return false; },
      onHold(u, key) { if (key in judging) { judge(judging[key], false); judging[key] = undefined; } },
      onRelease(u, key) { if (judging[key] !== undefined && key in judging) judge(judging[key], true); delete judging[key]; },
    };
  }

  window.J = { money, esc, $, nameHtml, serverNow, remaining, connect, api, armTracker, drawingHtml, judgeByPress, watchGamepads, prettyPadName, padUnits, isJoyConPair, audio, playFx, stopFx, loadCustomSounds, fitText, toast };
})();
