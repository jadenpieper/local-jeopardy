'use strict';
/**
 * J! Archive downloader + parser.
 *
 * J! Archive (https://j-archive.com) is a fan-made archive. Please be polite:
 * this module identifies itself, downloads one page at a time, and waits
 * between requests when downloading several games.
 *
 * The parser works on raw HTML with regular expressions (no dependencies) and
 * understands both page layouts J! Archive has used:
 *   - current: the response lives in a hidden <td id="clue_J_1_1_r">
 *   - older:   the response lives in an onmouseover="toggle('clue_J_1_1', ...)" attribute
 */

const fs = require('fs');
const path = require('path');

const BASE = 'https://j-archive.com/';
const USER_AGENT = 'LocalJeopardyNight/1.0 (private home game; one request at a time)';
const POLITE_DELAY_MS = 1500;

const NAMED_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  ndash: '–', mdash: '—', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”',
  hellip: '…', bull: '•', middot: '·', deg: '°', frac12: '½', frac14: '¼', frac34: '¾',
  times: '×', divide: '÷', copy: '©', reg: '®', trade: '™', cent: '¢', pound: '£', euro: '€', yen: '¥',
  aacute: 'á', agrave: 'à', acirc: 'â', atilde: 'ã', auml: 'ä', aring: 'å', aelig: 'æ',
  ccedil: 'ç', eacute: 'é', egrave: 'è', ecirc: 'ê', euml: 'ë',
  iacute: 'í', igrave: 'ì', icirc: 'î', iuml: 'ï', ntilde: 'ñ',
  oacute: 'ó', ograve: 'ò', ocirc: 'ô', otilde: 'õ', ouml: 'ö', oslash: 'ø',
  uacute: 'ú', ugrave: 'ù', ucirc: 'û', uuml: 'ü', yacute: 'ý', yuml: 'ÿ', szlig: 'ß',
  Aacute: 'Á', Agrave: 'À', Acirc: 'Â', Atilde: 'Ã', Auml: 'Ä', Aring: 'Å', AElig: 'Æ',
  Ccedil: 'Ç', Eacute: 'É', Egrave: 'È', Ecirc: 'Ê', Euml: 'Ë',
  Iacute: 'Í', Igrave: 'Ì', Icirc: 'Î', Iuml: 'Ï', Ntilde: 'Ñ',
  Oacute: 'Ó', Ograve: 'Ò', Ocirc: 'Ô', Otilde: 'Õ', Ouml: 'Ö', Oslash: 'Ø',
  Uacute: 'Ú', Ugrave: 'Ù', Ucirc: 'Û', Uuml: 'Ü', Yacute: 'Ý',
};

function decodeEntities(str) {
  return String(str).replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (m, e) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      try { return String.fromCodePoint(code); } catch { return m; }
    }
    if (e in NAMED_ENTITIES) return NAMED_ENTITIES[e];
    const lower = e.toLowerCase();
    return lower in NAMED_ENTITIES ? NAMED_ENTITIES[lower] : m;
  });
}

