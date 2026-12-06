'use strict';
/**
 * Local leaderboard: every finished game's results, keyed by a game id, with totals worked out
 * from them. Keeping each game (rather than running totals) means a game that is finished again
 * after an Undo replaces its earlier result instead of counting twice.
 *
 * File format (data/leaderboard.json):
 *   { games: { <gameId>: { at, file, title, players: [{ uid, name, score, won }] } } }
 *
 * Like the show: the highest final score wins, but only above $0. Tied winners are co-champions.
 * Only winners add their final score to their total winnings.
 */

const fs = require('fs');
const path = require('path');

const UID_MAX = 20;

/** Player ids are case-insensitive: letters, digits, - and _. Returns '' if nothing usable is left. */
function normalizeUid(uid) {
  return String(uid || '').trim().toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9_-]/g, '').slice(0, UID_MAX);
}

/** players: [{ uid, name, score }]. Marks the winners (top score, above $0). */
function decideWinners(players) {
  const top = Math.max(...players.map((p) => p.score));
  return players.map((p) => ({ ...p, won: top > 0 && p.score === top }));
}

class Leaderboard {
  constructor(file) {
    this.file = file;
    this.games = {};
    if (file) {
      try { this.games = JSON.parse(fs.readFileSync(file, 'utf8')).games || {}; } catch {}
    }
  }

  save() {
    if (!this.file) return;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(this.file + '.tmp', JSON.stringify({ games: this.games }, null, 1));
      fs.renameSync(this.file + '.tmp', this.file);
    } catch (e) { console.error('Could not save the leaderboard:', e.message); }
  }

  /**
   * Record (or replace) a game's result. players: [{ uid, name, score }] for everyone who played.
   * Winners are decided among all of them; only those with a player id are kept.
   */
  record(gameId, { file = null, title = null, players }) {
    const list = decideWinners(players).filter((p) => p.uid);
    if (!gameId || !list.length) return;
    this.games[gameId] = { at: new Date().toISOString(), file, title, players: list };
    this.save();
  }

  /** Forget a game's result (the host undid the end of the game). */
  unrecord(gameId) {
    if (!this.games[gameId]) return;
    delete this.games[gameId];
    this.save();
  }

  /** Totals per player id, best first (wins, then winnings). */
  totals() {
    const by = {};
    const ordered = Object.values(this.games).sort((a, b) => String(a.at).localeCompare(String(b.at)));
    for (const g of ordered) {
      for (const p of g.players) {
        const t = by[p.uid] || (by[p.uid] = { uid: p.uid, name: null, played: 0, wins: 0, winnings: 0, lastPlayed: null });
        t.played += 1;
        if (p.won) { t.wins += 1; t.winnings += p.score; }
        t.lastPlayed = g.at;
        if (p.name) t.name = p.name; // most recent name
      }
    }
    return Object.values(by).sort((a, b) => b.wins - a.wins || b.winnings - a.winnings || b.played - a.played || a.uid.localeCompare(b.uid));
  }

  stats(uid) {
    return this.totals().find((t) => t.uid === uid) || { uid, played: 0, wins: 0, winnings: 0 };
  }

  /** Player ids of the winner(s) of the most recently finished game. */
  lastChampions() {
    const last = Object.values(this.games).sort((a, b) => String(b.at).localeCompare(String(a.at)))[0];
    return last ? last.players.filter((p) => p.won).map((p) => p.uid) : [];
  }
}

module.exports = { Leaderboard, normalizeUid, decideWinners, UID_MAX };
