#!/usr/bin/env node
'use strict';
/* Minimal test runner (no dependencies): node test/run.js */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const archive = require('../lib/jarchive');
const { Game } = require('../lib/game');

const tests = [];
const test = (name, fn) => tests.push({ name, fn });
const fixture = (f) => fs.readFileSync(path.join(__dirname, 'fixtures', f), 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sample = () => JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'games', 'sample-practice-game.json'), 'utf8'));

// ---------- parser ----------
test('parses current J! Archive layout', () => {
  const g = archive.parseGame(fixture('current-layout.html'), 9999);
  assert.strictEqual(g.title, 'Show #9999 - Friday, March 1, 2024');
  assert.strictEqual(g.airDate, '2024-03-01');
  assert.strictEqual(g.comments, 'Tournament semifinal.');
  const J = g.rounds.J;
  assert.strictEqual(J.categories[0].name, 'FIRST & LAST');
  assert.strictEqual(J.categories[0].comment, '(Ken: Both words.)');
  const first = J.clues[0][0];
  assert.deepStrictEqual([first.text, first.response, first.value, first.dd, first.media], ["It's the first letter", 'A', 200, false, []]);
  const dd = J.clues[1][0];
  assert.strictEqual(dd.dd, true);
  assert.strictEqual(dd.value, null);
  assert.strictEqual(dd.ddWager, 1500);
  assert.strictEqual(dd.response, 'carbon (C)');
  assert.deepStrictEqual(dd.media, ['https://www.j-archive.com/media/2024-03-01_J_02.jpg']);
  assert.strictEqual(J.clues[0][1], null, 'unrevealed clue is null');
  assert.strictEqual(J.clues[1][1].value, 400);
  assert.strictEqual(g.rounds.DJ.clues[0][0].response, 'double answer');
  assert.strictEqual(g.rounds.FJ.category, 'WORLD "LEADERS"');
  assert.strictEqual(g.rounds.FJ.text, 'The final clue');
  assert.strictEqual(g.rounds.FJ.response, 'The Final Answer');
});

test('parses older onmouseover layout', () => {
  const g = archive.parseGame(fixture('older-layout.html'), 4000);
  assert.strictEqual(g.airDate, '2002-01-10');
  assert.strictEqual(g.rounds.J.clues[0][0].response, 'the answer');
  assert.strictEqual(g.rounds.J.clues[0][0].value, 100);
  assert.strictEqual(g.rounds.J.clues[0][1].response, 'Rock & Roll');
  assert.strictEqual(g.rounds.DJ, undefined);
  assert.strictEqual(g.rounds.FJ.category, 'FINAL CAT');
  assert.strictEqual(g.rounds.FJ.response, 'Old Final');
});

test('rejects pages with no clues', () => {
  assert.throws(() => archive.parseGame('<html>nothing</html>', 1), /Could not find any clues/);
});

test('parses season lists', () => {
  const html = fixture('season.html');
  const games = archive.parseSeasonGames(html);
  assert.deepStrictEqual(games[0], { id: 8869, label: '#9000, aired 2023-09-11', airDate: '2023-09-11', showNumber: 9000 });
  assert.strictEqual(games.length, 2);
  const seasons = archive.parseSeasonList(html);
  assert.deepStrictEqual(seasons.map((s) => s.id), ['40', 'goattournament']);
});

// ---------- game logic ----------
function newGame(settings = {}) {
  const g = new Game({ buzzCollectMs: 20, buzzWindowMs: 300, finalAnswerMs: 5000, ...settings });
  g.loadGame(sample(), 'sample-practice-game.json');
  const a = g.join('Ann'), b = g.join('Bob'), c = g.join('Cy');
  return { g, a, b, c };
}

test('join, rejoin with token, full game', () => {
  const { g, a } = newGame();
  assert.strictEqual(g.join('', a.token).slot, 0);
  assert.throws(() => g.join('Dee'), /full/);
  g.kick(1);
  assert.strictEqual(g.join('Dee').slot, 1);
});

test('fastest reaction wins, not first arrival', async () => {
  const { g } = newGame();
  g.start();
  g.s.control = 0;
  g.selectClue(0, 0);
  g.arm();
  const seq = g.s.clue.armSeq;
  g.buzz(0, seq, 400);   // arrives first, slow reaction
  g.buzz(2, seq, 180);   // arrives second, faster reaction
  await sleep(40);
  assert.strictEqual(g.s.clue.buzzer, 2);
  g.judge(true);
  assert.strictEqual(g.s.players[2].score, 200);
  assert.strictEqual(g.s.control, 2);
  assert.strictEqual(g.s.clue.revealed, true);
  g.toBoard();
  assert.strictEqual(g.s.used['J:0:0'], true);
});

test('early buzz locks out briefly; wrong answer re-arms for others', async () => {
  const { g } = newGame();
  g.start();
  g.selectClue(0, 1);
  const early = g.buzz(1, -1, 0);
  assert.strictEqual(early.reason, 'early');
  g.arm();
  const seq = g.s.clue.armSeq;
  assert.strictEqual(g.buzz(1, seq, 10).reason, 'locked');
  g.buzz(0, seq, 50);
  await sleep(40);
  assert.strictEqual(g.s.clue.buzzer, 0);
  g.judge(false);
  assert.strictEqual(g.s.players[0].score, -400);
  assert.strictEqual(g.s.clue.armed, true, 're-armed');
  assert.notStrictEqual(g.s.clue.armSeq, seq);
  assert.strictEqual(g.buzz(0, g.s.clue.armSeq, 5).reason, 'already-tried');
});

