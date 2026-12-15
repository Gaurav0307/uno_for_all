'use strict';

const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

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

    this._stmtGetOne = this.db.prepare(`
      SELECT token, name, avatar, wins, games_played, uno_catches, total_points, current_streak, best_streak, biggest_stack
      FROM player_stats
      WHERE token = ?;
    `);

    this._stmtLeaderboard = this.db.prepare(`
      SELECT name, avatar, wins, games_played, uno_catches, total_points, current_streak, best_streak, biggest_stack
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

  recordRoundResult(roundScores, seats) {
    const now = Date.now();
    for (const row of roundScores) {
      const seat = seats.find((s) => s.id === row.id);
      if (!seat || seat.isBot || !seat.token) continue;
      const won = row.isWinner ? 1 : 0;
      const pts = row.isWinner ? row.handPoints : 0;
      const maxStack = Number(row.maxStack) || 0;
      this._stmtRecordRound.run(seat.token, seat.name, seat.avatar, won, pts, won, won, maxStack, now);
    }
  }

  recordUnoCatch(token) {
    if (!token) return;
    this._stmtRecordCatch.run(Date.now(), token);
  }

  getPlayerStats(token) {
    if (!token) return null;
    return this._stmtGetOne.get(token) || null;
  }

  getLeaderboard(limit = 15) {
    return this._stmtLeaderboard.all(limit);
  }

  close() {
    this.db.close();
  }
}

module.exports = { StatsStore };
