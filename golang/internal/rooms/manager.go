package rooms

import (
	"encoding/json"
	"fmt"
	"math/rand/v2"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"

	"uno_for_all/internal/store"
	"uno_for_all/internal/uno"
	"uno_for_all/internal/ws"
)

const (
	roomAlphabet          = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
	maxRooms              = 250
	idleRoomTTLMs         = int64(30 * 60 * 1000)
	defaultSessionTTLMs   = int64(60 * 60 * 1000)
	defaultMaxMsgPerIPWin = 120
)

var (
	botNames   = []string{"NovaBot", "PixelBot", "EchoBot", "BlazeBot", "VortexBot", "ZenBot"}
	botAvatars = []string{"🤖", "🦾", "👾", "🛸", "🧠"}
	allowedEmojis = map[string]struct{}{
		"🔥": {}, "😂": {}, "😱": {}, "👏": {}, "💀": {}, "⚡": {}, "❤️": {}, "😎": {},
	}
)

// Options configures RoomManager limits and persistence.
type Options struct {
	StatsStore             *store.StatsStore
	SessionTTLMs           int64
	MaxMessagesPerIpWindow int
}

// Settings configures per-room UNO rules and lobby constraints.
type Settings struct {
	MaxPlayers        int  `json:"maxPlayers"`
	StartingHandSize  int  `json:"startingHandSize"`
	Stacking          bool `json:"stacking"`
	ChallengeWild4    bool `json:"challengeWild4"`
	SevenZero         bool `json:"sevenZero"`
	JumpIn            bool `json:"jumpIn"`
	DrawUntilPlayable bool `json:"drawUntilPlayable"`
	TargetScore       int  `json:"targetScore"`
	IsPublic          bool `json:"isPublic"`
	TurnTimeSec       int  `json:"turnTimeSec"`
}

// RawSettings supports partial updates and defaults when creating or updating a room.
type RawSettings struct {
	MaxPlayers        *int  `json:"maxPlayers"`
	StartingHandSize  *int  `json:"startingHandSize"`
	Stacking          *bool `json:"stacking"`
	ChallengeWild4    *bool `json:"challengeWild4"`
	SevenZero         *bool `json:"sevenZero"`
	JumpIn            *bool `json:"jumpIn"`
	DrawUntilPlayable *bool `json:"drawUntilPlayable"`
	TargetScore       *int  `json:"targetScore"`
	IsPublic          *bool `json:"isPublic"`
	TurnTimeSec       *int  `json:"turnTimeSec"`
}

// Seat represents a human or bot seat inside a room.
type Seat struct {
	ID              string `json:"id"`
	Token           string `json:"-"`
	FormerToken     string `json:"-"`
	Name            string `json:"name"`
	Avatar          string `json:"avatar"`
	IsBot           bool   `json:"isBot"`
	Difficulty      string `json:"difficulty,omitempty"`
	Connected       bool   `json:"connected"`
	Wins            int    `json:"wins"`
	Score           int    `json:"score"`
	disconnectTimer *time.Timer
	disconnectGen   uint64
}

// Spectator represents a spectator watching a room.
type Spectator struct {
	ID        string `json:"id"`
	Token     string `json:"-"`
	Name      string `json:"name"`
	Avatar    string `json:"avatar"`
	Connected bool   `json:"-"`
}

// ChatMessage represents a system or player chat line in a room.
type ChatMessage struct {
	ID         string `json:"id"`
	Kind       string `json:"kind"`
	SenderID   string `json:"senderId,omitempty"`
	SenderName string `json:"senderName,omitempty"`
	Avatar     string `json:"avatar,omitempty"`
	Text       string `json:"text"`
	At         int64  `json:"at"`
}

// PublicRoomSummary summarizes a joinable public waiting room.
type PublicRoomSummary struct {
	ID          string `json:"id"`
	HostName    string `json:"hostName"`
	PlayerCount int    `json:"playerCount"`
	MaxPlayers  int    `json:"maxPlayers"`
	Stacking    bool   `json:"stacking"`
	SevenZero   bool   `json:"sevenZero"`
	JumpIn      bool   `json:"jumpIn"`
}

// Session tracks a player's reconnection identity and rate limits.
type Session struct {
	Token           string
	Name            string
	Avatar          string
	WS              *ws.Client
	IP              string
	RoomID          string
	Connected       bool
	LastChatAt      int64
	LastSeenAt      int64
	RateWindowStart int64
	RateCount       int
}

type ipRateEntry struct {
	windowStart     int64
	count           int
	roomWindowStart int64
	roomCount       int
}

type queueEntry struct {
	token         string
	preferredSize string // "any", "2", "3", "4"
	joinedAt      int64
}

type unoTimerHandle struct {
	timer *time.Timer
	gen   uint64
}

// Room holds full runtime state for one UNO lobby/match.
type Room struct {
	ID             string
	Mode           string // "friends", "bots", "random"
	HostID         string
	Status         string // "waiting", "playing", "finished"
	Settings       Settings
	Seats          []*Seat
	Spectators     []*Spectator
	rematchVotes   map[string]struct{}
	MatchWinnerID  *string
	Game           *uno.Game
	Chat           []ChatMessage
	botTimer       *time.Timer
	botTimerGen    uint64
	turnTimer      *time.Timer
	turnTimerGen   uint64
	TurnDeadlineAt *int64
	unoTimers      map[string]*unoTimerHandle
	CreatedAt      int64
	LastActivityAt int64
}

// RoomPayload is the serialized `room` object inside a `room_state` WebSocket message.
type RoomPayload struct {
	ID             string        `json:"id"`
	Mode           string        `json:"mode"`
	HostID         string        `json:"hostId"`
	MySeatID       string        `json:"mySeatId"`
	IsSpectator    bool          `json:"isSpectator"`
	Status         string        `json:"status"`
	Settings       Settings      `json:"settings"`
	MatchWinnerID  *string       `json:"matchWinnerId"`
	RematchVotes   []string      `json:"rematchVotes"`
	TurnDeadlineAt *int64        `json:"turnDeadlineAt"`
	Seats          []Seat        `json:"seats"`
	Spectators     []Spectator   `json:"spectators"`
	Game           *uno.GameView `json:"game"`
	Chat           []ChatMessage `json:"chat,omitempty"`
}

type incomingMessage struct {
	Type           string          `json:"type"`
	TS             any             `json:"ts"`
	Token          string          `json:"token"`
	Name           string          `json:"name"`
	Avatar         string          `json:"avatar"`
	RoomID         string          `json:"roomId"`
	BotCount       int             `json:"botCount"`
	Difficulty     string          `json:"difficulty"`
	PreferredSize  json.RawMessage `json:"preferredSize"`
	PlayerID       string          `json:"playerId"`
	TargetPlayerID string          `json:"targetPlayerId"`
	CardID         string          `json:"cardId"`
	ChosenColor    string          `json:"chosenColor"`
	SwapTargetID   string          `json:"swapTargetId"`
	Text           string          `json:"text"`
	Emoji          string          `json:"emoji"`
	Settings       *RawSettings    `json:"settings"`
}

// Manager coordinates all rooms, sessions, matchmaking, timers, and broadcasts.
type Manager struct {
	mu                     sync.Mutex
	statsStore             *store.StatsStore
	sessionTTLMs           int64
	maxMessagesPerIpWindow int
	rooms                  map[string]*Room
	sessions               map[string]*Session
	ipRates                map[string]*ipRateEntry
	socketToToken          map[*ws.Client]string
	matchQueue             []queueEntry
	closed                 bool
	stopCh                 chan struct{}
}

// NewManager creates a RoomManager and starts the background idle-room/session reaper.
func NewManager(opts Options) *Manager {
	ttl := opts.SessionTTLMs
	if ttl <= 0 {
		ttl = defaultSessionTTLMs
	}
	maxMsg := opts.MaxMessagesPerIpWindow
	if maxMsg <= 0 {
		maxMsg = defaultMaxMsgPerIPWin
	}
	m := &Manager{
		statsStore:             opts.StatsStore,
		sessionTTLMs:           ttl,
		maxMessagesPerIpWindow: maxMsg,
		rooms:                  make(map[string]*Room),
		sessions:               make(map[string]*Session),
		ipRates:                make(map[string]*ipRateEntry),
		socketToToken:          make(map[*ws.Client]string),
		stopCh:                 make(chan struct{}),
	}
	go m.reaperLoop()
	return m
}

func (m *Manager) reaperLoop() {
	ticker := time.NewTicker(60 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-m.stopCh:
			return
		case <-ticker.C:
			m.ReapIdleRooms(time.Now().UnixMilli())
		}
	}
}

// Close stops background timers and clears active rooms cleanly.
func (m *Manager) Close() {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closed {
		return
	}
	m.closed = true
	close(m.stopCh)
	for _, room := range m.rooms {
		m.clearAllTimersLocked(room)
		for _, seat := range room.Seats {
			if seat.disconnectTimer != nil {
				seat.disconnectTimer.Stop()
				seat.disconnectTimer = nil
				seat.disconnectGen++
			}
		}
	}
}

// HealthCounts returns current active room count and matchmaking queue length.
func (m *Manager) HealthCounts() (roomsCount int, queueCount int) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return len(m.rooms), len(m.matchQueue)
}

// HealthStats returns active room counts total & by mode plus matchmaking queue length.
func (m *Manager) HealthStats() (roomsCount int, byMode map[string]int, queueCount int) {
	m.mu.Lock()
	defer m.mu.Unlock()
	byMode = map[string]int{"friends": 0, "bots": 0, "random": 0}
	for _, r := range m.rooms {
		mode := r.Mode
		if mode == "" {
			mode = "friends"
		}
		byMode[mode]++
	}
	return len(m.rooms), byMode, len(m.matchQueue)
}

