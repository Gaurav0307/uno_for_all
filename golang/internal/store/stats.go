package store

import (
	"database/sql"
	"encoding/json"
	"os"
	"path/filepath"
	"sync"
	"time"

	_ "modernc.org/sqlite"
)

// PlayerStats represents persisted statistics for a player session token.
type PlayerStats struct {
	Token         string   `json:"token"`
	Name          string   `json:"name"`
	Avatar        string   `json:"avatar"`
	Wins          int      `json:"wins"`
	GamesPlayed   int      `json:"games_played"`
	UnoCatches    int      `json:"uno_catches"`
	TotalPoints   int      `json:"total_points"`
	CurrentStreak int      `json:"current_streak"`
	BestStreak    int      `json:"best_streak"`
	BiggestStack  int      `json:"biggest_stack"`
	Badges        []string `json:"badges"`
}

// LeaderboardEntry represents one row in the public top players leaderboard.
type LeaderboardEntry struct {
	Name          string   `json:"name"`
	Avatar        string   `json:"avatar"`
	Wins          int      `json:"wins"`
	GamesPlayed   int      `json:"games_played"`
	UnoCatches    int      `json:"uno_catches"`
	TotalPoints   int      `json:"total_points"`
	CurrentStreak int      `json:"current_streak"`
	BestStreak    int      `json:"best_streak"`
	BiggestStack  int      `json:"biggest_stack"`
	Badges        []string `json:"badges"`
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
	ID          string
	HandPoints  int
	IsWinner    bool
	MaxStack    int
	MaxHandSize int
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
		badges TEXT NOT NULL DEFAULT '[]',
		updated_at INTEGER NOT NULL
	);`
	if _, err := db.Exec(schema); err != nil {
		_ = db.Close()
		return nil, err
	}

	for col, def := range map[string]string{
		"current_streak": "INTEGER NOT NULL DEFAULT 0",
		"best_streak":    "INTEGER NOT NULL DEFAULT 0",
		"biggest_stack":  "INTEGER NOT NULL DEFAULT 0",
		"badges":         "TEXT NOT NULL DEFAULT '[]'",
	} {
		if err := ensureColumn(db, "player_stats", col, def); err != nil {
			_ = db.Close()
			return nil, err
		}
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
	if err := rows.Err(); err != nil {
		return err
	}
	_, err = db.Exec("ALTER TABLE " + table + " ADD COLUMN " + column + " " + def + ";")
	return err
}

func parseBadges(raw string) []string {
	if raw == "" {
		return []string{}
	}
	var list []string
	if err := json.Unmarshal([]byte(raw), &list); err != nil || list == nil {
		return []string{}
	}
	return list
}

func evaluateBadges(existing []string, wins, bestStreak, biggestStack, unoCatches int, comebackWin, bluffCaught bool) []string {
	seen := make(map[string]struct{}, len(existing)+6)
	out := make([]string, 0, len(existing)+6)
	add := func(id string) {
		if _, ok := seen[id]; !ok {
			seen[id] = struct{}{}
			out = append(out, id)
		}
	}
	for _, b := range existing {
		add(b)
	}
	if wins >= 1 {
		add("first_win")
	}
	if bestStreak >= 3 {
		add("hot_streak")
	}
	if biggestStack >= 6 {
		add("stack_survivor")
	}
	if unoCatches >= 3 {
		add("quick_catch")
	}
	if comebackWin {
		add("comeback_kid")
	}
	if bluffCaught {
		add("bluff_buster")
	}
	return out
}

func (s *StatsStore) syncBadgesLocked(token string, comebackWin, bluffCaught bool) {
	var wins, bestStreak, biggestStack, unoCatches int
	var badgesRaw string
	err := s.db.QueryRow(`
		SELECT wins, best_streak, biggest_stack, uno_catches, badges
		FROM player_stats WHERE token = ?;
	`, token).Scan(&wins, &bestStreak, &biggestStack, &unoCatches, &badgesRaw)
	if err != nil {
		return
	}
	next := evaluateBadges(parseBadges(badgesRaw), wins, bestStreak, biggestStack, unoCatches, comebackWin, bluffCaught)
	encoded, _ := json.Marshal(next)
	_, _ = s.db.Exec(`UPDATE player_stats SET badges = ?, updated_at = ? WHERE token = ?;`, string(encoded), time.Now().UnixMilli(), token)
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

// RecordRoundResult records win/game counts, points, streaks, peak stack, and achievement badges.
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
		s.syncBadgesLocked(seat.Token, row.IsWinner && row.MaxHandSize >= 10, false)
	}
}

// RecordUnoCatch increments the uno_catches counter and evaluates badges.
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
	s.syncBadgesLocked(token, false, false)
}

// RecordBluffCatch awards the bluff_buster badge for catching a Wild +4 bluff.
func (s *StatsStore) RecordBluffCatch(token string) {
	if s == nil || token == "" {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.syncBadgesLocked(token, false, true)
}

// GetPlayerStats returns stats for one token, or nil if not recorded yet.
func (s *StatsStore) GetPlayerStats(token string) *PlayerStats {
	if s == nil || token == "" {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()

	var st PlayerStats
	var badgesRaw string
	err := s.db.QueryRow(`
		SELECT token, name, avatar, wins, games_played, uno_catches, total_points, current_streak, best_streak, biggest_stack, badges
		FROM player_stats
		WHERE token = ?;
	`, token).Scan(&st.Token, &st.Name, &st.Avatar, &st.Wins, &st.GamesPlayed, &st.UnoCatches, &st.TotalPoints, &st.CurrentStreak, &st.BestStreak, &st.BiggestStack, &badgesRaw)
	if err != nil {
		return nil
	}
	st.Badges = parseBadges(badgesRaw)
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
		SELECT name, avatar, wins, games_played, uno_catches, total_points, current_streak, best_streak, biggest_stack, badges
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
		var badgesRaw string
		if err := rows.Scan(&e.Name, &e.Avatar, &e.Wins, &e.GamesPlayed, &e.UnoCatches, &e.TotalPoints, &e.CurrentStreak, &e.BestStreak, &e.BiggestStack, &badgesRaw); err == nil {
			e.Badges = parseBadges(badgesRaw)
			entries = append(entries, e)
		}
	}
	return entries
}

// Close closes the underlying database connection safely under lock.
func (s *StatsStore) Close() error {
	if s == nil || s.db == nil {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.db.Close()
}
