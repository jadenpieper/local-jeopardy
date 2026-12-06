#!/usr/bin/env node
'use strict';
/* Minimal test runner (no dependencies): node test/run.js */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const archive = require('../lib/jarchive');
const { Game } = require('../lib/game');
const { Leaderboard, normalizeUid } = require('../lib/leaderboard');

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

test('Easy Host Mode opens buzzers as soon as a clue appears', async () => {
  const { g } = newGame();
  g.start();
  g.selectClue(0, 0);
  assert.strictEqual(g.s.clue.armed, false, 'off by default: host opens buzzers');
  g.toBoard({ markUsed: false });

  g.updateSettings({ easyHost: true });
  assert.strictEqual(g.settings.easyHost, true);
  const before = Date.now();
  g.selectClue(0, 0);
  const c = g.s.clue;
  assert.strictEqual(g.s.phase, 'clue');
  assert.strictEqual(c.armed, true, 'buzzers open without arm()');
  assert.ok(c.windowEnds - before >= g.settings.buzzWindowMs + 2000, 'ring-in time includes reading time');
  assert.strictEqual(g.buzz(1, -1, 0).reason, 'early', 'stale arm sequence still rejected');
  g.buzz(2, c.armSeq, 120);
  await sleep(40);
  assert.strictEqual(g.s.clue.buzzer, 2);
  g.judge(true);
  assert.strictEqual(g.s.players[2].score, 200);

  g.undo(); g.undo();
  assert.strictEqual(g.s.phase, 'board', 'one undo step back to the board');

  assert.strictEqual(g.readingTimeMs(''), 2000);
  assert.strictEqual(g.readingTimeMs('one two three four five six seven eight nine ten'), 4000);
  assert.strictEqual(g.readingTimeMs('word '.repeat(100)), 15000);
});