// HasSession returns whether a session token currently exists (useful for tests).
func (m *Manager) HasSession(token string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	_, ok := m.sessions[token]
	return ok
}

// WithRoom mutates a room under lock (intended for deterministic integration tests).
func (m *Manager) WithRoom(roomID string, fn func(room *Room)) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	room, ok := m.rooms[roomID]
	if !ok {
		return false
	}
	fn(room)
	return true
}

// EvictDisconnectedSeatForTest triggers immediate disconnect eviction in tests.
func (m *Manager) EvictDisconnectedSeatForTest(roomID, token string) {
	m.mu.Lock()
	var gen uint64
	if r, ok := m.rooms[roomID]; ok {
		if seat := findSeatByToken(r, token); seat != nil {
			gen = seat.disconnectGen
		}
	}
	m.mu.Unlock()
	m.evictDisconnectedSeat(roomID, token, gen)
}

// ReapIdleRooms removes abandoned rooms, expired disconnected sessions, and old IP rate windows.
func (m *Manager) ReapIdleRooms(nowMs int64) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closed {
		return
	}

	for roomID, room := range m.rooms {
		anyConnected := false
		for _, s := range room.Seats {
			if !s.IsBot && s.Connected {
				anyConnected = true
				break
			}
		}
		if !anyConnected {
			for _, sp := range room.Spectators {
				if sp.Connected {
					anyConnected = true
					break
				}
			}
		}
		if !anyConnected && nowMs-room.LastActivityAt > 5*60*1000 {
			m.destroyRoomLocked(roomID)
		} else if room.Status != "playing" && nowMs-room.LastActivityAt > idleRoomTTLMs {
			m.destroyRoomLocked(roomID)
		}
	}

	for token, session := range m.sessions {
		if !session.Connected && session.RoomID == "" && nowMs-session.LastSeenAt > m.sessionTTLMs {
			delete(m.sessions, token)
		}
	}

	for ip, rate := range m.ipRates {
		if nowMs-rate.windowStart > 5*60*1000 && nowMs-rate.roomWindowStart > 5*60*1000 {
			delete(m.ipRates, ip)
		}
	}
}

// RegisterConnection binds WebSocket message and close callbacks to RoomManager.
func (m *Manager) RegisterConnection(client *ws.Client) {
	client.SetHandlers(
		func(data []byte, isText bool) {
			if !isText {
				return
			}
			var msg incomingMessage
			if err := json.Unmarshal(data, &msg); err != nil {
				_ = client.SendJSON(map[string]any{"type": "error", "message": "Invalid JSON payload."})
				return
			}
			m.handleMessage(client, &msg)
		},
		func() {
			m.handleDisconnect(client)
		},
	)
}

func sanitizeName(raw, fallback string) string {
	r := strings.NewReplacer("\r", " ", "\n", " ", "\t", " ")
	cleaned := strings.TrimSpace(r.Replace(raw))
	cleaned = truncateRunes(cleaned, 20)
	if cleaned == "" {
		return fallback
	}
	return cleaned
}

func sanitizeChat(raw string) string {
	r := strings.NewReplacer("\r", " ", "\n", " ")
	cleaned := strings.TrimSpace(r.Replace(raw))
	return truncateRunes(cleaned, 300)
}

func truncateRunes(s string, max int) string {
	if utf8.RuneCountInString(s) <= max {
		return s
	}
	runes := []rune(s)
	return string(runes[:max])
}

func generateRoomID() string {
	var b strings.Builder
	b.Grow(6)
	for i := 0; i < 6; i++ {
		b.WriteByte(roomAlphabet[rand.IntN(len(roomAlphabet))])
	}
	return b.String()
}

func validAvatar(av string) bool {
	return av != "" && utf8.RuneCountInString(av) <= 8
}

func (m *Manager) getOrCreateSessionLocked(client *ws.Client, token, name, avatar string) *Session {
	resolved := ""
	if token != "" && len(token) <= 64 {
		resolved = token
	} else {
		resolved = uuid.NewString()
	}

	now := time.Now().UnixMilli()
	session, exists := m.sessions[resolved]
	if !exists {
		prefix := resolved
		if len(prefix) > 4 {
			prefix = prefix[:4]
		}
		fallback := "Player-" + strings.ToUpper(prefix)
		av := "🦊"
		if validAvatar(avatar) {
			av = avatar
		}
		session = &Session{
			Token:           resolved,
			Name:            sanitizeName(name, fallback),
			Avatar:          av,
			WS:              client,
			IP:              orDefault(client.IP(), "unknown"),
			Connected:       true,
			LastSeenAt:      now,
			RateWindowStart: now,
		}
		m.sessions[resolved] = session
	} else {
		if session.WS != nil && session.WS != client && session.WS.IsOpen() {
			delete(m.socketToToken, session.WS)
		}
		session.WS = client
		if client.IP() != "" {
			session.IP = client.IP()
		} else if session.IP == "" {
			session.IP = "unknown"
		}
		session.Connected = true
		session.LastSeenAt = now
		if name != "" {
			session.Name = sanitizeName(name, session.Name)
		}
		if validAvatar(avatar) {
			session.Avatar = avatar
		}
	}

	if m.statsStore != nil {
		m.statsStore.UpsertProfile(session.Token, session.Name, session.Avatar)
	}
	m.socketToToken[client] = resolved
	return session
}

func (m *Manager) getSessionLocked(client *ws.Client) *Session {
	token, ok := m.socketToToken[client]
	if !ok {
		return nil
	}
	return m.sessions[token]
}

func (m *Manager) getIPRateLocked(ip string, now int64) *ipRateEntry {
	rate, ok := m.ipRates[ip]
	if !ok {
		rate = &ipRateEntry{windowStart: now, roomWindowStart: now}
		m.ipRates[ip] = rate
	}
	return rate
}

func (m *Manager) checkRateLimitLocked(session *Session) bool {
	now := time.Now().UnixMilli()
	session.LastSeenAt = now
	if now-session.RateWindowStart > 5000 {
		session.RateWindowStart = now
		session.RateCount = 1
	} else {
		session.RateCount++
		if session.RateCount > 45 {
			return false
		}
	}

	ip := session.IP
	if session.WS != nil && session.WS.IP() != "" {
		ip = session.WS.IP()
	}
	if ip == "" {
		ip = "unknown"
	}

	ipRate := m.getIPRateLocked(ip, now)
	if now-ipRate.windowStart > 5000 {
		ipRate.windowStart = now
		ipRate.count = 1
	} else {
		ipRate.count++
		if ipRate.count > m.maxMessagesPerIpWindow {
			return false
		}
	}
	return true
}

func (m *Manager) checkRoomCreationRateLocked(session *Session) bool {
	now := time.Now().UnixMilli()
	ip := session.IP
	if session.WS != nil && session.WS.IP() != "" {
		ip = session.WS.IP()
	}
	if ip == "" {
		ip = "unknown"
	}
	ipRate := m.getIPRateLocked(ip, now)
	if now-ipRate.roomWindowStart > 60000 {
		ipRate.roomWindowStart = now
		ipRate.roomCount = 1
		return true
	}
	ipRate.roomCount++
	return ipRate.roomCount <= 12
}

func (m *Manager) sendLocked(session *Session, payload any) {
	if session != nil && session.WS != nil && session.WS.IsOpen() {
		_ = session.WS.SendJSON(payload)
	}
}

func (m *Manager) handleDisconnect(client *ws.Client) {
	m.mu.Lock()
	defer m.mu.Unlock()

	token, ok := m.socketToToken[client]
	if !ok {
		return
	}
	delete(m.socketToToken, client)

	session := m.sessions[token]
	if session == nil || session.WS != client {
		return
	}

	session.Connected = false
	session.WS = nil
	session.LastSeenAt = time.Now().UnixMilli()
	m.removeFromQueueLocked(token)

	if session.RoomID != "" {
		if room, exists := m.rooms[session.RoomID]; exists {
			if specIdx := findSpectatorIdx(room, token); specIdx != -1 {
				room.Spectators = append(room.Spectators[:specIdx], room.Spectators[specIdx+1:]...)
				session.RoomID = ""
				m.broadcastRoomStateLocked(room, nil, false)
			} else if seat := findSeatByToken(room, token); seat != nil {
				seat.Connected = false
				if room.rematchVotes != nil {
					delete(room.rematchVotes, seat.ID)
				}
				m.broadcastRoomStateLocked(room, nil, false)
				if seat.disconnectTimer != nil {
					seat.disconnectTimer.Stop()
				}
				seat.disconnectGen++
				expectedGen := seat.disconnectGen
				roomID := room.ID
				seat.disconnectTimer = time.AfterFunc(45*time.Second, func() {
					m.evictDisconnectedSeat(roomID, token, expectedGen)
				})
			}
		}
	}
	m.broadcastPublicRoomsLocked()
}

