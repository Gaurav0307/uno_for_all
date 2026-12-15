package store

import (
	"database/sql"
	"os"
	"path/filepath"
	"sync"
	"time"

	_ "modernc.org/sqlite"
)

// PlayerStats represents persisted statistics for a player session token.
type PlayerStats struct {
	Token         string `json:"token"`
	Name          string `json:"name"`
	Avatar        string `json:"avatar"`
	Wins          int    `json:"wins"`
	GamesPlayed   int    `json:"games_played"`
	UnoCatches    int    `json:"uno_catches"`
	TotalPoints   int    `json:"total_points"`
	CurrentStreak int    `json:"current_streak"`
	BestStreak    int    `json:"best_streak"`
	BiggestStack  int    `json:"biggest_stack"`
}

// LeaderboardEntry represents one row in the public top players leaderboard.
type LeaderboardEntry struct {
	Name          string `json:"name"`
	Avatar        string `json:"avatar"`
	Wins          int    `json:"wins"`
	GamesPlayed   int    `json:"games_played"`
	UnoCatches    int    `json:"uno_catches"`
	TotalPoints   int    `json:"total_points"`
	CurrentStreak int    `json:"current_streak"`
	BestStreak    int    `json:"best_streak"`
	BiggestStack  int    `json:"biggest_stack"`
}

// RoundParticipant carries minimal seat info needed to record round outcomes.
type RoundParticipant struct {
	ID     string
	Token  string
	Name   string
	Avatar string
	IsBot  bool
}

// RoundOutcome carries per-player score info from a completed round.
type RoundOutcome struct {
	ID         string
	HandPoints int
	IsWinner   bool
	MaxStack   int
}

// StatsStore persists player stats and leaderboard rankings in SQLite.
type StatsStore struct {
	mu sync.Mutex
	db *sql.DB
}

// NewStatsStore opens (or initializes) the SQLite database at dbPath.
// Pass ":memory:" for an isolated in-memory database (used in tests).
func NewStatsStore(dbPath string) (*StatsStore, error) {
	resolved := dbPath
	if resolved == "" {
		resolved = filepath.Join("data", "uno_stats.db")
	}
	if resolved != ":memory:" {
		if err := os.MkdirAll(filepath.Dir(resolved), 0o755); err != nil {
			return nil, err
		}
	}

	db, err := sql.Open("sqlite", resolved)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)

	if _, err := db.Exec(`PRAGMA busy_timeout = 5000;`); err != nil {
		_ = db.Close()
		return nil, err
	}

	const schema = `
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
	);`
	if _, err := db.Exec(schema); err != nil {
		_ = db.Close()
		return nil, err
	}

	if err := ensureColumn(db, "player_stats", "current_streak", "INTEGER NOT NULL DEFAULT 0"); err != nil {
		_ = db.Close()
		return nil, err
	}
	if err := ensureColumn(db, "player_stats", "best_streak", "INTEGER NOT NULL DEFAULT 0"); err != nil {
		_ = db.Close()
		return nil, err
	}
	if err := ensureColumn(db, "player_stats", "biggest_stack", "INTEGER NOT NULL DEFAULT 0"); err != nil {
		_ = db.Close()
		return nil, err
	}

	return &StatsStore{db: db}, nil
}

func ensureColumn(db *sql.DB, table, column, def string) error {
	rows, err := db.Query("PRAGMA table_info(" + table + ");")
	if err != nil {
		return err
	}
	defer rows.Close()

	for rows.Next() {
		var cid int
		var name, ctype string
		var notnull int
		var dflt sql.NullString
		var pk int
		if err := rows.Scan(&cid, &name, &ctype, &notnull, &dflt, &pk); err == nil && name == column {
			return nil
		}
	}
	_, err = db.Exec("ALTER TABLE " + table + " ADD COLUMN " + column + " " + def + ";")
	return err
}

// UpsertProfile creates or updates a player's display name and avatar.
func (s *StatsStore) UpsertProfile(token, name, avatar string) {
	if s == nil || token == "" {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	_, _ = s.db.Exec(`
		INSERT INTO player_stats (token, name, avatar, updated_at)
		VALUES (?, ?, ?, ?)
		ON CONFLICT(token) DO UPDATE SET
			name = excluded.name,
			avatar = excluded.avatar,
			updated_at = excluded.updated_at;
	`, token, name, avatar, time.Now().UnixMilli())
}

// RecordRoundResult records win/game counts, points, streaks, and peak stack for non-bot participants.
func (s *StatsStore) RecordRoundResult(outcomes []RoundOutcome, seats []RoundParticipant) {
	if s == nil {
		return
	}
	seatMap := make(map[string]RoundParticipant, len(seats))
	for _, seat := range seats {
		seatMap[seat.ID] = seat
	}

	now := time.Now().UnixMilli()
	s.mu.Lock()
	defer s.mu.Unlock()

	for _, row := range outcomes {
		seat, ok := seatMap[row.ID]
		if !ok || seat.IsBot || seat.Token == "" {
			continue
		}
		won := 0
		pts := 0
		if row.IsWinner {
			won = 1
			pts = row.HandPoints
		}
		_, _ = s.db.Exec(`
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
		`, seat.Token, seat.Name, seat.Avatar, won, pts, won, won, row.MaxStack, now)
	}
}

// RecordUnoCatch increments the uno_catches counter for the catching player.
func (s *StatsStore) RecordUnoCatch(token string) {
	if s == nil || token == "" {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	_, _ = s.db.Exec(`
		UPDATE player_stats
		SET uno_catches = uno_catches + 1, updated_at = ?
		WHERE token = ?;
	`, time.Now().UnixMilli(), token)
}

// GetPlayerStats returns stats for one token, or nil if not recorded yet.
func (s *StatsStore) GetPlayerStats(token string) *PlayerStats {
	if s == nil || token == "" {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()

	var st PlayerStats
	err := s.db.QueryRow(`
		SELECT token, name, avatar, wins, games_played, uno_catches, total_points, current_streak, best_streak, biggest_stack
		FROM player_stats
		WHERE token = ?;
	`, token).Scan(&st.Token, &st.Name, &st.Avatar, &st.Wins, &st.GamesPlayed, &st.UnoCatches, &st.TotalPoints, &st.CurrentStreak, &st.BestStreak, &st.BiggestStack)
	if err != nil {
		return nil
	}
	return &st
}

// GetLeaderboard returns the top players ordered by wins, points, and fewer games played.
func (s *StatsStore) GetLeaderboard(limit int) []LeaderboardEntry {
	entries := make([]LeaderboardEntry, 0)
	if s == nil {
		return entries
	}
	if limit <= 0 {
		limit = 15
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	rows, err := s.db.Query(`
		SELECT name, avatar, wins, games_played, uno_catches, total_points, current_streak, best_streak, biggest_stack
		FROM player_stats
		WHERE games_played > 0
		ORDER BY wins DESC, total_points DESC, games_played ASC
		LIMIT ?;
	`, limit)
	if err != nil {
		return entries
	}
	defer rows.Close()

	for rows.Next() {
		var e LeaderboardEntry
		if err := rows.Scan(&e.Name, &e.Avatar, &e.Wins, &e.GamesPlayed, &e.UnoCatches, &e.TotalPoints, &e.CurrentStreak, &e.BestStreak, &e.BiggestStack); err == nil {
			entries = append(entries, e)
		}
	}
	return entries
}

// Close closes the underlying database connection.
func (s *StatsStore) Close() error {
	if s == nil || s.db == nil {
		return nil
	}
	return s.db.Close()
}