test('buzz window times out', async () => {
  const { g } = newGame({ buzzWindowMs: 1000 });
  g.start();
  g.selectClue(3, 0);
  g.arm();
  g.settings.buzzWindowMs = 1000;
  clearTimeout(g.timers.window);
  g.timers.window = setTimeout(() => g.onWindowEnd(g.s.clue.armSeq), 30);
  await sleep(60);
  assert.strictEqual(g.s.clue.timeUp, true);
  assert.strictEqual(g.s.clue.armed, false);
  g.reveal();
  assert.strictEqual(g.s.clue.revealed, true);
});

test('daily double wager limits and scoring', () => {
  const { g } = newGame();
  g.start();
  g.setControl(1);
  g.selectClue(2, 3); // DD in sample game
  assert.strictEqual(g.s.phase, 'dd_wager');
  assert.strictEqual(g.s.clue.ddPlayer, 1);
  assert.throws(() => g.submitWager(0, 500), /not your Daily Double/);
  assert.throws(() => g.submitWager(1, 1001), /between \$5 and \$1,000/);
  g.submitWager(1, 1000);
  assert.strictEqual(g.s.phase, 'clue');
  assert.strictEqual(g.s.clue.buzzer, 1);
  assert.throws(() => g.arm(), /no buzzers/);
  g.judge(false);
  assert.strictEqual(g.s.players[1].score, -1000);
  assert.strictEqual(g.s.clue.revealed, true);
});

test('undo restores scores and phase', async () => {
  const { g } = newGame();
  g.start();
  g.selectClue(0, 0);
  g.arm();
  g.buzz(0, g.s.clue.armSeq, 10);
  await sleep(40);
  g.judge(true);
  assert.strictEqual(g.s.players[0].score, 200);
  g.undo();
  assert.strictEqual(g.s.players[0].score, 0);
  assert.strictEqual(g.s.clue.buzzer, 0);
  assert.strictEqual(g.s.clue.revealed, false);
});

test('double jeopardy: lowest score picks; final jeopardy flow', async () => {
  const { g } = newGame();
  g.start();
  g.s.players[0].score = 3000; g.s.players[1].score = -200; g.s.players[2].score = 1000;
  g.nextRound();
  assert.strictEqual(g.s.round, 'DJ');
  assert.strictEqual(g.s.control, 1);
  assert.deepStrictEqual(g.rowValues(), [400, 800, 1200, 1600, 2000]);
  g.nextRound();
  assert.strictEqual(g.s.phase, 'final_category');
  assert.deepStrictEqual(g.s.final.eligible, [0, 2]);
  assert.throws(() => g.submitWager(1, 0), /positive score/);
  assert.throws(() => g.submitWager(0, 3001), /between \$0 and \$3,000/);
  g.submitWager(0, 2000);
  g.submitWager(2, 1000);
  const displayView = g.view('display');
  assert.strictEqual(displayView.final.text, null, 'display does not see clue yet');
  assert.deepStrictEqual(displayView.final.wagers, {}, 'display does not see wagers');
  g.finalShowClue();
  g.submitFinalAnswer(0, 'What is the Eiffel Tower?');
  g.submitFinalAnswer(2, 'Big Ben');
  g.finalLock();
  assert.deepStrictEqual(g.s.final.order, [2, 0]);
  g.finalShowAnswer(2);
  assert.strictEqual(g.view('display').final.answers[2], 'Big Ben');
  assert.strictEqual(g.view('display').final.wagers[2], undefined);
  g.finalJudge(2, false);
  g.finalJudge(0, true);
  assert.strictEqual(g.s.players[0].score, 5000);
  assert.strictEqual(g.s.players[2].score, 0);
  g.finish();
  assert.strictEqual(g.s.phase, 'gameover');
});

test('views hide responses and tokens from non-hosts', () => {
  const { g } = newGame();
  g.start();
  g.selectClue(0, 0);
  const d = g.view('display');
  assert.strictEqual(d.clue.response, null);
  assert.ok(g.view('host').clue.response);
  assert.ok(!JSON.stringify(d).includes(g.s.players[0].token), 'no tokens in view');
  assert.strictEqual(d.board.cells[2][3].dd, undefined, 'display does not see DD locations');
  assert.strictEqual(g.view('host').board.cells[2][3].dd, true);
  g.selectClue; // noop
  g.toBoard();
  g.selectClue(2, 3);
  assert.strictEqual(g.view('player', 1).clue.text, null, 'DD clue hidden until wager');
});

test('serialize / restore round-trips', () => {
  const { g } = newGame();
  g.start();
  g.selectClue(1, 1);
  const saved = JSON.parse(JSON.stringify(g.serialize()));
  const g2 = new Game();
  g2.restore(saved, sample());
  assert.strictEqual(g2.s.phase, 'clue');
  assert.strictEqual(g2.s.players[0].name, 'Ann');
  assert.strictEqual(g2.slotForToken(g.s.players[2].token), 2);
});

(async () => {
  let failed = 0;
  for (const t of tests) {
    try { await t.fn(); console.log(`  ✓ ${t.name}`); }
    catch (e) { failed++; console.log(`  ✗ ${t.name}\n    ${e.stack.split('\n').slice(0, 3).join('\n    ')}`); }
  }
  console.log(`\n${tests.length - failed}/${tests.length} passed`);
  process.exit(failed ? 1 : 0);
})();