func (m *Manager) evictDisconnectedSeat(roomID, token string, expectedGen uint64) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closed {
		return
	}
	room, exists := m.rooms[roomID]
	if !exists {
		return
	}
	seat := findSeatByToken(room, token)
	if seat == nil || seat.Connected || seat.disconnectGen != expectedGen {
		return
	}

	if room.Status == "playing" && room.Game != nil {
		seat.IsBot = true
		seat.Difficulty = "smart"
		seat.Name = seat.Name + " (Bot)"
		seat.FormerToken = token
		seat.Token = "bot_" + uuid.NewString()
		for _, gp := range room.Game.Players {
			if gp.ID == seat.ID {
				gp.IsBot = true
				gp.Difficulty = "smart"
				gp.Name = seat.Name
				break
			}
		}
		if room.HostID == seat.ID {
			for _, s := range room.Seats {
				if !s.IsBot && s.ID != seat.ID {
					room.HostID = s.ID
					m.addSystemChatLocked(room, s.Name+" is now the room host.")
					break
				}
			}
		}
		m.addSystemChatLocked(room, seat.Name+" took over for disconnected player.")
		m.broadcastRoomStateLocked(room, nil, false)
		if cur := uno.GetCurrentPlayer(room.Game); cur != nil && cur.ID == seat.ID {
			m.scheduleNextAutomationLocked(room)
		}
		return
	}
	m.removeSeatFromRoomLocked(room, seat.ID)
	if _, stillExists := m.rooms[room.ID]; stillExists {
		m.broadcastRoomStateLocked(room, nil, false)
	}
	if session, ok := m.sessions[token]; ok && session.RoomID == roomID {
		session.RoomID = ""
	}
	m.broadcastPublicRoomsLocked()
}

func (m *Manager) reclaimFormerBotSeatLocked(room *Room, session *Session, deferChat bool) *Seat {
	if room == nil || session == nil || session.Token == "" {
		return nil
	}
	var botSeat *Seat
	for _, s := range room.Seats {
		if s.IsBot && s.FormerToken == session.Token {
			botSeat = s
			break
		}
	}
	if botSeat == nil {
		return nil
	}
	botSeat.IsBot = false
	botSeat.Token = session.Token
	botSeat.FormerToken = ""
	botSeat.Name = session.Name
	botSeat.Avatar = session.Avatar
	botSeat.Connected = true
	if botSeat.disconnectTimer != nil {
		botSeat.disconnectTimer.Stop()
		botSeat.disconnectTimer = nil
		botSeat.disconnectGen++
	}
	if room.Game != nil {
		for _, gp := range room.Game.Players {
			if gp.ID == botSeat.ID {
				gp.IsBot = false
				gp.Name = session.Name
				gp.Avatar = session.Avatar
				break
			}
		}
		if cur := uno.GetCurrentPlayer(room.Game); cur != nil && cur.ID == botSeat.ID {
			m.scheduleNextAutomationLocked(room)
		}
	}
	session.RoomID = room.ID
	if !deferChat {
		m.addSystemChatLocked(room, "🔄 "+botSeat.Name+" reconnected and reclaimed their seat!")
	}
	return botSeat
}

func (m *Manager) syncSessionRoomAfterAuthLocked(session *Session) (*Room, string) {
	if session.RoomID == "" {
		return nil, ""
	}
	room, ok := m.rooms[session.RoomID]
	if !ok {
		session.RoomID = ""
		return nil, ""
	}
	seat := findSeatByToken(room, session.Token)
	reclaimedName := ""
	if seat == nil {
		seat = m.reclaimFormerBotSeatLocked(room, session, true)
		if seat != nil {
			reclaimedName = seat.Name
		}
	}
	if seat != nil {
		seat.Connected = true
		seat.Name = session.Name
		seat.Avatar = session.Avatar
		if seat.disconnectTimer != nil {
			seat.disconnectTimer.Stop()
			seat.disconnectTimer = nil
			seat.disconnectGen++
		}
		if room.Game != nil {
			for _, gp := range room.Game.Players {
				if gp.ID == seat.ID {
					gp.Name = seat.Name
					gp.Avatar = seat.Avatar
					break
				}
			}
		}
	} else if specIdx := findSpectatorIdx(room, session.Token); specIdx != -1 {
		room.Spectators[specIdx].Connected = true
		room.Spectators[specIdx].Name = session.Name
		room.Spectators[specIdx].Avatar = session.Avatar
	} else {
		session.RoomID = ""
	}
	return room, reclaimedName
}

func (m *Manager) sendReconnectedRoomStateLocked(session *Session, room *Room, reclaimedName string) {
	if room == nil || session.RoomID == "" {
		return
	}
	if seat := findSeatByToken(room, session.Token); seat != nil {
		m.sendRoomStateToSessionLocked(session, room, seat.ID, false, nil, true)
	} else if idx := findSpectatorIdx(room, session.Token); idx != -1 {
		m.sendRoomStateToSessionLocked(session, room, room.Spectators[idx].ID, true, nil, true)
	}
	if reclaimedName != "" {
		m.addSystemChatLocked(room, "🔄 "+reclaimedName+" reconnected and reclaimed their seat!")
	}
	m.broadcastRoomStateLocked(room, nil, false)
}

