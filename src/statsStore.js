'use strict';

const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

function parseBadges(raw) {
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr.filter((b) => typeof b === 'string') : [];
  } catch {
    return [];
  }
}

function evaluateBadges(existing, stats, extra = {}) {
  const set = new Set(existing || []);
  if ((stats.wins || 0) >= 1) set.add('first_win');
  if ((stats.best_streak || 0) >= 3) set.add('hot_streak');
  if ((stats.biggest_stack || 0) >= 6) set.add('stack_survivor');
  if ((stats.uno_catches || 0) >= 3) set.add('quick_catch');
  if (extra.comebackWin) set.add('comeback_kid');
  if (extra.bluffCaught) set.add('bluff_buster');
  return Array.from(set);
}

class StatsStore {
  constructor(dbPath) {
    const resolved = dbPath || path.join(__dirname, '..', 'data', 'uno_stats.db');
    if (resolved !== ':memory:') {
      fs.mkdirSync(path.dirname(resolved), { recursive: true });
    }
    this.db = new DatabaseSync(resolved);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS player_stats (
        token TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        avatar TEXT NOT NULL,
        wins INTEGER NOT NULL DEFAULT 0,
        games_played INTEGER NOT NULL DEFAULT 0,
        uno_catches INTEGER NOT NULL DEFAULT 0,
        total_points INTEGER NOT NULL DEFAULT 0,
        current_streak INTEGER NOT NULL DEFAULT 0,
        best_streak INTEGER NOT NULL DEFAULT 0,
        biggest_stack INTEGER NOT NULL DEFAULT 0,
        badges TEXT NOT NULL DEFAULT '[]',
        updated_at INTEGER NOT NULL
      );
    `);

    const cols = new Set(
      this.db
        .prepare('PRAGMA table_info(player_stats);')
        .all()
        .map((c) => c.name)
    );
    if (!cols.has('current_streak')) {
      this.db.exec('ALTER TABLE player_stats ADD COLUMN current_streak INTEGER NOT NULL DEFAULT 0;');
    }
    if (!cols.has('best_streak')) {
      this.db.exec('ALTER TABLE player_stats ADD COLUMN best_streak INTEGER NOT NULL DEFAULT 0;');
    }
    if (!cols.has('biggest_stack')) {
      this.db.exec('ALTER TABLE player_stats ADD COLUMN biggest_stack INTEGER NOT NULL DEFAULT 0;');
    }
    if (!cols.has('badges')) {
      this.db.exec("ALTER TABLE player_stats ADD COLUMN badges TEXT NOT NULL DEFAULT '[]';");
    }

    this._stmtUpsertProfile = this.db.prepare(`
      INSERT INTO player_stats (token, name, avatar, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(token) DO UPDATE SET
        name = excluded.name,
        avatar = excluded.avatar,
        updated_at = excluded.updated_at;
    `);

    this._stmtRecordRound = this.db.prepare(`
      INSERT INTO player_stats (
        token, name, avatar, wins, games_played, total_points,
        current_streak, best_streak, biggest_stack, updated_at
      )
      VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?)
      ON CONFLICT(token) DO UPDATE SET
        name = excluded.name,
        avatar = excluded.avatar,
        wins = wins + excluded.wins,
        games_played = games_played + 1,
        total_points = total_points + excluded.total_points,
        best_streak = MAX(best_streak, CASE WHEN excluded.wins = 1 THEN current_streak + 1 ELSE best_streak END),
        current_streak = CASE WHEN excluded.wins = 1 THEN current_streak + 1 ELSE 0 END,
        biggest_stack = MAX(biggest_stack, excluded.biggest_stack),
        updated_at = excluded.updated_at;
    `);

    this._stmtRecordCatch = this.db.prepare(`
      UPDATE player_stats
      SET uno_catches = uno_catches + 1, updated_at = ?
      WHERE token = ?;
    `);

    this._stmtUpdateBadges = this.db.prepare(`
      UPDATE player_stats
      SET badges = ?, updated_at = ?
      WHERE token = ?;
    `);

    this._stmtGetOne = this.db.prepare(`
      SELECT token, name, avatar, wins, games_played, uno_catches, total_points, current_streak, best_streak, biggest_stack, badges
      FROM player_stats
      WHERE token = ?;
    `);

    this._stmtLeaderboard = this.db.prepare(`
      SELECT name, avatar, wins, games_played, uno_catches, total_points, current_streak, best_streak, biggest_stack, badges
      FROM player_stats
      WHERE games_played > 0
      ORDER BY wins DESC, total_points DESC, games_played ASC
      LIMIT ?;
    `);
  }

  upsertProfile(token, name, avatar) {
    if (!token) return;
    this._stmtUpsertProfile.run(token, name, avatar, Date.now());
  }

  _syncBadges(token, extra = {}) {
    const row = this._stmtGetOne.get(token);
    if (!row) return;
    const next = evaluateBadges(parseBadges(row.badges), row, extra);
    this._stmtUpdateBadges.run(JSON.stringify(next), Date.now(), token);
  }

  recordRoundResult(roundScores, seats) {
    const now = Date.now();
    for (const row of roundScores) {
      const seat = seats.find((s) => s.id === row.id);
      if (!seat || seat.isBot || !seat.token) continue;
      const won = row.isWinner ? 1 : 0;
      const pts = row.isWinner ? row.handPoints : 0;
      const maxStack = Number(row.maxStack) || 0;
      this._stmtRecordRound.run(seat.token, seat.name, seat.avatar, won, pts, won, won, maxStack, now);
      this._syncBadges(seat.token, {
        comebackWin: Boolean(row.isWinner && (Number(row.maxHandSize) || 0) >= 10),
      });
    }
  }

  recordUnoCatch(token) {
    if (!token) return;
    this._stmtRecordCatch.run(Date.now(), token);
    this._syncBadges(token);
  }

  recordBluffCatch(token) {
    if (!token) return;
    this._syncBadges(token, { bluffCaught: true });
  }

  getPlayerStats(token) {
    if (!token) return null;
    const row = this._stmtGetOne.get(token);
    if (!row) return null;
    return { ...row, badges: parseBadges(row.badges) };
  }

  getLeaderboard(limit = 15) {
    return this._stmtLeaderboard.all(limit).map((row) => ({
      ...row,
      badges: parseBadges(row.badges),
    }));
  }

  close() {
    this.db.close();
  }
}

module.exports = { StatsStore };
