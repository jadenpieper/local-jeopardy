#!/usr/bin/env node
'use strict';
/**
 * Download games from J! Archive into ./games
 *
 *   node download.js 8000 8001          download specific J! Archive game ids
 *   node download.js --seasons          list seasons
 *   node download.js --season 40        list the games in season 40
 *   node download.js --season 40 --random 3    download 3 random games from season 40
 *   node download.js --season 40 --latest 5    download the 5 most recent games from season 40
 *
 * The game id is the number at the end of a J! Archive game URL:
 *   https://j-archive.com/showgame.php?game_id=8000
 */

const path = require('path');
const archive = require('./lib/jarchive');

const GAMES_DIR = path.join(__dirname, 'games');
const args = process.argv.slice(2);

function opt(name) {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

async function downloadAll(ids) {
  let ok = 0;
  for (let i = 0; i < ids.length; i++) {
    if (i) await archive.sleep(archive.POLITE_DELAY_MS);
    try {
      const r = await archive.downloadGame(ids[i], GAMES_DIR);
      ok++;
      console.log(`✓ ${r.title}  (${r.clues} clues${r.hasFinal ? ' + Final' : ''})  →  games/${r.file}`);
    } catch (e) {
      console.error(`✗ game ${ids[i]}: ${e.message}`);
    }
  }
  console.log(`\nDownloaded ${ok} of ${ids.length}.`);
}

async function main() {
  if (!args.length || args.includes('-h') || args.includes('--help')) {
    console.log(require('fs').readFileSync(__filename, 'utf8').split('*/')[0].replace(/^[\s\S]*?\/\*\*/, '').replace(/^ \* ?/gm, ''));
    return;
  }
  if (args.includes('--seasons')) {
    const seasons = await archive.listSeasons();
    for (const s of seasons) console.log(`${String(s.id).padEnd(12)} ${s.name}`);
    return;
  }
  const season = opt('--season');
  if (season) {
    const games = await archive.listSeasonGames(season);
    if (!games.length) throw new Error(`No games found for season "${season}".`);
    const random = opt('--random');
    const latest = opt('--latest');
    if (random || latest) {
      const n = Math.max(1, parseInt(random || latest, 10) || 1);
      let pick;
      if (random) pick = [...games].sort(() => Math.random() - 0.5).slice(0, n);
      else pick = [...games].sort((a, b) => String(b.airDate).localeCompare(String(a.airDate))).slice(0, n);
      await downloadAll(pick.map((g) => g.id));
    } else {
      for (const g of games) console.log(`${String(g.id).padEnd(7)} ${g.label}`);
      console.log(`\n${games.length} games. Download with: node download.js <game id>`);
    }
    return;
  }
  const ids = args.filter((a) => /^\d+$/.test(a));
  if (!ids.length) throw new Error('Give one or more numeric game ids, or use --help.');
  await downloadAll(ids);
}

main().catch((e) => { console.error(e.message); process.exit(1); });