func (m *Manager) handleMessage(client *ws.Client, msg *incomingMessage) {
	if msg == nil || msg.Type == "" {
		return
	}

	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closed {
		return
	}

	if msg.Type == "hello" {
		session := m.getOrCreateSessionLocked(client, msg.Token, msg.Name, msg.Avatar)
		room, reclaimedName := m.syncSessionRoomAfterAuthLocked(session)

		var myStats *store.PlayerStats
		if m.statsStore != nil {
			myStats = m.statsStore.GetPlayerStats(session.Token)
		}
		m.sendLocked(session, map[string]any{
			"type":        "welcome",
			"token":       session.Token,
			"profile":     map[string]string{"name": session.Name, "avatar": session.Avatar},
			"myStats":     myStats,
			"publicRooms": m.getPublicRoomSummariesLocked(),
		})

		m.sendReconnectedRoomStateLocked(session, room, reclaimedName)
		return
	}

	session := m.getSessionLocked(client)
	if session == nil {
		_ = client.SendJSON(map[string]any{"type": "error", "message": "Please initialize session first."})
		return
	}

	if msg.Type == "ping" {
		session.LastSeenAt = time.Now().UnixMilli()
		ts := msg.TS
		if ts == nil {
			ts = time.Now().UnixMilli()
		}
		m.sendLocked(session, map[string]any{"type": "pong", "ts": ts})
		return
	}

	if !m.checkRateLimitLocked(session) {
		m.sendLocked(session, map[string]any{"type": "error", "message": "Too many requests. Please slow down."})
		return
	}

	switch msg.Type {
	case "update_profile":
		session.Name = sanitizeName(msg.Name, session.Name)
		if validAvatar(msg.Avatar) {
			session.Avatar = msg.Avatar
		}
		if m.statsStore != nil {
			m.statsStore.UpsertProfile(session.Token, session.Name, session.Avatar)
		}
		m.sendLocked(session, map[string]any{
			"type":    "profile_updated",
			"profile": map[string]string{"name": session.Name, "avatar": session.Avatar},
		})

	case "switch_token":
		nextToken := strings.TrimSpace(msg.Token)
		if len(nextToken) < 8 || len(nextToken) > 64 {
			m.sendLocked(session, map[string]any{"type": "error", "message": "Invalid Profile Sync Code (must be 8–64 chars)."})
			return
		}
		m.leaveCurrentRoomLocked(session)
		m.removeFromQueueLocked(session.Token)
		var existing *store.PlayerStats
		nextName := session.Name
		nextAvatar := session.Avatar
		if m.statsStore != nil {
			existing = m.statsStore.GetPlayerStats(nextToken)
			if existing != nil {
				nextName = existing.Name
				nextAvatar = existing.Avatar
			}
		}
		if session.Token != nextToken {
			session.Connected = false
			session.WS = nil
		}
		nextSession := m.getOrCreateSessionLocked(client, nextToken, nextName, nextAvatar)
		room, reclaimedName := m.syncSessionRoomAfterAuthLocked(nextSession)
		var myStats *store.PlayerStats
		if m.statsStore != nil {
			myStats = m.statsStore.GetPlayerStats(nextSession.Token)
		}
		m.sendLocked(nextSession, map[string]any{
			"type":        "welcome",
			"token":       nextSession.Token,
			"profile":     map[string]string{"name": nextSession.Name, "avatar": nextSession.Avatar},
			"myStats":     myStats,
			"publicRooms": m.getPublicRoomSummariesLocked(),
			"restored":    existing != nil,
		})
		m.sendReconnectedRoomStateLocked(nextSession, room, reclaimedName)

	case "get_leaderboard":
		entries := make([]store.LeaderboardEntry, 0)
		var myStats *store.PlayerStats
		if m.statsStore != nil {
			entries = m.statsStore.GetLeaderboard(15)
			myStats = m.statsStore.GetPlayerStats(session.Token)
		}
		m.sendLocked(session, map[string]any{
			"type":    "leaderboard",
			"entries": entries,
			"myStats": myStats,
		})

	case "list_public_rooms":
		m.sendLocked(session, map[string]any{
			"type":  "public_rooms",
			"rooms": m.getPublicRoomSummariesLocked(),
		})

	case "create_room":
		if len(m.rooms) >= maxRooms {
			m.sendLocked(session, map[string]any{"type": "error", "message": "Server room limit reached. Try joining an existing room."})
			return
		}
		if !m.checkRoomCreationRateLocked(session) {
			m.sendLocked(session, map[string]any{"type": "error", "message": "Creating rooms too fast. Please wait a minute."})
			return
		}
		m.leaveCurrentRoomLocked(session)
		m.removeFromQueueLocked(session.Token)
		room := m.createRoomLocked(session, msg.Settings, "friends")
		m.broadcastRoomStateLocked(room, nil, true)
		m.broadcastPublicRoomsLocked()

	case "create_bot_game":
		if len(m.rooms) >= maxRooms {
			m.sendLocked(session, map[string]any{"type": "error", "message": "Server room limit reached."})
			return
		}
		if !m.checkRoomCreationRateLocked(session) {
			m.sendLocked(session, map[string]any{"type": "error", "message": "Creating rooms too fast. Please wait a minute."})
			return
		}
		m.leaveCurrentRoomLocked(session)
		m.removeFromQueueLocked(session.Token)

		botCount := msg.BotCount
		if botCount == 0 {
			botCount = 3
		}
		botCount = clampInt(botCount, 1, 5)
		diff := normalizeBotDifficulty(msg.Difficulty)

		raw := RawSettings{}
		if msg.Settings != nil {
			raw = *msg.Settings
		}
		isPub := false
		maxP := botCount + 1
		raw.IsPublic = &isPub
		raw.MaxPlayers = &maxP

		room := m.createRoomLocked(session, &raw, "bots")
		for i := 0; i < botCount; i++ {
			m.addBotToRoomLocked(room, diff)
		}
		m.startRoomGameLocked(room, true)

	case "join_room":
		m.removeFromQueueLocked(session.Token)
		code := strings.ToUpper(strings.TrimSpace(msg.RoomID))
		room, ok := m.rooms[code]
		if !ok {
			m.sendLocked(session, map[string]any{"type": "error", "message": fmt.Sprintf("Room \"%s\" was not found.", code)})
			return
		}
		room.LastActivityAt = time.Now().UnixMilli()

		existingSeat := findSeatByToken(room, session.Token)
		reclaimedFromBot := false
		if existingSeat == nil {
			existingSeat = m.reclaimFormerBotSeatLocked(room, session, true)
			reclaimedFromBot = existingSeat != nil
		}
		if existingSeat != nil {
			if session.RoomID != "" && session.RoomID != room.ID {
				m.leaveCurrentRoomLocked(session)
			}
			existingSeat.Connected = true
			existingSeat.Name = session.Name
			existingSeat.Avatar = session.Avatar
			if existingSeat.disconnectTimer != nil {
				existingSeat.disconnectTimer.Stop()
				existingSeat.disconnectTimer = nil
				existingSeat.disconnectGen++
			}
			if room.Game != nil {
				for _, gp := range room.Game.Players {
					if gp.ID == existingSeat.ID {
						gp.Name = session.Name
						gp.Avatar = session.Avatar
						break
					}
				}
			}
			session.RoomID = room.ID
			m.sendRoomStateToSessionLocked(session, room, existingSeat.ID, false, nil, true)
			if reclaimedFromBot {
				m.addSystemChatLocked(room, "🔄 "+existingSeat.Name+" reconnected and reclaimed their seat!")
			}
			m.broadcastRoomStateLocked(room, nil, false)
			return
		}

		if idx := findSpectatorIdx(room, session.Token); idx != -1 {
			if session.RoomID != "" && session.RoomID != room.ID {
				m.leaveCurrentRoomLocked(session)
			}
			room.Spectators[idx].Connected = true
			room.Spectators[idx].Name = session.Name
			room.Spectators[idx].Avatar = session.Avatar
			session.RoomID = room.ID
			m.sendRoomStateToSessionLocked(session, room, room.Spectators[idx].ID, true, nil, true)
			m.broadcastRoomStateLocked(room, nil, false)
			return
		}

		if room.Status != "waiting" || len(room.Seats) >= room.Settings.MaxPlayers {
			if len(room.Spectators) >= 12 {
				m.sendLocked(session, map[string]any{"type": "error", "message": "That room and its spectator gallery are full."})
				return
			}
			m.leaveCurrentRoomLocked(session)
			spec := &Spectator{
				ID:        "spec_" + uuid.NewString()[:8],
				Token:     session.Token,
				Name:      session.Name,
				Avatar:    session.Avatar,
				Connected: true,
			}
			room.Spectators = append(room.Spectators, spec)
			session.RoomID = room.ID
			m.addSystemChatLocked(room, "👀 "+spec.Name+" joined as a spectator.")
			m.sendRoomStateToSessionLocked(session, room, spec.ID, true, nil, true)
			m.broadcastRoomStateLocked(room, nil, false)
			return
		}

		m.leaveCurrentRoomLocked(session)
		seat := makeHumanSeat(session)
		room.Seats = append(room.Seats, seat)
		session.RoomID = room.ID
		m.addSystemChatLocked(room, seat.Name+" joined the room.")
		m.sendRoomStateToSessionLocked(session, room, seat.ID, false, nil, true)
		m.broadcastRoomStateLocked(room, nil, false)
		m.broadcastPublicRoomsLocked()

	case "join_seat":
		room := m.roomForSessionLocked(session)
		if room == nil {
			return
		}
		specIdx := findSpectatorIdx(room, session.Token)
		if specIdx == -1 {
			return
		}
		if room.Status == "playing" && room.Game != nil {
			var botSeat *Seat
			for _, s := range room.Seats {
				if s.IsBot && (s.FormerToken != "" || (s.Token == "" && strings.HasSuffix(s.Name, " (Bot)"))) {
					botSeat = s
					break
				}
			}
			if botSeat == nil {
				for _, s := range room.Seats {
					if s.IsBot {
						botSeat = s
						break
					}
				}
			}
			if botSeat == nil {
				m.sendLocked(session, map[string]any{"type": "error", "message": "No Robot seats available to take over right now."})
				return
			}
			room.Spectators = append(room.Spectators[:specIdx], room.Spectators[specIdx+1:]...)
			oldName := botSeat.Name
			botSeat.IsBot = false
			botSeat.Token = session.Token
			botSeat.FormerToken = ""
			botSeat.Name = session.Name
			botSeat.Avatar = session.Avatar
			botSeat.Connected = true
			for _, gp := range room.Game.Players {
				if gp.ID == botSeat.ID {
					gp.IsBot = false
					gp.Name = session.Name
					gp.Avatar = session.Avatar
					break
				}
			}
			m.addSystemChatLocked(room, fmt.Sprintf("🔄 %s took over %s's seat!", session.Name, oldName))
			if cur := uno.GetCurrentPlayer(room.Game); cur != nil && cur.ID == botSeat.ID {
				m.scheduleNextAutomationLocked(room)
			}
			m.sendRoomStateToSessionLocked(session, room, botSeat.ID, false, nil, true)
			m.broadcastRoomStateLocked(room, nil, false)
			return
		}
		if len(room.Seats) >= room.Settings.MaxPlayers {
			m.sendLocked(session, map[string]any{"type": "error", "message": "No open player seats right now."})
			return
		}
		room.Spectators = append(room.Spectators[:specIdx], room.Spectators[specIdx+1:]...)
		seat := makeHumanSeat(session)
		room.Seats = append(room.Seats, seat)
		m.addSystemChatLocked(room, seat.Name+" took a seat at the table!")
		m.broadcastRoomStateLocked(room, nil, false)

	case "leave_room":
		m.leaveCurrentRoomLocked(session)
		m.sendLocked(session, map[string]any{"type": "left_room"})
		m.broadcastPublicRoomsLocked()

	case "join_matchmaking":
		m.leaveCurrentRoomLocked(session)
		m.removeFromQueueLocked(session.Token)
		pref := parsePreferredSize(msg.PreferredSize)
		m.matchQueue = append(m.matchQueue, queueEntry{
			token:         session.Token,
			preferredSize: pref,
			joinedAt:      time.Now().UnixMilli(),
		})
		var prefJSON any = pref
		if pref != "any" {
			if n, err := strconv.Atoi(pref); err == nil {
				prefJSON = n
			}
		}
		m.sendLocked(session, map[string]any{
			"type":          "matchmaking_status",
			"inQueue":       true,
			"preferredSize": prefJSON,
			"queueCount":    len(m.matchQueue),
		})
		m.tryMatchmakingLocked()

	case "leave_matchmaking":
		m.removeFromQueueLocked(session.Token)
		m.sendLocked(session, map[string]any{"type": "matchmaking_status", "inQueue": false})

	case "fill_matchmaking_with_bots":
		if len(m.rooms) >= maxRooms {
			m.sendLocked(session, map[string]any{"type": "error", "message": "Server room limit reached. Please try again shortly."})
			return
		}
		idx := -1
		for i, q := range m.matchQueue {
			if q.token == session.Token {
				idx = i
				break
			}
		}
		if idx == -1 {
			return
		}
		pref := m.matchQueue[idx].preferredSize
		m.removeFromQueueLocked(session.Token)
		targetCount := 4
		if pref != "any" {
			if n, err := strconv.Atoi(pref); err == nil && n >= 2 && n <= 6 {
				targetCount = n
			}
		}
		isPub := false
		turnTime := 25
		room := m.createRoomLocked(session, &RawSettings{
			IsPublic:    &isPub,
			MaxPlayers:  &targetCount,
			TurnTimeSec: &turnTime,
		}, "random")
		for len(room.Seats) < targetCount {
			m.addBotToRoomLocked(room, "smart")
		}
		m.addSystemChatLocked(room, "Quick Match filled remaining seats with Robots!")
		m.startRoomGameLocked(room, true)

	case "add_bot":
		room := m.requireHostRoomLocked(session)
		if room == nil || room.Status != "waiting" {
			return
		}
		if len(room.Seats) >= room.Settings.MaxPlayers {
			m.sendLocked(session, map[string]any{"type": "error", "message": "Room is already full."})
			return
		}
		diff := normalizeBotDifficulty(msg.Difficulty)
		bot := m.addBotToRoomLocked(room, diff)
		m.addSystemChatLocked(room, bot.Name+" joined the table.")
		m.broadcastRoomStateLocked(room, nil, false)
		m.broadcastPublicRoomsLocked()

	case "remove_seat":
		room := m.requireHostRoomLocked(session)
		if room == nil || room.Status != "waiting" {
			return
		}
		if msg.PlayerID == "" || msg.PlayerID == room.HostID {
			return
		}
		target := findSeatByID(room, msg.PlayerID)
		if target == nil {
			return
		}
		targetToken := target.Token
		targetIsBot := target.IsBot
		m.removeSeatFromRoomLocked(room, msg.PlayerID)
		if !targetIsBot && targetToken != "" {
			if ts, ok := m.sessions[targetToken]; ok {
				ts.RoomID = ""
				m.sendLocked(ts, map[string]any{"type": "kicked", "message": "You were removed by the host."})
			}
		}
		m.broadcastRoomStateLocked(room, nil, false)
		m.broadcastPublicRoomsLocked()

	case "update_settings":
		room := m.requireHostRoomLocked(session)
		if room == nil || room.Status != "waiting" {
			return
		}
		if msg.Settings != nil {
			s := msg.Settings
			if s.MaxPlayers != nil {
				mp := *s.MaxPlayers
				if mp < 2 {
					mp = 2
				}
				if mp < len(room.Seats) {
					mp = len(room.Seats)
				}
				if mp > 6 {
					mp = 6
				}
				room.Settings.MaxPlayers = mp
			}
			if s.StartingHandSize != nil {
				hs := *s.StartingHandSize
				if hs == 0 {
					hs = 7
				}
				room.Settings.StartingHandSize = clampInt(hs, 5, 10)
			}
			if s.Stacking != nil {
				room.Settings.Stacking = *s.Stacking
			}
			if s.ChallengeWild4 != nil {
				room.Settings.ChallengeWild4 = *s.ChallengeWild4
			}
			if s.SevenZero != nil {
				room.Settings.SevenZero = *s.SevenZero
			}
			if s.JumpIn != nil {
				room.Settings.JumpIn = *s.JumpIn
			}
			if s.DrawUntilPlayable != nil {
				room.Settings.DrawUntilPlayable = *s.DrawUntilPlayable
			}
			if s.IsPublic != nil {
				room.Settings.IsPublic = *s.IsPublic
			}
			if s.TargetScore != nil && isAllowedTargetScore(*s.TargetScore) {
				room.Settings.TargetScore = *s.TargetScore
			}
			if s.TurnTimeSec != nil && isAllowedTurnTime(*s.TurnTimeSec) {
				room.Settings.TurnTimeSec = *s.TurnTimeSec
			}
		}
		room.LastActivityAt = time.Now().UnixMilli()
		m.broadcastRoomStateLocked(room, nil, false)
		m.broadcastPublicRoomsLocked()

	case "start_game":
		room := m.requireHostRoomLocked(session)
		if room == nil || room.Status != "waiting" {
			return
		}
		if len(room.Seats) < 2 {
			m.sendLocked(session, map[string]any{"type": "error", "message": "Need at least 2 players (or add a Robot) to start."})
			return
		}
		m.startRoomGameLocked(room, false)
		m.broadcastPublicRoomsLocked()

	case "rematch":
		room := m.roomForSessionLocked(session)
		if room == nil || room.Status != "finished" {
			return
		}
		if len(room.Seats) < 2 {
			m.sendLocked(session, map[string]any{"type": "error", "message": "Need at least 2 players for a rematch."})
			return
		}
		if room.Mode == "random" {
			seat := findSeatByToken(room, session.Token)
			if seat == nil {
				return
			}
			if room.rematchVotes == nil {
				room.rematchVotes = make(map[string]struct{})
			}
			_, alreadyVoted := room.rematchVotes[seat.ID]
			if !alreadyVoted {
				room.rematchVotes[seat.ID] = struct{}{}
			}
			connectedHumans := 0
			readyCount := 0
			for _, s := range room.Seats {
				if !s.IsBot && s.Connected {
					connectedHumans++
					if _, voted := room.rematchVotes[s.ID]; voted {
						readyCount++
					}
				}
			}
			allReady := connectedHumans > 0 && readyCount == connectedHumans
			if !allReady {
				if !alreadyVoted {
					m.addSystemChatLocked(room, fmt.Sprintf("🔄 %s wants a rematch (%d/%d ready).", seat.Name, readyCount, connectedHumans))
					m.broadcastRoomStateLocked(room, nil, false)
				}
				return
			}
		} else {
			if m.requireHostRoomLocked(session) == nil {
				return
			}
		}
		if room.MatchWinnerID != nil {
			for _, s := range room.Seats {
				s.Score = 0
			}
			room.MatchWinnerID = nil
		}
		room.rematchVotes = make(map[string]struct{})
		m.startRoomGameLocked(room, false)

	case "play_card":
		room, seat := m.getPlayerGameContextLocked(session)
		if room == nil {
			return
		}
		res := uno.PlayCard(room.Game, seat.ID, msg.CardID, msg.ChosenColor, time.Now().UnixMilli(), uno.PlayOptions{
			SwapTargetID: msg.SwapTargetID,
		})
		if !res.OK {
			m.sendLocked(session, map[string]any{"type": "error", "message": res.Error})
			return
		}
		m.handleEngineEventsLocked(room, res.Events)
		cue := "play"
		if res.PenalizedForNoUno {
			cue = "uno_penalty"
		}
		m.afterGameMutationLocked(room, strPtr(cue), false)

	case "jump_in":
		room, seat := m.getPlayerGameContextLocked(session)
		if room == nil {
			return
		}
		res := uno.JumpInCard(room.Game, seat.ID, msg.CardID, time.Now().UnixMilli(), uno.PlayOptions{
			SwapTargetID: msg.SwapTargetID,
		})
		if !res.OK {
			m.sendLocked(session, map[string]any{"type": "error", "message": res.Error})
			return
		}
		m.addSystemChatLocked(room, "⚡ "+seat.Name+" jumped in!")
		m.handleEngineEventsLocked(room, res.Events)
		m.afterGameMutationLocked(room, strPtr("play"), false)

	case "challenge_wild4":
		room, seat := m.getPlayerGameContextLocked(session)
		if room == nil {
			return
		}
		res := uno.ChallengeWild4(room.Game, seat.ID, time.Now().UnixMilli())
		if !res.OK {
			m.sendLocked(session, map[string]any{"type": "error", "message": res.Error})
			return
		}
		if res.WonChallenge && m.statsStore != nil {
			m.statsStore.RecordBluffCatch(session.Token)
		}
		m.addSystemChatLocked(room, res.Text)
		cue := "uno_penalty"
		if res.WonChallenge {
			cue = "uno"
		}
		m.afterGameMutationLocked(room, strPtr(cue), false)

	case "draw_card":
		room, seat := m.getPlayerGameContextLocked(session)
		if room == nil {
			return
		}
		res := uno.DrawCard(room.Game, seat.ID, time.Now().UnixMilli())
		if !res.OK {
			m.sendLocked(session, map[string]any{"type": "error", "message": res.Error})
			return
		}
		m.afterGameMutationLocked(room, strPtr("draw"), false)

	case "pass_turn":
		room, seat := m.getPlayerGameContextLocked(session)
		if room == nil {
			return
		}
		res := uno.PassTurn(room.Game, seat.ID, time.Now().UnixMilli())
		if !res.OK {
			m.sendLocked(session, map[string]any{"type": "error", "message": res.Error})
			return
		}
		m.afterGameMutationLocked(room, strPtr("pass"), false)

	case "say_uno":
		room, seat := m.getPlayerGameContextLocked(session)
		if room == nil {
			return
		}
		res := uno.SayUno(room.Game, seat.ID, time.Now().UnixMilli())
		if !res.OK {
			m.sendLocked(session, map[string]any{"type": "error", "message": res.Error})
			return
		}
		m.addSystemChatLocked(room, seat.Name+" shouted UNO!")
		m.syncUnoTimersLocked(room)
		m.broadcastRoomStateLocked(room, strPtr("uno"), false)

	case "catch_uno":
		room, seat := m.getPlayerGameContextLocked(session)
		if room == nil {
			return
		}
		if msg.TargetPlayerID == "" || msg.TargetPlayerID == seat.ID {
			return
		}
		res := uno.ApplyUnoPenalty(room.Game, msg.TargetPlayerID, seat.Name, time.Now().UnixMilli())
		if !res.OK {
			m.sendLocked(session, map[string]any{"type": "error", "message": res.Error})
			return
		}
		if m.statsStore != nil {
			m.statsStore.RecordUnoCatch(session.Token)
		}
		m.addSystemChatLocked(room, res.Text)
		m.syncUnoTimersLocked(room)
		m.broadcastRoomStateLocked(room, strPtr("uno_penalty"), false)

	case "send_chat":
		room := m.roomForSessionLocked(session)
		if room == nil {
			return
		}
		now := time.Now().UnixMilli()
		if now-session.LastChatAt < 350 {
			return
		}
		session.LastChatAt = now
		room.LastActivityAt = now
		text := sanitizeChat(msg.Text)
		if text == "" {
			return
		}
		entry := ChatMessage{
			ID:         uuid.NewString(),
			Kind:       "user",
			SenderID:   viewerIDForSession(room, session),
			SenderName: session.Name,
			Avatar:     session.Avatar,
			Text:       text,
			At:         now,
		}
		room.Chat = append(room.Chat, entry)
		if len(room.Chat) > 80 {
			room.Chat = room.Chat[len(room.Chat)-80:]
		}
		m.broadcastToRoomLocked(room, map[string]any{"type": "chat_message", "message": entry})

	case "send_reaction":
		room := m.roomForSessionLocked(session)
		if room == nil {
			return
		}
		if _, ok := allowedEmojis[msg.Emoji]; !ok {
			return
		}
		room.LastActivityAt = time.Now().UnixMilli()
		m.broadcastToRoomLocked(room, map[string]any{
			"type":       "reaction",
			"senderId":   viewerIDForSession(room, session),
			"senderName": session.Name,
			"emoji":      msg.Emoji,
		})
	}
}