test('Easy Host Mode leaves Daily Doubles to the wager', () => {
  const { g } = newGame({ easyHost: true });
  g.start();
  const J = g.data.rounds.J;
  let dd = null;
  J.clues.forEach((col, ci) => col.forEach((cl, ri) => { if (cl && cl.dd && !dd) dd = [ci, ri]; }));
  assert.ok(dd, 'sample game has a Daily Double');
  g.selectClue(...dd);
  assert.strictEqual(g.s.phase, 'dd_wager');
  assert.strictEqual(g.s.clue.armed, false);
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

test('time-up sounds when the player who rang in runs out of time; correct sounds on a right answer', async () => {
  const { g } = newGame({ answerWindowMs: 60 });
  g.start();
  g.selectClue(0, 0);
  g.arm();
  g.buzz(1, g.s.clue.armSeq, 100);
  await sleep(40);
  assert.strictEqual(g.s.clue.buzzer, 1);
  assert.strictEqual(g.s.fx.type, 'buzz');
  await sleep(80);
  assert.strictEqual(g.s.clue.answerTimeUp, true);
  assert.strictEqual(g.s.fx.type, 'timeup');
  assert.strictEqual(g.s.clue.buzzer, 1, 'host still judges');
  g.judge(true);
  assert.strictEqual(g.s.fx.type, 'correct');

  // Judged in time: no time-up afterwards
  g.toBoard();
  g.selectClue(0, 1);
  g.arm();
  g.buzz(2, g.s.clue.armSeq, 100);
  await sleep(40);
  g.judge(true);
  await sleep(80);
  assert.strictEqual(g.s.fx.type, 'correct');
  assert.ok(!g.s.clue.answerTimeUp);
});

test('intro music plays at the start only when there is an intro file, and the host can skip it', () => {
  const a = newGame().g;
  a.start();
  assert.strictEqual(a.view('display').intro, false, 'no intro file: no intro');
  assert.strictEqual(a.s.fx.type, 'round');

  const { g } = newGame();
  g.introAvailable = () => true;
  g.start();
  assert.strictEqual(g.s.fx.type, 'intro');
  assert.strictEqual(g.view('display').intro, true);
  assert.strictEqual(g.view('host').intro, true);
  g.skipIntro();
  assert.strictEqual(g.view('display').intro, false);
  g.skipIntro(); // harmless twice

  const { g: h } = newGame();
  h.introAvailable = () => true;
  h.start();
  h.selectClue(0, 0);
  assert.strictEqual(h.s.intro, false, 'picking the first clue ends the intro');
});

function hostlessGame() {
  const { g, a, b, c } = newGame({ hostless: true, answerWindowMs: 5000 });
  g.delays = { board: 30, nobody: 30, round: 30, fjClue: 30, fjNext: 30, fjEnd: 30, judge: 0 };
  return { g, a, b, c };
}

test('hostless (response shown right away): player in control picks, rings in, reveals with a second press, judges themselves', async () => {
  const { g } = hostlessGame();
  g.updateSettings({ hostlessHideResponse: false });
  assert.throws(() => newGame().g.playerSelect(0, 0, 0), /host picks/);
  g.playerStart();
  g.setControl(0);
  assert.throws(() => g.playerSelect(1, 0, 0), /Ann's pick/);
  g.playerSelect(0, 0, 0);
  const c = g.s.clue;
  assert.strictEqual(c.armed, true, 'buzzers open by themselves');
  g.buzz(1, c.armSeq, 100);
  await sleep(40);
  assert.strictEqual(c.buzzer, 1);
  assert.strictEqual(g.buzz(1, c.armSeq, 0).reason, 'answering', 'accidental double tap ignored');
  c.buzzAt -= 1000;
  assert.strictEqual(g.buzz(2, c.armSeq, 0).reason, 'closed', 'others cannot reveal');
  assert.strictEqual(g.buzz(1, c.armSeq, 0).reason, 'revealed');
  assert.strictEqual(c.revealed, true);
  assert.strictEqual(g.view('display').clue.response, c.response, 'TV shows the response');
  assert.strictEqual(g.view('display').clue.awaitJudge, 1);
  assert.throws(() => g.selfJudge(2, true), /nothing for you to judge/);
  g.selfJudge(1, true);
  assert.strictEqual(g.s.players[1].score, 200);
  assert.strictEqual(g.s.control, 1, 'right answer takes control');
  assert.strictEqual(g.s.fx.type, 'correct');
  await sleep(60);
  assert.strictEqual(g.s.phase, 'board', 'back to the board by itself');
  assert.strictEqual(g.s.used['J:0:0'], true);

  // Wrong answer: lose the value; the response is already out, so the clue ends.
  g.playerSelect(1, 0, 1);
  g.buzz(2, g.s.clue.armSeq, 100);
  await sleep(40);
  g.s.clue.buzzAt -= 1000;
  g.buzz(2, g.s.clue.armSeq, 0);
  g.selfJudge(2, false);
  assert.strictEqual(g.s.players[2].score, -400);
  assert.strictEqual(g.s.control, 1);
  await sleep(60);
  assert.strictEqual(g.s.phase, 'board');
});

test('hostless (default): response stays hidden until someone is right or everyone has tried', async () => {
  const { g } = hostlessGame();
  assert.strictEqual(g.settings.hostlessHideResponse, true, 'on by default');
  g.start();
  g.setControl(0);
  g.playerSelect(0, 0, 0);
  const c = g.s.clue;
  const ringIn = async (slot) => { g.buzz(slot, c.armSeq, 100); await sleep(40); c.buzzAt -= 1000; return g.buzz(slot, c.armSeq, 0).reason; };

  assert.strictEqual(await ringIn(1), 'revealed');
  assert.strictEqual(c.revealed, false, 'not on the TV');
  assert.strictEqual(g.view('display').clue.response, null);
  assert.strictEqual(g.view('player', 2).clue.response, null, 'other players cannot see it');
  assert.strictEqual(g.view('player', 1).clue.response, c.response, 'the answerer sees it on their phone');
  g.selfJudge(1, false);
  assert.strictEqual(g.s.players[1].score, -200);
  assert.strictEqual(c.armed, true, 'buzzers reopen for the others');
  assert.strictEqual(c.revealed, false);
  assert.strictEqual(g.buzz(1, c.armSeq, 0).ok, false, 'Bob is out');

  assert.strictEqual(await ringIn(2), 'revealed');
  g.selfJudge(2, true);
  assert.strictEqual(g.s.players[2].score, 200);
  assert.strictEqual(c.revealed, true, 'right answer shows it on the TV');
  assert.strictEqual(g.view('display').clue.response, c.response);
  await sleep(60);
  assert.strictEqual(g.s.phase, 'board');

  // Everyone wrong: shown on the TV after the last one.
  g.playerSelect(2, 1, 0);
  const d = g.s.clue;
  for (const slot of [0, 1, 2]) {
    g.buzz(slot, d.armSeq, 100); await sleep(40); d.buzzAt -= 1000; g.buzz(slot, d.armSeq, 0);
    assert.strictEqual(d.revealed, false);
    g.selfJudge(slot, false);
  }
  assert.strictEqual(d.revealed, true, 'all wrong: shown on the TV');
  assert.deepStrictEqual(d.result, { slot: 2, correct: false });
});

test('hostless: right/wrong only counts a moment after the response appears', async () => {
  const { g } = hostlessGame();
  g.delays.judge = 80;
  g.start();
  g.setControl(0);
  g.playerSelect(0, 0, 0);
  const c = g.s.clue;
  g.buzz(1, c.armSeq, 100); await sleep(40); c.buzzAt -= 1000; g.buzz(1, c.armSeq, 0);
  assert.ok(g.view('player', 1).clue.judgeIn > 0, 'phone is told to wait');
  assert.throws(() => g.selfJudge(1, true), /Hang on/);
  await sleep(100);
  g.selfJudge(1, true);
  assert.strictEqual(g.s.players[1].score, 200);
});

test('hostless: nobody rings in, Daily Double, and the round moves on by itself', async () => {
  const { g } = hostlessGame();
  g.start();
  g.setControl(0);
  g.playerSelect(0, 3, 0);
  clearTimeout(g.timers.window);
  g.onWindowEnd(g.s.clue.armSeq);
  assert.strictEqual(g.s.clue.revealed, true, 'response shown when nobody rings in');
  await sleep(60);
  assert.strictEqual(g.s.phase, 'board');

  g.playerSelect(0, 2, 3); // Daily Double
  assert.strictEqual(g.s.phase, 'dd_wager');
  g.submitWager(0, 500);
  g.s.clue.buzzAt -= 1000;
  assert.strictEqual(g.buzz(0, 0, 0).reason, 'revealed');
  g.selfJudge(0, true);
  assert.strictEqual(g.s.players[0].score, 500);
  await sleep(60);

  // Clear the rest of the round: Double Jeopardy! starts by itself.
  for (let col = 0; col < 6; col++) for (let row = 0; row < 5; row++) if (col !== 5 || row !== 4) g.s.used[`J:${col}:${row}`] = true;
  g.playerSelect(g.s.control, 5, 4);
  clearTimeout(g.timers.window);
  g.onWindowEnd(g.s.clue.armSeq);
  await sleep(120);
  assert.strictEqual(g.s.round, 'DJ', 'next round started by itself');
  assert.strictEqual(g.s.phase, 'board');
});

test('hostless Final Jeopardy!: clue after wagers, players judge in order, response last', async () => {
  const { g } = hostlessGame();
  g.start();
  g.s.players[0].score = 3000; g.s.players[1].score = 1000; g.s.players[2].score = 2000;
  g.nextRound(); g.nextRound();
  assert.strictEqual(g.s.phase, 'final_category');
  g.submitWager(0, 100); g.submitWager(1, 1000);
  await sleep(60);
  assert.strictEqual(g.s.phase, 'final_category', 'waits for every wager');
  g.submitWager(2, 2000);
  await sleep(60);
  assert.strictEqual(g.s.phase, 'final_clue', 'clue shown by itself');
  g.submitFinalAnswer(0, 'a'); g.submitFinalAnswer(1, 'b'); g.submitFinalAnswer(2, 'c');
  g.finalLock();
  const f = g.s.final;
  assert.deepStrictEqual(f.order, [1, 2, 0], 'lowest score first');
  assert.strictEqual(g.view('display').final.spotlight, 1);
  assert.strictEqual(g.view('display').final.response, null, 'correct response hidden on TV');
  assert.strictEqual(g.view('player', 1).final.response, f.response, 'judging player sees it privately');
  assert.strictEqual(g.view('player', 0).final.response, null);
  assert.throws(() => g.selfJudge(0, true), /not your turn/);
  g.selfJudge(1, true);
  assert.strictEqual(g.s.players[1].score, 2000);
  await sleep(60);
  assert.strictEqual(g.view('display').final.spotlight, 2);
  g.selfJudge(2, false);
  await sleep(60);
  g.selfJudge(0, true);
  await sleep(60);
  assert.strictEqual(g.s.final.responseShown, true, 'correct response shown at the end');
  assert.strictEqual(g.view('display').final.response, f.response);
  await sleep(60);
  assert.strictEqual(g.s.phase, 'gameover');
});

test('hostless: host console does not show where the Daily Doubles are', () => {
  const { g } = newGame();
  g.start();
  const marked = (v) => v.board.cells.flat().filter((x) => x.dd).length;
  assert.ok(marked(g.view('host')) > 0, 'normal games mark them for the host');
  g.updateSettings({ hostless: true });
  assert.strictEqual(marked(g.view('host')), 0);
  assert.strictEqual(marked(g.view('display')), 0);
});

test('easier-to-read clues setting reaches every screen', () => {
  const { g } = newGame();
  assert.strictEqual(g.view('display').readableText, false, 'off by default');
  g.updateSettings({ readableText: true });
  for (const v of [g.view('display'), g.view('host'), g.view('player', 0)]) assert.strictEqual(v.readableText, true);
});

test('max players can be changed; seats with players cannot be removed', () => {
  const { g } = newGame();
  g.updateSettings({ maxPlayers: 5 });
  assert.strictEqual(g.s.players.length, 5);
  assert.strictEqual(g.view('display').players.length, 5);
  assert.strictEqual(g.join('Dee').slot, 3);
  assert.throws(() => g.updateSettings({ maxPlayers: 3 }), /Dee \(seat 4\) is still in the game/);
  g.kick(3);
  g.updateSettings({ maxPlayers: 3 });
  assert.strictEqual(g.s.players.length, 3);
  assert.throws(() => g.updateSettings({ maxPlayers: 0 }), /between 1 and 8/);
  assert.throws(() => g.updateSettings({ maxPlayers: 9 }), /between 1 and 8/);
  const g2 = new Game();
  g2.restore(JSON.parse(JSON.stringify(g.serialize())), sample());
  assert.strictEqual(g2.settings.maxPlayers, 3);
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

test('double jeopardy: lowest score picks; final jeopardy flow (classic rules)', async () => {
  const { g } = newGame({ casualFinal: false });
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

test('Fuck, Marry, Kill: off by default; names asked for at the start, hidden through the round, drawn before Double Jeopardy!', () => {
  const off = newGame().g;
  off.start();
  assert.strictEqual(off.s.phase, 'board', 'no names unless the setting is on');
  off.nextRound();
  assert.strictEqual(off.s.round, 'DJ', 'no break unless the setting is on');

  const { g } = newGame({ fmkBreak: true });
  g.start();
  assert.strictEqual(g.s.phase, 'fmk_names', 'names come before the Jeopardy! board');
  assert.strictEqual(g.s.round, 'J');
  assert.strictEqual(g.view('display').fmk.per, 1);
  assert.throws(() => g.selectClue(0, 0), /board/);
  assert.throws(() => g.nextRound(), /Collect the names/);
  assert.throws(() => g.submitFmk(0, ['']), /Type a name/);
  assert.throws(() => g.submitFmk(0, ['A', 'B']), /Type a name/);
  g.submitFmk(0, ['Gonzo']);
  g.submitFmk(1, ['  the   Moon ']);
  const d = g.view('display');
  assert.deepStrictEqual(d.fmk.sent, [0, 1]);
  assert.deepStrictEqual(d.fmk.waiting, [2]);
  assert.ok(!JSON.stringify(d).includes('Gonzo') && !JSON.stringify(g.view('host')).includes('Gonzo'), 'nobody sees the names');
  assert.deepStrictEqual(g.view('player', 0).fmk.mine, ['Gonzo'], 'you see your own');
  assert.strictEqual(g.view('player', 1).fmk.mine[0], 'the Moon');
  g.submitFmk(2, ['A toaster']);
  assert.strictEqual(g.s.phase, 'board', 'last one in starts the round');
  assert.strictEqual(g.view('display').fmk, undefined, 'nothing about the names during the round');
  assert.throws(() => g.submitFmk(0, ['Late']), /Not taking names/);
  g.s.players[1].score = -400;
  g.nextRound();
  assert.strictEqual(g.s.phase, 'fmk', 'break before Double Jeopardy!');
  assert.deepStrictEqual([...g.s.fmk.picks].sort(), ['A toaster', 'Gonzo', 'the Moon']);
  assert.ok(!JSON.stringify(g.view('display').fmk).includes('subs'), 'who wrote which stays hidden');
  g.nextRound();
  assert.strictEqual(g.s.round, 'DJ');
  assert.strictEqual(g.s.phase, 'board');
  assert.strictEqual(g.s.control, 1, 'lowest score still picks first in Double Jeopardy!');
  assert.strictEqual(g.s.fmk, null);
});

test('Fuck, Marry, Kill: 2 players send two names each; host can start without waiting and redraw; no names means no break', () => {
  const two = () => { const g = new Game({ fmkBreak: true, maxPlayers: 2 }); g.loadGame(sample(), 'x.json'); g.join('Ann'); g.join('Bob'); g.start(); return g; };
  const g = two();
  assert.strictEqual(g.s.fmk.per, 2);
  assert.throws(() => g.submitFmk(0, ['Only one']), /Type 2 names/);
  g.submitFmk(0, ['Shrek', 'shrek']);
  g.fmkStartRound(); // host doesn't wait for Bob
  assert.strictEqual(g.s.phase, 'board');
  g.nextRound();
  assert.strictEqual(g.s.phase, 'fmk');
  assert.ok(g.s.fmk.picks.length === 3 && g.s.fmk.picks.every((n) => /shrek/i.test(n)), 'fewer than three names: repeats fill in');
  g.fmkDraw();
  assert.strictEqual(g.s.fmk.picks.length, 3, 'redraw');
  g.undo();
  assert.strictEqual(g.s.phase, 'board', 'undo goes back to the Jeopardy! board');
  assert.strictEqual(g.s.round, 'J');

  const jo = new Game({ fmkBreak: true });
  jo.loadGame(sample(), 'x.json');
  jo.join('Ann'); jo.join('Bob'); jo.join('Joy-Con Jo', null, undefined, { noPhone: true });
  jo.start();
  assert.deepStrictEqual(jo.s.fmk.who, [0, 1], 'a player without a phone is not asked for names');
  assert.strictEqual(jo.s.fmk.per, 2, 'so the two phones send two each');
  jo.submitFmk(0, ['A', 'B']); jo.submitFmk(1, ['C', 'D']);
  assert.strictEqual(jo.s.phase, 'board', 'and nobody waits on them');
  const solo = new Game({ fmkBreak: true });
  solo.loadGame(sample(), 'x.json');
  solo.join('Joy-Con Jo', null, undefined, { noPhone: true });
  solo.start();
  assert.strictEqual(solo.s.phase, 'board', 'no phones at all: no names asked for');

  const none = two();
  none.fmkStartRound();
  none.nextRound();
  assert.strictEqual(none.s.round, 'DJ', 'nobody sent a name: no break');
});

test('hostless: players start Double Jeopardy! from their phones and move on from the break', () => {
  const { g } = newGame({ hostless: true, fmkBreak: true });
  assert.throws(() => g.playerNextRound(0), /Jeopardy! board/);
  g.playerStart();
  assert.strictEqual(g.s.phase, 'fmk_names');
  assert.throws(() => g.playerNextRound(0), /Jeopardy! board/, 'not while names are being collected');
  g.submitFmk(0, ['Gonzo']);
  g.playerFmkNext(0); // "Start without waiting"
  assert.strictEqual(g.s.phase, 'board');
  assert.ok(g.view('player', 0).rounds.includes('DJ'), 'phones know there is a Double Jeopardy! round');
  g.playerNextRound(2);
  assert.strictEqual(g.s.phase, 'fmk');
  assert.strictEqual(g.s.fmk.picks.length, 3);
  g.delays.fmkMin = 60000;
  assert.throws(() => g.playerFmkNext(1), /moment/, 'a stray tap does not skip the names');
  g.delays.fmkMin = 0;
  g.playerFmkNext(1);
  assert.strictEqual(g.s.round, 'DJ');
  assert.throws(() => g.playerNextRound(0), /Jeopardy! board/, 'only from the first round');
  const hosted = newGame().g;
  hosted.start();
  assert.throws(() => hosted.playerNextRound(0), /host/);
});

// ---------- leaderboard ----------
function leaderGame(lb, uids = ['ann', 'bob', 'cy']) {
  const g = new Game({ buzzCollectMs: 20, buzzWindowMs: 300 });
  g.records = lb;
  g.loadGame(sample(), 'sample-practice-game.json');
  uids.forEach((u, i) => g.join(['Ann', 'Bob', 'Cy'][i], null, undefined, { uid: u }));
  return g;
}
function playTo(g, scores) {
  g.start();
  scores.forEach((sc, i) => { g.s.players[i].score = sc; });
  g.finish();
}

test('player ids: normalized, unique within a game, kept on redraw, editable by the host', () => {
  assert.strictEqual(normalizeUid('  Big Al!! '), 'big-al');
  assert.strictEqual(normalizeUid('***'), '');
  const g = new Game();
  const a = g.join('Ann', null, undefined, { uid: 'ANN' });
  assert.strictEqual(g.s.players[0].uid, 'ann');
  assert.throws(() => g.join('Imposter', null, undefined, { uid: 'Ann' }), /already in this game/);
  assert.throws(() => g.join('Q', null, undefined, { uid: '???' }), /letters, numbers/);
  g.join('', a.token, { data: 'data:image/png;base64,AAAA', w: 10, h: 5 });
  assert.strictEqual(g.s.players[0].uid, 'ann', 'redrawing keeps the id');
  g.join('Bob');
  g.setUid(1, 'Bobby');
  assert.strictEqual(g.view('display').players[1].uid, 'bobby');
  assert.throws(() => g.setUid(1, 'ann'), /already in this game/);
  g.setUid(1, '');
  assert.strictEqual(g.s.players[1].uid, undefined);
});

test('leaderboard: winner gets the win and their score as winnings; others just a game played', () => {
  const lb = new Leaderboard(null);
  const g = leaderGame(lb);
  playTo(g, [12000, 30000, -400]);
  const t = Object.fromEntries(lb.totals().map((x) => [x.uid, x]));
  assert.deepStrictEqual([t.bob.played, t.bob.wins, t.bob.winnings], [1, 1, 30000]);
  assert.deepStrictEqual([t.ann.played, t.ann.wins, t.ann.winnings], [1, 0, 0], 'second place keeps nothing');
  assert.deepStrictEqual([t.cy.played, t.cy.wins, t.cy.winnings], [1, 0, 0]);
  assert.strictEqual(lb.totals()[0].uid, 'bob');
  assert.deepStrictEqual(g.view('display').champStats, { 1: { uid: 'bob', wins: 1, winnings: 30000, played: 1 } }, 'TV gets the champion\'s totals');

  // Next game: last game's champion picks first, and totals add up (non-consecutive wins too).
  const g2 = leaderGame(lb, ['cy', 'ann', 'bob']);
  g2.start();
  assert.strictEqual(g2.s.control, 2, 'returning champion (bob, seat 3) picks the first clue');
  assert.strictEqual(g2.view('display').returningChamp, 2);
  g2.s.players[2].score = 5000; g2.s.players[0].score = 1000;
  g2.finish();
  const g3 = leaderGame(lb);
  playTo(g3, [0, 20000, 0]);
  assert.deepStrictEqual(lb.stats('bob'), { ...lb.stats('bob'), played: 3, wins: 3, winnings: 55000 });
  assert.deepStrictEqual(g3.view('display').champStats[1], { uid: 'bob', wins: 3, winnings: 55000, played: 3 });
});

test('leaderboard: ties are co-champions; nobody above $0 means no winner; players without an id are skipped', () => {
  const lb = new Leaderboard(null);
  playTo(leaderGame(lb), [8000, 8000, 100]);
  assert.deepStrictEqual(lb.lastChampions().sort(), ['ann', 'bob']);
  assert.strictEqual(lb.stats('ann').winnings, 8000);
  assert.strictEqual(lb.stats('bob').wins, 1);
  const lb2 = new Leaderboard(null);
  const g = leaderGame(lb2);
  playTo(g, [0, -200, 0]);
  assert.deepStrictEqual(lb2.lastChampions(), []);
  assert.strictEqual(lb2.stats('ann').played, 1);
  assert.deepStrictEqual(g.view('display').champStats, {});
  const lb3 = new Leaderboard(null);
  playTo(leaderGame(lb3, ['ann', '', 'cy']), [100, 9000, 50]);
  assert.deepStrictEqual(lb3.totals().map((t) => t.uid).sort(), ['ann', 'cy'], 'no id, no record');
  assert.deepStrictEqual(lb3.lastChampions(), [], 'the winner had no id');
});

test('leaderboard: undoing the end of a game takes the result back; finishing again counts once', () => {
  const lb = new Leaderboard(null);
  const g = leaderGame(lb);
  playTo(g, [5000, 1000, 0]);
  assert.strictEqual(lb.stats('ann').wins, 1);
  g.undo();
  assert.strictEqual(lb.totals().length, 0, 'undo removed the result');
  g.s.players[1].score = 9000;
  g.finish();
  g.undo(); g.finish(); // and again
  assert.strictEqual(lb.stats('bob').wins, 1);
  assert.strictEqual(lb.stats('bob').winnings, 9000);
  assert.strictEqual(lb.stats('ann').wins, 0);
  assert.strictEqual(lb.stats('ann').played, 1);
});

test('leaderboard: saved to and read back from its file', () => {
  const file = path.join(require('os').tmpdir(), `jeopardy-lb-${process.pid}.json`);
  try {
    const lb = new Leaderboard(file);
    playTo(leaderGame(lb), [100, 200, 300]);
    const again = new Leaderboard(file);
    assert.deepStrictEqual(again.stats('cy'), lb.stats('cy'));
    assert.deepStrictEqual(again.lastChampions(), ['cy']);
  } finally { try { fs.unlinkSync(file); } catch {} }
});

test('casual Final Jeopardy!: everyone plays, negative can wager up to |score|-1, $0 cannot wager', () => {
  const { g } = newGame();
  assert.strictEqual(g.settings.casualFinal, true, 'on by default');
  g.start();
  g.s.players[0].score = 3000; g.s.players[1].score = -500; g.s.players[2].score = 0;
  g.nextRound(); g.nextRound();
  assert.strictEqual(g.s.phase, 'final_category');
  assert.deepStrictEqual(g.s.final.eligible, [0, 1, 2]);
  assert.strictEqual(g.finalMaxWager(1), 499);
  assert.strictEqual(g.finalMaxWager(2), 0);
  assert.throws(() => g.submitWager(1, 500), /between \$0 and \$499/);
  assert.throws(() => g.submitWager(2, 1), /can't wager/);
  g.submitWager(1, 499);
  g.submitWager(2, 0);
  const pv = g.view('player', 2);
  assert.strictEqual(pv.me.finalMax, 0);
  assert.strictEqual(pv.me.finalEligible, true);
  assert.deepStrictEqual(g.view('display').final.needWager, [0, 1]);
  g.finalShowClue();
  g.submitFinalAnswer(1, 'Eiffel Tower');
  g.submitFinalAnswer(2, 'Eiffel Tower');
  g.finalLock();
  g.finalJudge(1, true);
  assert.strictEqual(g.s.players[1].score, -1, 'best case is -$1');
  g.finalJudge(2, true);
  assert.strictEqual(g.s.players[2].score, 0, '$0 player answers but nothing changes');
  // A player at -$1 can wager nothing
  g.s.players[0].score = -1;
  assert.strictEqual(g.finalMaxWager(0), 0);
});

test('drawn Final Jeopardy! responses: on by default, private until shown on the TV', () => {
  const { g } = newGame();
  assert.strictEqual(g.settings.drawFinal, true, 'on by default');
  g.start();
  g.s.players[0].score = 1000; g.s.players[1].score = 500; g.s.players[2].score = 200;
  g.nextRound(); g.nextRound();
  assert.strictEqual(g.s.final.draw, true);
  assert.strictEqual(g.view('player', 0).final.draw, true, 'phones know to show the drawing pad');
  const png = 'data:image/png;base64,iVBORw0KGgo=';
  assert.throws(() => g.submitFinalDrawing(0, { data: png, w: 10, h: 10 }), /closed/, 'not before the clue');
  g.finalShowClue();
  g.submitFinalDrawing(0, { data: png, w: 300, h: 100 });
  g.submitFinalDrawing(1, { data: png, w: 200, h: 80 });
  g.submitFinalDrawing(1, null); // cleared the pad
  assert.throws(() => g.submitFinalDrawing(2, { data: 'data:text/html;base64,AAAA', w: 1, h: 1 }), /could not be read/);
  assert.throws(() => g.submitFinalDrawing(2, { data: 'data:image/png;base64,' + 'A'.repeat(1000000), w: 1, h: 1 }), /too large/);

  const host = g.view('host').final;
  assert.deepStrictEqual(Object.keys(host.drawings), ['0']);
  assert.strictEqual(host.drawings[0].w, 300);
  assert.deepStrictEqual(host.answered, [0]);
  assert.deepStrictEqual(Object.keys(g.view('display').final.drawings), [], 'TV cannot see it yet');
  assert.deepStrictEqual(Object.keys(g.view('player', 1).final.drawings), []);
  assert.ok(g.finalDrawingFor(0, true), 'host may fetch it');
  assert.strictEqual(g.finalDrawingFor(0, false), null, 'others may not');

  g.finalLock();
  g.finalShowAnswer(0);
  assert.deepStrictEqual(Object.keys(g.view('display').final.drawings), ['0'], 'shown on TV');
  assert.ok(g.finalDrawingFor(0, false));
  assert.strictEqual(g.finalDrawingFor(1, false), null, 'cleared drawing stays gone');
  assert.throws(() => g.submitFinalDrawing(0, { data: png, w: 1, h: 1 }), /closed/, 'locked after time');

  const g2 = new Game();
  g2.restore(JSON.parse(JSON.stringify(g.serialize())), sample());
  assert.ok(g2.finalDrawingFor(0, false), 'survives a server restart');
});

test('typed Final Jeopardy! responses when drawing is turned off', () => {
  const { g } = newGame();
  g.updateSettings({ drawFinal: false });
  g.start();
  g.s.players[0].score = 1000;
  g.nextRound(); g.nextRound();
  assert.strictEqual(g.view('player', 0).final.draw, false);
  g.updateSettings({ drawFinal: true });
  assert.strictEqual(g.s.final.draw, false, 'setting applies from the next Final Jeopardy!');
  g.finalShowClue();
  g.submitFinalAnswer(0, 'Paris');
  assert.deepStrictEqual(g.view('host').final.answered, [0]);
});

test('drawn names: join with drawing, update, served version, cleared on kick', () => {
  const g = new Game();
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==';
  const r = g.join('', null, { data: png, w: 300, h: 100 });
  assert.strictEqual(g.s.players[r.slot].name, 'Player 1', 'drawn-only gets a text fallback');
  let v = g.view('display').players[r.slot];
  assert.ok(v.sigV > 0);
  assert.strictEqual(v.sigW, 300);
  const v1 = v.sigV;
  g.join('Ann', r.token, { data: png, w: 200, h: 100 });
  v = g.view('display').players[r.slot];
  assert.ok(v.sigV > v1, 'new version after redraw');
  assert.strictEqual(v.name, 'Ann');
  g.join('Ann', r.token, null);
  assert.strictEqual(g.view('display').players[r.slot].sigV, null, 'typed name removes drawing');
  g.join('', r.token, { data: png, w: 10, h: 10 });
  assert.throws(() => g.join('X', null, { data: 'data:text/html;base64,AAAA', w: 1, h: 1 }), /could not be read/);
  assert.throws(() => g.join('', null), /Draw your name/);
  g.kick(r.slot);
  assert.strictEqual(g.sigs[r.slot], undefined);
  const saved = JSON.parse(JSON.stringify(g.serialize()));
  assert.ok('sigs' in saved);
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

test('download next game: skips missing and older games, takes the first that aired later', async () => {
  const os = require('os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jnext-'));
  const page = (date) => fixture('current-layout.html').replace(/<h1>[^<]*<\/h1>/, `<h1>Show #1 - ${date}</h1>`);
  const pages = {
    101: '<html><body>This game is not archived yet.</body></html>',
    102: page('Monday, January 1, 2024'), // older: a rerun / out-of-order id
    103: page('Tuesday, March 5, 2024'),
  };
  const asked = [];
  const realFetch = global.fetch;
  global.fetch = async (url) => {
    const id = Number(String(url).match(/game_id=(\d+)/)[1]);
    asked.push(id);
    return { ok: true, status: 200, text: async () => pages[id] || '' };
  };
  try {
    const r = await archive.findNextGame({ jarchiveId: 100, airDate: '2024-03-01' }, dir, () => null, { delayMs: 0 });
    assert.strictEqual(r.game.jarchiveId, 103);
    assert.strictEqual(r.alreadyHad, false);
    assert.ok(fs.existsSync(path.join(dir, 'jarchive-103.json')), 'saved');
    assert.ok(!fs.existsSync(path.join(dir, 'jarchive-102.json')), 'older game not saved');
    assert.deepStrictEqual(asked, [101, 102, 103]);

    // Already on disk: no download.
    asked.length = 0;
    const have = (id) => (id === 101 ? { id: 'jarchive-101', jarchiveId: 101, airDate: '2024-03-04', title: 'x' } : null);
    const r2 = await archive.findNextGame({ jarchiveId: 100, airDate: '2024-03-01' }, dir, have, { delayMs: 0 });
    assert.strictEqual(r2.alreadyHad, true);
    assert.strictEqual(r2.game.jarchiveId, 101);
    assert.deepStrictEqual(asked, []);

    await assert.rejects(archive.findNextGame({ jarchiveId: 100, airDate: '2025-01-01' }, dir, () => null, { delayMs: 0, tries: 3 }), /Couldn't find the game that aired after/);
    await assert.rejects(archive.findNextGame({ airDate: '2024-01-01' }, dir), /Only games downloaded from J! Archive/);
  } finally {
    global.fetch = realFetch;
  }
});

// ---------- controllers (public/common.js) ----------
function loadClient() {
  const vm = require('vm');
  const ctx = { window: {}, navigator: {}, console, setInterval: () => 0, performance: { now: () => 0 } };
  ctx.window.addEventListener = () => {};
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'common.js'), 'utf8'), ctx);
  const J = ctx.window.J;
  // Arrays made inside the sandbox have another prototype; copy them so deepStrictEqual compares values.
  return { ...J, padUnits: (...a) => Array.from(J.padUnits(...a), (u) => ({ ...u })) };
}
const fakePad = (index, id, pressedButtons = []) => ({
  index, id, mapping: 'standard',
  buttons: Array.from({ length: 18 }, (_, i) => ({ pressed: pressedButtons.includes(i), value: pressedButtons.includes(i) ? 1 : 0 })),
});

test('joined Joy-Con pair splits into left and right buzzers', () => {
  const J = loadClient();
  for (const id of ['Joy-Con (L/R)', 'Nintendo Switch Joy-Con (L/R)', 'Joy-Con L+R (STANDARD GAMEPAD Vendor: 057e Product: 200e)', '57e-200e-Joy-Con (L/R)']) {
    assert.ok(J.isJoyConPair(id), id);
    const units = J.padUnits([fakePad(0, id)]);
    assert.deepStrictEqual(units.map((u) => u.key), [`0:${id}#L`, `0:${id}#R`]);
  }
  for (const id of ['Joy-Con (L)', 'Joy-Con (R)', 'Pro Controller', 'Xbox Wireless Controller']) {
    assert.ok(!J.isJoyConPair(id), id);
    assert.deepStrictEqual(J.padUnits([fakePad(0, id)]).map((u) => u.key), [`0:${id}`], 'single controllers keep their old key');
  }
  const pressedHalves = (buttons) => J.padUnits([fakePad(0, 'Joy-Con (L/R)', buttons)]).filter((u) => u.pressed()).map((u) => u.half);
  assert.deepStrictEqual(pressedHalves([0]), ['R'], 'B/A face button is the right Joy-Con');
  assert.deepStrictEqual(pressedHalves([3, 9]), ['R']);
  assert.deepStrictEqual(pressedHalves([12]), ['L'], 'D-pad is the left Joy-Con');
  assert.deepStrictEqual(pressedHalves([4, 6, 8]), ['L']);
  assert.deepStrictEqual(pressedHalves([14, 1]), ['L', 'R'], 'both players pressing at once');
  assert.deepStrictEqual(pressedHalves([]), []);
});

test('controller split can be forced on or off per controller', () => {
  const J = loadClient();
  const pair = fakePad(0, 'Joy-Con (L/R)'), unknown = fakePad(1, 'Wireless Gamepad', [13]);
  const keys = (splitFor) => J.padUnits([pair, unknown], splitFor).map((u) => u.key);
  assert.deepStrictEqual(keys(() => undefined), ['0:Joy-Con (L/R)#L', '0:Joy-Con (L/R)#R', '1:Wireless Gamepad']);
  assert.deepStrictEqual(keys(() => false), ['0:Joy-Con (L/R)', '1:Wireless Gamepad'], 'host turned splitting off');
  const forced = J.padUnits([pair, unknown], (k) => (k === '1:Wireless Gamepad' ? true : undefined));
  assert.deepStrictEqual(forced.map((u) => u.key), ['0:Joy-Con (L/R)#L', '0:Joy-Con (L/R)#R', '1:Wireless Gamepad#L', '1:Wireless Gamepad#R'], 'host forced a split on an unrecognised name');
  assert.deepStrictEqual(forced.filter((u) => u.pressed()).map((u) => u.key), ['1:Wireless Gamepad#L']);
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
