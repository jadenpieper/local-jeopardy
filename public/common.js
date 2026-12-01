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
  function watchGamepads(onPress, onChange = () => {}, opts = {}) {
    const splitFor = opts.split === false ? () => false : opts.splitFor;
    const prev = {};
    let lastSig = '';
    const read = () => (navigator.getGamepads ? [...navigator.getGamepads()].filter(Boolean) : []);
    function poll() {
      const units = padUnits(read(), splitFor);
      const sig = units.map((u) => u.key).join('|');
      if (sig !== lastSig) { lastSig = sig; onChange(units); }
      for (const u of units) {
        const pressed = u.pressed();
        if (pressed && !prev[u.key]) onPress(u, u.key);
        prev[u.key] = pressed;
      }
    }
    setInterval(poll, 4);
    window.addEventListener('gamepadconnected', poll);
    window.addEventListener('gamepaddisconnected', poll);
    return { list: () => padUnits(read(), splitFor), poll };
  }

  // ----- sounds (synthesized, no files) -----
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
  function tone(freq, start, dur, type = 'sine', gain = 0.2, endFreq) {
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
    o.connect(g).connect(a.destination);
    o.start(t0);
    o.stop(t0 + dur + 0.05);
  }
  const sounds = {
    buzz() { tone(1046, 0, 0.12, 'square', 0.12); tone(1318, 0.1, 0.22, 'square', 0.12); },
    timeup() { for (let i = 0; i < 3; i++) tone(330, i * 0.22, 0.18, 'square', 0.15); },
    dd() { tone(220, 0, 0.9, 'sawtooth', 0.12, 1760); tone(330, 0.05, 0.85, 'triangle', 0.1, 2200); },
    correct() { tone(784, 0, 0.12, 'triangle', 0.18); tone(1046, 0.1, 0.25, 'triangle', 0.18); },
    wrong() { tone(160, 0, 0.35, 'sawtooth', 0.12); },
    round() { [523, 659, 784, 1046].forEach((f, i) => tone(f, i * 0.07, 0.2, 'triangle', 0.12)); },
    final() { [392, 523, 659].forEach((f, i) => tone(f, i * 0.18, 0.5, 'triangle', 0.14)); },
    think() { tone(660, 0, 0.25, 'sine', 0.12); },
    end() { [523, 659, 784, 1046, 1318].forEach((f, i) => tone(f, i * 0.1, 0.4, 'triangle', 0.12)); },
    clue() {},
  };
  function playFx(type) { try { (sounds[type] || (() => {}))(); } catch {} }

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

  window.J = { money, esc, $, nameHtml, serverNow, remaining, connect, api, armTracker, drawingHtml, watchGamepads, prettyPadName, padUnits, isJoyConPair, audio, playFx, fitText, toast };
})();