func makeHumanSeat(session *Session) *Seat {
	return &Seat{
		ID:        "p_" + uuid.NewString()[:8],
		Token:     session.Token,
		Name:      session.Name,
		Avatar:    session.Avatar,
		IsBot:     false,
		Connected: true,
	}
}

func (m *Manager) createRoomLocked(hostSession *Session, raw *RawSettings, mode string) *Room {
	id := generateRoomID()
	for {
		if _, exists := m.rooms[id]; !exists {
			break
		}
		id = generateRoomID()
	}

	settings := Settings{
		MaxPlayers:       4,
		StartingHandSize: 7,
		Stacking:         true,
		ChallengeWild4:   true,
		SevenZero:        false,
		JumpIn:           false,
		TargetScore:      500,
		IsPublic:         false,
		TurnTimeSec:      25,
	}
	if raw != nil {
		if raw.MaxPlayers != nil {
			mp := *raw.MaxPlayers
			if mp == 0 {
				mp = 4
			}
			settings.MaxPlayers = clampInt(mp, 2, 6)
		}
		if raw.StartingHandSize != nil {
			hs := *raw.StartingHandSize
			if hs == 0 {
				hs = 7
			}
			settings.StartingHandSize = clampInt(hs, 5, 10)
		}
		if raw.Stacking != nil {
			settings.Stacking = *raw.Stacking
		}
		if raw.ChallengeWild4 != nil {
			settings.ChallengeWild4 = *raw.ChallengeWild4
		}
		if raw.SevenZero != nil {
			settings.SevenZero = *raw.SevenZero
		}
		if raw.JumpIn != nil {
			settings.JumpIn = *raw.JumpIn
		}
		if raw.DrawUntilPlayable != nil {
			settings.DrawUntilPlayable = *raw.DrawUntilPlayable
		}
		if raw.TargetScore != nil && isAllowedTargetScore(*raw.TargetScore) {
			settings.TargetScore = *raw.TargetScore
		}
		if raw.IsPublic != nil {
			settings.IsPublic = *raw.IsPublic
		}
		if raw.TurnTimeSec != nil && isAllowedTurnTime(*raw.TurnTimeSec) {
			settings.TurnTimeSec = *raw.TurnTimeSec
		}
	}

	hostSeat := makeHumanSeat(hostSession)
	now := time.Now().UnixMilli()
	room := &Room{
		ID:             id,
		Mode:           mode,
		HostID:         hostSeat.ID,
		Status:         "waiting",
		Settings:       settings,
		Seats:          []*Seat{hostSeat},
		Spectators:     make([]*Spectator, 0),
		rematchVotes:   make(map[string]struct{}),
		Chat:           make([]ChatMessage, 0),
		unoTimers:      make(map[string]*unoTimerHandle),
		CreatedAt:      now,
		LastActivityAt: now,
	}

	m.rooms[id] = room
	hostSession.RoomID = id
	if mode == "friends" {
		m.addSystemChatLocked(room, fmt.Sprintf("%s created room %s.", hostSeat.Name, id))
	}
	return room
}