function htmlToText(html) {
  const text = decodeEntities(
    String(html)
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<[^>]*>/g, '')
  );
  return text
    .replace(/\\(['"])/g, '$1')
    .replace(/[ \t\r\f\v ]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{2,}/g, '\n')
    .trim();
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const MEDIA_RE = /\.(jpe?g|png|gif|webp|mp3|wav|m4a|mp4|mov|webm)(\?.*)?$/i;

function extractMedia(html) {
  const out = [];
  for (const m of String(html).matchAll(/<a\s[^>]*href=["']([^"']+)["']/gi)) {
    let url = decodeEntities(m[1]);
    if (url.startsWith('//')) url = 'https:' + url;
    else if (url.startsWith('/')) url = BASE.replace(/\/$/, '') + url;
    else if (!/^https?:/i.test(url)) url = BASE + url;
    if (MEDIA_RE.test(url) && !out.includes(url)) out.push(url);
  }
  return out;
}

function findCorrectResponse(fragment) {
  const m = String(fragment).match(/<em\s+class=\\?["']?correct_response\\?["']?[^>]*>([\s\S]*?)<\/em>/i);
  return m ? htmlToText(m[1]) : null;
}

/** Find the response for clue id (e.g. "clue_J_1_1" or "clue_FJ") in either page layout. */
function findResponse(html, clueId) {
  // Current layout: <td id="clue_J_1_1_r" ...> ... <em class="correct_response">...</em>
  // The cell can contain nested tables (who answered), so search from the id up to the next clue.
  const curIdx = html.search(new RegExp(`\\bid=["']${escapeRe(clueId)}_r["']`, 'i'));
  if (curIdx >= 0) {
    let chunk = html.slice(curIdx, curIdx + 8000);
    const next = chunk.slice(10).search(/\bid=["']clue_/i);
    if (next >= 0) chunk = chunk.slice(0, next + 10);
    const r = findCorrectResponse(chunk);
    if (r) return r;
  }
  // Older layout: onmouseover="toggle('clue_J_1_1', 'clue_J_1_1_stuck', '...entity-encoded html...')"
  const old = html.match(new RegExp(`toggle\\(\\s*'${escapeRe(clueId)}'\\s*,\\s*'${escapeRe(clueId)}_stuck'\\s*,\\s*'([\\s\\S]*?)'\\s*\\)\\s*"`, 'i'));
  if (old) {
    const r = findCorrectResponse(decodeEntities(old[1]));
    if (r) return r;
  }
  return null;
}

const ROUND_IDS = ['jeopardy_round', 'double_jeopardy_round', 'final_jeopardy_round', 'tiebreaker_round'];

function sliceSection(html, id) {
  const start = html.search(new RegExp(`id=["']${id}["']`));
  if (start < 0) return null;
  let end = html.length;
  for (const other of ROUND_IDS) {
    if (other === id) continue;
    const re = new RegExp(`id=["']${other}["']`, 'g');
    re.lastIndex = start + 1;
    const m = re.exec(html);
    if (m && m.index > start && m.index < end) end = m.index;
  }
  return html.slice(start, end);
}

function parseValue(text) {
  const digits = String(text).replace(/[^0-9]/g, '');
  return digits ? parseInt(digits, 10) : null;
}

function parseRound(section, code) {
  const categories = [...section.matchAll(/<td\s+class=["']category_name["'][^>]*>([\s\S]*?)<\/td>/gi)]
    .map((m) => htmlToText(m[1]));
  const comments = [...section.matchAll(/<td\s+class=["']category_comments["'][^>]*>([\s\S]*?)<\/td>/gi)]
    .map((m) => htmlToText(m[1]));
  const cols = Math.max(categories.length, 6);
  const clues = Array.from({ length: cols }, () => Array(5).fill(null));

  const clueRe = new RegExp(`<td[^>]*\\bid=["']clue_${code}_(\\d+)_(\\d+)["'][^>]*>([\\s\\S]*?)</td>`, 'gi');
  let prevEnd = 0;
  let count = 0;
  for (const m of section.matchAll(clueRe)) {
    const col = parseInt(m[1], 10) - 1;
    const row = parseInt(m[2], 10) - 1;
    const before = section.slice(prevEnd, m.index);
    prevEnd = m.index + m[0].length;
    if (col < 0 || row < 0 || row > 4 || col >= cols) continue;

    let value = null;
    let dd = false;
    const valueMatches = [...before.matchAll(/class=["'](clue_value(?:_daily_double)?)["'][^>]*>([\s\S]*?)<\/td>/gi)];
    if (valueMatches.length) {
      const last = valueMatches[valueMatches.length - 1];
      dd = /daily_double/i.test(last[1]);
      value = parseValue(htmlToText(last[2]));
    }

    const clueId = `clue_${code}_${m[1]}_${m[2]}`;
    const text = htmlToText(m[3]);
    if (!text) continue;
    clues[col][row] = {
      text,
      response: findResponse(section, clueId) || '(response not recorded)',
      value: dd ? null : value,
      ddWager: dd ? value : undefined,
      dd,
      media: extractMedia(m[3]),
    };
    count++;
  }

  return {
    categories: Array.from({ length: cols }, (_, i) => ({ name: categories[i] || '', comment: comments[i] || '' })),
    clues,
    count,
  };
}

function parseFinal(section) {
  if (!section) return null;
  const cat = section.match(/<td\s+class=["']category_name["'][^>]*>([\s\S]*?)<\/td>/i);
  const comment = section.match(/<td\s+class=["']category_comments["'][^>]*>([\s\S]*?)<\/td>/i);
  const clue = section.match(/<td[^>]*\bid=["']clue_FJ["'][^>]*>([\s\S]*?)<\/td>/i);
  if (!clue) return null;
  return {
    category: cat ? htmlToText(cat[1]) : 'FINAL JEOPARDY!',
    comment: comment ? htmlToText(comment[1]) : '',
    text: htmlToText(clue[1]),
    response: findResponse(section, 'clue_FJ') || '(response not recorded)',
    media: extractMedia(clue[1]),
  };
}

/** Parse a J! Archive showgame.php page into our game format. Throws if nothing usable is found. */
function parseGame(html, gameId) {
  const titleM = html.match(/<div\s+id=["']game_title["'][^>]*>\s*<h1>([\s\S]*?)<\/h1>/i);
  const title = titleM ? htmlToText(titleM[1]) : `J! Archive game ${gameId}`;
  let airDate = null;
  const dateM = title.match(/([A-Z][a-z]+ \d{1,2}, \d{4})\s*$/);
  if (dateM) {
    const d = new Date(dateM[1] + ' 12:00:00 UTC');
    if (!isNaN(d)) airDate = d.toISOString().slice(0, 10);
  }
  const commentsM = html.match(/<div\s+id=["']game_comments["'][^>]*>([\s\S]*?)<\/div>/i);

  const rounds = {};
  const jSec = sliceSection(html, 'jeopardy_round');
  if (jSec) {
    const r = parseRound(jSec, 'J');
    if (r.count) rounds.J = { categories: r.categories, clues: r.clues };
  }
  const djSec = sliceSection(html, 'double_jeopardy_round');
  if (djSec) {
    const r = parseRound(djSec, 'DJ');
    if (r.count) rounds.DJ = { categories: r.categories, clues: r.clues };
  }
  const fj = parseFinal(sliceSection(html, 'final_jeopardy_round'));
  if (fj) rounds.FJ = fj;

  if (!rounds.J && !rounds.DJ) {
    const err = new Error(`Could not find any clues on the page for game ${gameId}. The game may not be archived yet, or J! Archive changed its page layout.`);
    err.code = 'PARSE_FAILED';
    throw err;
  }

  return {
    id: `jarchive-${gameId}`,
    source: 'J! Archive',
    sourceUrl: `${BASE}showgame.php?game_id=${gameId}`,
    jarchiveId: Number(gameId),
    title,
    airDate,
    comments: commentsM ? htmlToText(commentsM[1]) : '',
    rounds,
  };
}

function parseSeasonList(html) {
  const seasons = [];
  const seen = new Set();
  for (const m of html.matchAll(/showseason\.php\?season=([^"'&>\s]+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    const id = decodeEntities(m[1]);
    if (seen.has(id)) continue;
    seen.add(id);
    seasons.push({ id, name: htmlToText(m[2]) || `Season ${id}` });
  }
  return seasons;
}

function parseSeasonGames(html) {
  const games = [];
  const seen = new Set();
  for (const m of html.matchAll(/showgame\.php\?game_id=(\d+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    const id = Number(m[1]);
    if (seen.has(id)) continue;
    seen.add(id);
    const label = htmlToText(m[2]);
    const aired = label.match(/(\d{4}-\d{2}-\d{2})/);
    const show = label.match(/#\s*(\d+)/);
    games.push({ id, label, airDate: aired ? aired[1] : null, showNumber: show ? Number(show[1]) : null });
  }
  return games;
}

async function fetchText(url) {
  if (typeof fetch !== 'function') throw new Error('This needs Node.js 18 or newer (for built-in fetch).');
  const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT, Accept: 'text/html' } });
  if (!res.ok) throw new Error(`J! Archive returned HTTP ${res.status} for ${url}`);
  return res.text();
}

async function listSeasons() {
  return parseSeasonList(await fetchText(`${BASE}listseasons.php`));
}

async function listSeasonGames(seasonId) {
  return parseSeasonGames(await fetchText(`${BASE}showseason.php?season=${encodeURIComponent(seasonId)}`));
}

/**
 * Download one game, save it to gamesDir/jarchive-<id>.json and return a summary.
 * If parsing fails, the raw HTML is saved to gamesDir/_debug/ for troubleshooting.
 */
async function downloadGame(gameId, gamesDir) {
  return saveGame(await fetchGame(gameId, gamesDir), gamesDir);
}

/** Fetch and parse one game without saving it. With gamesDir, a page that can't be parsed is saved to _debug/. */
async function fetchGame(gameId, gamesDir) {
  const id = parseInt(gameId, 10);
  if (!id || id < 1) throw new Error(`"${gameId}" is not a valid J! Archive game id.`);
  const html = await fetchText(`${BASE}showgame.php?game_id=${id}`);
  try {
    return parseGame(html, id);
  } catch (err) {
    if (gamesDir) {
      const dbg = path.join(gamesDir, '_debug');
      fs.mkdirSync(dbg, { recursive: true });
      fs.writeFileSync(path.join(dbg, `game-${id}.html`), html);
      err.message += ` (Raw page saved to games/_debug/game-${id}.html)`;
    }
    throw err;
  }
}

function saveGame(game, gamesDir) {
  fs.mkdirSync(gamesDir, { recursive: true });
  const file = `${game.id}.json`;
  fs.writeFileSync(path.join(gamesDir, file), JSON.stringify(game, null, 2));
  return { file, ...summarize(game) };
}

/**
 * Find the game that aired after `after` ({ jarchiveId, airDate }). J! Archive numbers games roughly
 * in the order they were added, so this checks the next few ids and takes the first one that aired later.
 * have(id) returns a game already on disk (to skip downloading it again). Returns { game, file?, alreadyHad }.
 */
async function findNextGame(after, gamesDir, have = () => null, { tries = 8, delayMs = POLITE_DELAY_MS } = {}) {
  const start = Number(after.jarchiveId);
  if (!start) throw new Error('Only games downloaded from J! Archive know which game comes next.');
  let fetched = 0;
  for (let id = start + 1; id <= start + tries; id++) {
    const local = have(id);
    if (local) {
      if (!after.airDate || !local.airDate || local.airDate > after.airDate) return { game: local, alreadyHad: true };
      continue;
    }
    if (fetched++) await sleep(delayMs);
    let game;
    try { game = await fetchGame(id); } catch { continue; } // not archived yet, or not a full game
    if (after.airDate && game.airDate && game.airDate <= after.airDate) continue; // a rerun or an older game
    return { game, ...saveGame(game, gamesDir), alreadyHad: false };
  }
  throw new Error(`Couldn't find the game that aired after ${after.airDate || 'this one'} (checked J! Archive games ${start + 1}–${start + tries}). It may not be archived yet.`);
}

function summarize(game) {
  let clues = 0;
  for (const r of ['J', 'DJ']) {
    if (!game.rounds?.[r]) continue;
    for (const col of game.rounds[r].clues) for (const c of col) if (c) clues++;
  }
  return {
    id: game.id,
    title: game.title,
    airDate: game.airDate || null,
    source: game.source || 'custom',
    clues,
    hasDouble: !!game.rounds?.DJ,
    hasFinal: !!game.rounds?.FJ,
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

module.exports = {
  fetchGame,
  saveGame,
  findNextGame,
  BASE,
  POLITE_DELAY_MS,
  decodeEntities,
  htmlToText,
  parseGame,
  parseSeasonList,
  parseSeasonGames,
  listSeasons,
  listSeasonGames,
  downloadGame,
  summarize,
  sleep,
};