func (m *Manager) addBotToRoomLocked(room *Room, difficulty string) *Seat {
	used := make(map[string]struct{}, len(room.Seats))
	for _, s := range room.Seats {
		used[s.Name] = struct{}{}
	}
	baseName := fmt.Sprintf("Robot-%d", len(room.Seats)+1)
	for _, candidate := range botNames {
		if _, taken := used[candidate]; !taken {
			baseName = candidate
			break
		}
	}
	bot := &Seat{
		ID:         "bot_" + uuid.NewString()[:8],
		Name:       baseName,
		Avatar:     botAvatars[len(room.Seats)%len(botAvatars)],
		IsBot:      true,
		Difficulty: difficulty,
		Connected:  true,
	}
	room.Seats = append(room.Seats, bot)
	return bot
}

func (m *Manager) removeSeatFromRoomLocked(room *Room, seatID string) {
	idx := -1
	for i, s := range room.Seats {
		if s.ID == seatID {
			idx = i
			break
		}
	}
	if idx == -1 {
		return
	}
	removed := room.Seats[idx]
	room.Seats = append(room.Seats[:idx], room.Seats[idx+1:]...)
	if room.rematchVotes != nil {
		delete(room.rematchVotes, seatID)
	}
	if removed.disconnectTimer != nil {
		removed.disconnectTimer.Stop()
		removed.disconnectTimer = nil
		removed.disconnectGen++
	}

	hasHuman := false
	for _, s := range room.Seats {
		if !s.IsBot {
			hasHuman = true
			break
		}
	}
	if !hasHuman {
		m.destroyRoomLocked(room.ID)
		return
	}

	if room.HostID == seatID {
		for _, s := range room.Seats {
			if !s.IsBot {
				room.HostID = s.ID
				m.addSystemChatLocked(room, s.Name+" is now the room host.")
				break
			}
		}
	}
	m.addSystemChatLocked(room, removed.Name+" left the room.")
}

func (m *Manager) leaveCurrentRoomLocked(session *Session) {
	if session.RoomID == "" {
		return
	}
	room, exists := m.rooms[session.RoomID]
	session.RoomID = ""
	if !exists {
		return
	}

	if specIdx := findSpectatorIdx(room, session.Token); specIdx != -1 {
		spec := room.Spectators[specIdx]
		room.Spectators = append(room.Spectators[:specIdx], room.Spectators[specIdx+1:]...)
		m.addSystemChatLocked(room, spec.Name+" stopped spectating.")
		m.broadcastRoomStateLocked(room, nil, false)
		return
	}

	seat := findSeatByToken(room, session.Token)
	if seat == nil {
		return
	}
	if room.rematchVotes != nil {
		delete(room.rematchVotes, seat.ID)
	}

	if room.Status == "playing" && room.Game != nil {
		var remainingHumans []*Seat
		for _, s := range room.Seats {
			if !s.IsBot && s.ID != seat.ID {
				remainingHumans = append(remainingHumans, s)
			}
		}
		if len(remainingHumans) == 0 {
			m.destroyRoomLocked(room.ID)
			return
		}
		seat.IsBot = true
		seat.Difficulty = "smart"
		seat.Name = seat.Name + " (Bot)"
		seat.Token = ""
		for _, gp := range room.Game.Players {
			if gp.ID == seat.ID {
				gp.IsBot = true
				gp.Difficulty = "smart"
				gp.Name = seat.Name
				break
			}
		}
		if room.HostID == seat.ID {
			room.HostID = remainingHumans[0].ID
			m.addSystemChatLocked(room, remainingHumans[0].Name+" is now the room host.")
		}
		m.addSystemChatLocked(room, seat.Name+" took over the seat.")
		m.broadcastRoomStateLocked(room, nil, false)
		if cur := uno.GetCurrentPlayer(room.Game); cur != nil && cur.ID == seat.ID {
			m.scheduleNextAutomationLocked(room)
		}
	} else {
		m.removeSeatFromRoomLocked(room, seat.ID)
		if _, stillExists := m.rooms[room.ID]; stillExists {
			m.broadcastRoomStateLocked(room, nil, false)
		}
	}
}

func (m *Manager) destroyRoomLocked(roomID string) {
	room, exists := m.rooms[roomID]
	if !exists {
		return
	}
	m.clearAllTimersLocked(room)
	for _, seat := range room.Seats {
		if seat.disconnectTimer != nil {
			seat.disconnectTimer.Stop()
			seat.disconnectTimer = nil
			seat.disconnectGen++
		}
		for _, t := range []string{seat.Token, seat.FormerToken} {
			if t == "" {
				continue
			}
			if s, ok := m.sessions[t]; ok && s.RoomID == roomID {
				s.RoomID = ""
			}
		}
	}
	for _, sp := range room.Spectators {
		if s, ok := m.sessions[sp.Token]; ok && s.RoomID == roomID {
			s.RoomID = ""
		}
	}
	delete(m.rooms, roomID)
}

func (m *Manager) roomForSessionLocked(session *Session) *Room {
	if session.RoomID == "" {
		return nil
	}
	return m.rooms[session.RoomID]
}

func (m *Manager) requireHostRoomLocked(session *Session) *Room {
	room := m.roomForSessionLocked(session)
	if room == nil {
		return nil
	}
	seat := findSeatByToken(room, session.Token)
	if seat == nil || room.HostID != seat.ID {
		m.sendLocked(session, map[string]any{"type": "error", "message": "Only the room host can do that."})
		return nil
	}
	return room
}

func (m *Manager) getPlayerGameContextLocked(session *Session) (*Room, *Seat) {
	room := m.roomForSessionLocked(session)
	if room == nil || room.Status != "playing" || room.Game == nil {
		return nil, nil
	}
	seat := findSeatByToken(room, session.Token)
	if seat == nil {
		return nil, nil
	}
	room.LastActivityAt = time.Now().UnixMilli()
	return room, seat
}

func (m *Manager) startRoomGameLocked(room *Room, includeChat bool) {
	m.clearAllTimersLocked(room)
	room.Status = "playing"
	room.rematchVotes = make(map[string]struct{})
	room.LastActivityAt = time.Now().UnixMilli()

	infos := make([]uno.PlayerInfo, len(room.Seats))
	for i, s := range room.Seats {
		infos[i] = uno.PlayerInfo{
			ID:         s.ID,
			Name:       s.Name,
			IsBot:      s.IsBot,
			Difficulty: s.Difficulty,
			Avatar:     s.Avatar,
		}
	}

	stack := room.Settings.Stacking
	chal := room.Settings.ChallengeWild4
	room.Game = uno.CreateGame(infos, uno.CreateOptions{
		StartingHandSize:  room.Settings.StartingHandSize,
		Stacking:          &stack,
		ChallengeWild4:    &chal,
		SevenZero:         room.Settings.SevenZero,
		JumpIn:            room.Settings.JumpIn,
		DrawUntilPlayable: room.Settings.DrawUntilPlayable,
		UnoGraceMs:        uno.DefaultUnoGraceMs,
	}, time.Now().UnixMilli())

	m.addSystemChatLocked(room, "Round started! Good luck!")
	m.afterGameMutationLocked(room, strPtr("start"), includeChat)
}

func (m *Manager) handleEngineEventsLocked(room *Room, events []uno.Event) {
	for _, ev := range events {
		switch ev.Type {
		case "uno_safe":
			m.addSystemChatLocked(room, ev.PlayerName+" shouted UNO!")
		case "uno_penalty":
			m.addSystemChatLocked(room, ev.Text)
		case "win":
			seat := findSeatByID(room, ev.WinnerID)
			pts := 0
			for _, r := range room.Game.RoundScores {
				if r.IsWinner {
					pts = r.HandPoints
					break
				}
			}
			if seat != nil {
				seat.Wins++
				seat.Score += pts
				if room.Settings.TargetScore > 0 && seat.Score >= room.Settings.TargetScore {
					winnerID := seat.ID
					room.MatchWinnerID = &winnerID
				}
			}
			if m.statsStore != nil && len(room.Game.RoundScores) > 0 {
				outcomes := make([]store.RoundOutcome, len(room.Game.RoundScores))
				for i, r := range room.Game.RoundScores {
					outcomes[i] = store.RoundOutcome{ID: r.ID, HandPoints: r.HandPoints, IsWinner: r.IsWinner, MaxStack: r.MaxStack, MaxHandSize: r.MaxHandSize}
				}
				parts := make([]store.RoundParticipant, len(room.Seats))
				for i, s := range room.Seats {
					parts[i] = store.RoundParticipant{ID: s.ID, Token: s.Token, Name: s.Name, Avatar: s.Avatar, IsBot: s.IsBot}
				}
				m.statsStore.RecordRoundResult(outcomes, parts)
			}
			room.Status = "finished"
			if room.MatchWinnerID != nil {
				m.addSystemChatLocked(room, fmt.Sprintf("👑 %s won the round (+%d pts) and became Match Champion!", ev.WinnerName, pts))
			} else {
				m.addSystemChatLocked(room, fmt.Sprintf("🏆 %s won the round (+%d pts)!", ev.WinnerName, pts))
			}
		}
	}
}

func (m *Manager) afterGameMutationLocked(room *Room, soundCue *string, includeChat bool) {
	if room.Game == nil {
		return
	}
	if room.Game.WinnerID != nil {
		room.Status = "finished"
		m.clearAllTimersLocked(room)
		m.broadcastRoomStateLocked(room, strPtr("win"), includeChat)
		return
	}
	m.syncUnoTimersLocked(room)
	m.scheduleNextAutomationLocked(room)
	m.broadcastRoomStateLocked(room, soundCue, includeChat)
}

func (m *Manager) clearUnoTimersLocked(room *Room) {
	for id, h := range room.unoTimers {
		if h.timer != nil {
			h.timer.Stop()
		}
		delete(room.unoTimers, id)
	}
}

func (m *Manager) clearAllTimersLocked(room *Room) {
	if room.botTimer != nil {
		room.botTimer.Stop()
		room.botTimer = nil
	}
	room.botTimerGen++
	if room.turnTimer != nil {
		room.turnTimer.Stop()
		room.turnTimer = nil
	}
	room.turnTimerGen++
	room.TurnDeadlineAt = nil
	m.clearUnoTimersLocked(room)
}

// SyncTimers re-arms room timers after manual state adjustments (helpful in tests).
func (m *Manager) SyncTimers(roomID string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if room, ok := m.rooms[roomID]; ok {
		m.syncUnoTimersLocked(room)
	}
}

func (m *Manager) syncUnoTimersLocked(room *Room) {
	m.clearUnoTimersLocked(room)
	if room.Game == nil || room.Game.WinnerID != nil {
		return
	}
	now := time.Now().UnixMilli()
	for _, p := range room.Game.Players {
		if p.UnoVulnerable && p.UnoDeadlineAt != nil {
			delayMs := *p.UnoDeadlineAt - now
			if delayMs < 50 {
				delayMs = 50
			}
			playerID := p.ID
			roomID := room.ID
			handle := &unoTimerHandle{gen: uint64(now) + uint64(rand.IntN(100000))}
			expectedGen := handle.gen
			handle.timer = time.AfterFunc(time.Duration(delayMs)*time.Millisecond, func() {
				m.onUnoTimerExpired(roomID, playerID, expectedGen)
			})
			room.unoTimers[playerID] = handle
		}
	}
}

func (m *Manager) onUnoTimerExpired(roomID, playerID string, expectedGen uint64) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closed {
		return
	}
	room, ok := m.rooms[roomID]
	if !ok || room.Game == nil || room.Game.WinnerID != nil {
		return
	}
	h, exists := room.unoTimers[playerID]
	if !exists || h.gen != expectedGen {
		return
	}
	delete(room.unoTimers, playerID)
	penalties := uno.CheckExpiredUnoPenalties(room.Game, time.Now().UnixMilli())
	if len(penalties) > 0 {
		for _, p := range penalties {
			m.addSystemChatLocked(room, p.Text)
		}
		m.broadcastRoomStateLocked(room, strPtr("uno_penalty"), false)
	}
}

func (m *Manager) scheduleNextAutomationLocked(room *Room) {
	if room.botTimer != nil {
		room.botTimer.Stop()
		room.botTimer = nil
	}
	room.botTimerGen++
	if room.turnTimer != nil {
		room.turnTimer.Stop()
		room.turnTimer = nil
	}
	room.turnTimerGen++
	room.TurnDeadlineAt = nil

	if room.Game == nil || room.Game.WinnerID != nil || room.Status != "playing" {
		return
	}

	current := uno.GetCurrentPlayer(room.Game)
	if current == nil {
		return
	}

	roomID := room.ID
	currentID := current.ID

	if current.IsBot {
		delayMs := 1250 + rand.IntN(400)
		if room.Game.DrawnCardID != nil {
			delayMs = 750
		}
		expectedGen := room.botTimerGen
		room.botTimer = time.AfterFunc(time.Duration(delayMs)*time.Millisecond, func() {
			m.executeBotTurn(roomID, currentID, expectedGen)
		})
	} else if room.Settings.TurnTimeSec > 0 {
		ms := int64(room.Settings.TurnTimeSec) * 1000
		deadline := time.Now().UnixMilli() + ms
		room.TurnDeadlineAt = &deadline
		expectedGen := room.turnTimerGen
		room.turnTimer = time.AfterFunc(time.Duration(ms)*time.Millisecond, func() {
			m.executeTurnTimeout(roomID, currentID, expectedGen)
		})
	}
}

func (m *Manager) executeBotTurn(roomID, botID string, expectedGen uint64) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closed {
		return
	}
	room, ok := m.rooms[roomID]
	if !ok || room.Game == nil || room.Game.WinnerID != nil || room.botTimerGen != expectedGen {
		return
	}
	room.botTimer = nil
	current := uno.GetCurrentPlayer(room.Game)
	if current == nil || current.ID != botID {
		return
	}

	move := uno.ChooseBotMove(room.Game, botID)
	if move == nil {
		return
	}
	now := time.Now().UnixMilli()

	switch move.Action {
	case "challenge_wild4":
		res := uno.ChallengeWild4(room.Game, botID, now)
		if res.OK {
			m.addSystemChatLocked(room, res.Text)
			cue := "uno_penalty"
			if res.WonChallenge {
				cue = "uno"
			}
			m.afterGameMutationLocked(room, strPtr(cue), false)
		}
	case "play":
		if move.ShouldSayUno {
			uno.SayUno(room.Game, botID, now)
		}
		res := uno.PlayCard(room.Game, botID, move.CardID, move.ChosenColor, now, uno.PlayOptions{
			SwapTargetID: move.SwapTargetID,
		})
		if res.OK {
			m.handleEngineEventsLocked(room, res.Events)
			cue := "play"
			if res.PenalizedForNoUno {
				cue = "uno_penalty"
			}
			m.afterGameMutationLocked(room, strPtr(cue), false)
		}
	case "draw":
		res := uno.DrawCard(room.Game, botID, now)
		if res.OK {
			m.afterGameMutationLocked(room, strPtr("draw"), false)
		}
	case "pass":
		res := uno.PassTurn(room.Game, botID, now)
		if res.OK {
			m.afterGameMutationLocked(room, strPtr("pass"), false)
		}
	}
}

func (m *Manager) executeTurnTimeout(roomID, playerID string, expectedGen uint64) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closed {
		return
	}
	room, ok := m.rooms[roomID]
	if !ok || room.Game == nil || room.Game.WinnerID != nil || room.turnTimerGen != expectedGen {
		return
	}
	room.turnTimer = nil
	current := uno.GetCurrentPlayer(room.Game)
	if current == nil || current.ID != playerID {
		return
	}
	now := time.Now().UnixMilli()
	if room.Game.DrawnCardID != nil {
		uno.PassTurn(room.Game, playerID, now)
		m.addSystemChatLocked(room, current.Name+" timed out and passed.")
		m.afterGameMutationLocked(room, strPtr("pass"), false)
	} else {
		res := uno.DrawCard(room.Game, playerID, now)
		if res.OK && res.CanPlayDrawn {
			uno.PassTurn(room.Game, playerID, now)
		}
		m.addSystemChatLocked(room, current.Name+" timed out and drew a card.")
		m.afterGameMutationLocked(room, strPtr("draw"), false)
	}
}

func (m *Manager) removeFromQueueLocked(token string) {
	for i, q := range m.matchQueue {
		if q.token == token {
			m.matchQueue = append(m.matchQueue[:i], m.matchQueue[i+1:]...)
			return
		}
	}
}

func (m *Manager) tryMatchmakingLocked() {
	filtered := m.matchQueue[:0]
	for _, q := range m.matchQueue {
		s, ok := m.sessions[q.token]
		if ok && s.Connected && s.RoomID == "" {
			filtered = append(filtered, q)
		}
	}
	m.matchQueue = filtered

	for _, size := range []int{6, 5, 4, 3, 2} {
		sizeStr := strconv.Itoa(size)
		var candidates []queueEntry
		var exactOnly []queueEntry
		for _, q := range m.matchQueue {
			if q.preferredSize == sizeStr || q.preferredSize == "any" {
				candidates = append(candidates, q)
			}
			if q.preferredSize == sizeStr {
				exactOnly = append(exactOnly, q)
			}
		}
		if len(exactOnly) >= size || (size == 2 && len(candidates) >= 2) {
			source := candidates
			if len(exactOnly) >= size {
				source = exactOnly
			}
			picked := append([]queueEntry(nil), source[:size]...)
			m.launchMatchedRoomLocked(picked)
			m.tryMatchmakingLocked()
			return
		}
	}
}

func (m *Manager) launchMatchedRoomLocked(entries []queueEntry) {
	if len(m.rooms) >= maxRooms {
		return
	}
	var sessions []*Session
	for _, e := range entries {
		if s, ok := m.sessions[e.token]; ok && s.Connected {
			sessions = append(sessions, s)
		}
	}
	if len(sessions) < 2 {
		return
	}
	for _, e := range entries {
		m.removeFromQueueLocked(e.token)
	}

	host := sessions[0]
	others := sessions[1:]
	isPub := false
	maxP := len(sessions)
	turnTime := 25
	room := m.createRoomLocked(host, &RawSettings{
		IsPublic:    &isPub,
		MaxPlayers:  &maxP,
		TurnTimeSec: &turnTime,
	}, "random")
	for _, s := range others {
		seat := makeHumanSeat(s)
		room.Seats = append(room.Seats, seat)
		s.RoomID = room.ID
	}
	m.addSystemChatLocked(room, "Random Match found! Starting game...")
	m.startRoomGameLocked(room, true)
}

func (m *Manager) addSystemChatLocked(room *Room, text string) {
	entry := ChatMessage{
		ID:   uuid.NewString(),
		Kind: "system",
		Text: text,
		At:   time.Now().UnixMilli(),
	}
	room.Chat = append(room.Chat, entry)
	if len(room.Chat) > 80 {
		room.Chat = room.Chat[len(room.Chat)-80:]
	}
	m.broadcastToRoomLocked(room, map[string]any{"type": "chat_message", "message": entry})
}

func (m *Manager) broadcastToRoomLocked(room *Room, payload any) {
	for _, seat := range room.Seats {
		if seat.IsBot || seat.Token == "" {
			continue
		}
		if s, ok := m.sessions[seat.Token]; ok && s.Connected {
			m.sendLocked(s, payload)
		}
	}
	for _, spec := range room.Spectators {
		if s, ok := m.sessions[spec.Token]; ok && s.Connected {
			m.sendLocked(s, payload)
		}
	}
}

func (m *Manager) buildRoomPayloadLocked(room *Room, viewerSeatID string, isSpectator bool, soundCue *string, includeChat bool) map[string]any {
	seats := make([]Seat, len(room.Seats))
	for i, s := range room.Seats {
		seats[i] = Seat{
			ID:         s.ID,
			Name:       s.Name,
			Avatar:     s.Avatar,
			IsBot:      s.IsBot,
			Difficulty: s.Difficulty,
			Connected:  s.Connected,
			Wins:       s.Wins,
			Score:      s.Score,
		}
	}
	specs := make([]Spectator, len(room.Spectators))
	for i, sp := range room.Spectators {
		specs[i] = Spectator{
			ID:     sp.ID,
			Name:   sp.Name,
			Avatar: sp.Avatar,
		}
	}

	mode := room.Mode
	if mode == "" {
		mode = "friends"
	}

	votes := make([]string, 0, len(room.rematchVotes))
	for id := range room.rematchVotes {
		votes = append(votes, id)
	}

	payload := RoomPayload{
		ID:             room.ID,
		Mode:           mode,
		HostID:         room.HostID,
		MySeatID:       viewerSeatID,
		IsSpectator:    isSpectator,
		Status:         room.Status,
		Settings:       room.Settings,
		MatchWinnerID:  room.MatchWinnerID,
		RematchVotes:   votes,
		TurnDeadlineAt: room.TurnDeadlineAt,
		Seats:          seats,
		Spectators:     specs,
		Game:           uno.SerializeForPlayer(room.Game, viewerSeatID),
	}

	if includeChat {
		start := 0
		if len(room.Chat) > 50 {
			start = len(room.Chat) - 50
		}
		chatSlice := make([]ChatMessage, len(room.Chat)-start)
		copy(chatSlice, room.Chat[start:])
		payload.Chat = chatSlice
	}

	return map[string]any{
		"type":     "room_state",
		"soundCue": soundCue,
		"room":     payload,
	}
}

func (m *Manager) sendRoomStateToSessionLocked(session *Session, room *Room, viewerSeatID string, isSpectator bool, soundCue *string, includeChat bool) {
	m.sendLocked(session, m.buildRoomPayloadLocked(room, viewerSeatID, isSpectator, soundCue, includeChat))
}

func (m *Manager) broadcastRoomStateLocked(room *Room, soundCue *string, includeChat bool) {
	for _, seat := range room.Seats {
		if seat.IsBot || seat.Token == "" {
			continue
		}
		if s, ok := m.sessions[seat.Token]; ok && s.Connected {
			m.sendLocked(s, m.buildRoomPayloadLocked(room, seat.ID, false, soundCue, includeChat))
		}
	}
	for _, spec := range room.Spectators {
		if s, ok := m.sessions[spec.Token]; ok && s.Connected {
			m.sendLocked(s, m.buildRoomPayloadLocked(room, spec.ID, true, soundCue, includeChat))
		}
	}
}

func (m *Manager) getPublicRoomSummariesLocked() []PublicRoomSummary {
	list := make([]PublicRoomSummary, 0)
	for _, room := range m.rooms {
		if room.Settings.IsPublic && room.Status == "waiting" {
			hostName := "Host"
			if host := findSeatByID(room, room.HostID); host != nil {
				hostName = host.Name
			}
			list = append(list, PublicRoomSummary{
				ID:          room.ID,
				HostName:    hostName,
				PlayerCount: len(room.Seats),
				MaxPlayers:  room.Settings.MaxPlayers,
				Stacking:    room.Settings.Stacking,
				SevenZero:   room.Settings.SevenZero,
				JumpIn:      room.Settings.JumpIn,
			})
		}
	}
	return list
}

func (m *Manager) broadcastPublicRoomsLocked() {
	rooms := m.getPublicRoomSummariesLocked()
	for _, session := range m.sessions {
		if session.Connected && session.RoomID == "" {
			m.sendLocked(session, map[string]any{"type": "public_rooms", "rooms": rooms})
		}
	}
}

func viewerIDForSession(room *Room, session *Session) string {
	if seat := findSeatByToken(room, session.Token); seat != nil {
		return seat.ID
	}
	if idx := findSpectatorIdx(room, session.Token); idx != -1 {
		return room.Spectators[idx].ID
	}
	return session.Token
}

func findSeatByToken(room *Room, token string) *Seat {
	if token == "" {
		return nil
	}
	for _, s := range room.Seats {
		if s.Token == token {
			return s
		}
	}
	return nil
}

func findSeatByID(room *Room, id string) *Seat {
	for _, s := range room.Seats {
		if s.ID == id {
			return s
		}
	}
	return nil
}

func findSpectatorIdx(room *Room, token string) int {
	for i, sp := range room.Spectators {
		if sp.Token == token {
			return i
		}
	}
	return -1
}

func parsePreferredSize(raw json.RawMessage) string {
	if len(raw) == 0 {
		return "any"
	}
	var asInt int
	if err := json.Unmarshal(raw, &asInt); err == nil {
		if asInt >= 2 && asInt <= 6 {
			return strconv.Itoa(asInt)
		}
	}
	var asStr string
	if err := json.Unmarshal(raw, &asStr); err == nil {
		switch asStr {
		case "2", "3", "4", "5", "6":
			return asStr
		}
	}
	return "any"
}

func clampInt(val, minV, maxV int) int {
	if val < minV {
		return minV
	}
	if val > maxV {
		return maxV
	}
	return val
}

func isAllowedTargetScore(v int) bool {
	return v == 0 || v == 200 || v == 500
}

func isAllowedTurnTime(v int) bool {
	return v == 0 || v == 15 || v == 25 || v == 35
}

func strPtr(s string) *string {
	return &s
}

func orDefault(v, fallback string) string {
	if v == "" {
		return fallback
	}
	return v
}

func normalizeBotDifficulty(raw string) string {
	switch raw {
	case "smart", "casual", "bluffer", "hoarder":
		return raw
	default:
		return "smart"
	}
}
