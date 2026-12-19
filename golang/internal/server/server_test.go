package server

import (
	"bufio"
	"crypto/rand"
	"crypto/sha1"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"uno_for_all/internal/rooms"
	"uno_for_all/internal/uno"
)

type testWSClient struct {
	conn   net.Conn
	reader *bufio.Reader
	name   string
	mu     sync.Mutex
	inbox  []map[string]any
	notify chan struct{}
	closed bool
}

func dialTestWS(addr, name string) (*testWSClient, map[string]any, error) {
	conn, err := net.DialTimeout("tcp", addr, 3*time.Second)
	if err != nil {
		return nil, nil, err
	}

	var rawKey [16]byte
	_, _ = rand.Read(rawKey[:])
	key := base64.StdEncoding.EncodeToString(rawKey[:])

	req := strings.Join([]string{
		"GET /ws HTTP/1.1",
		"Host: " + addr,
		"Upgrade: websocket",
		"Connection: Upgrade",
		"Sec-WebSocket-Key: " + key,
		"Sec-WebSocket-Version: 13",
		"\r\n",
	}, "\r\n")
	if _, err := conn.Write([]byte(req)); err != nil {
		_ = conn.Close()
		return nil, nil, err
	}

	br := bufio.NewReader(conn)
	resp, err := http.ReadResponse(br, &http.Request{Method: "GET"})
	if err != nil {
		_ = conn.Close()
		return nil, nil, err
	}
	if resp.StatusCode != http.StatusSwitchingProtocols {
		_ = conn.Close()
		return nil, nil, fmt.Errorf("unexpected handshake status: %d", resp.StatusCode)
	}

	sum := sha1.Sum([]byte(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"))
	expectedAccept := base64.StdEncoding.EncodeToString(sum[:])
	if resp.Header.Get("Sec-WebSocket-Accept") != expectedAccept {
		_ = conn.Close()
		return nil, nil, fmt.Errorf("invalid accept header")
	}

	c := &testWSClient{
		conn:   conn,
		reader: br,
		name:   name,
		notify: make(chan struct{}, 128),
	}
	go c.readLoop()

	if err := c.send("hello", map[string]any{"name": name}); err != nil {
		c.close()
		return nil, nil, err
	}
	welcome, err := c.waitFor(func(m map[string]any) bool {
		return m["type"] == "welcome"
	}, 4*time.Second)
	if err != nil {
		c.close()
		return nil, nil, err
	}
	return c, welcome, nil
}

func (c *testWSClient) readLoop() {
	var hdr [2]byte
	var extLen [8]byte
	for {
		if _, err := io.ReadFull(c.reader, hdr[:]); err != nil {
			return
		}
		opcode := hdr[0] & 0x0f
		masked := (hdr[1] & 0x80) != 0
		n := uint64(hdr[1] & 0x7f)
		switch n {
		case 126:
			if _, err := io.ReadFull(c.reader, extLen[:2]); err != nil {
				return
			}
			n = uint64(binary.BigEndian.Uint16(extLen[:2]))
		case 127:
			if _, err := io.ReadFull(c.reader, extLen[:8]); err != nil {
				return
			}
			n = binary.BigEndian.Uint64(extLen[:8])
		}
		var maskKey [4]byte
		if masked {
			if _, err := io.ReadFull(c.reader, maskKey[:]); err != nil {
				return
			}
		}
		payload := make([]byte, int(n))
		if n > 0 {
			if _, err := io.ReadFull(c.reader, payload); err != nil {
				return
			}
		}
		if masked {
			for i := range payload {
				payload[i] ^= maskKey[i%4]
			}
		}
		if opcode == 0x8 {
			return
		}
		if opcode == 0x9 {
			_ = c.writeFrame(0xA, payload)
			continue
		}
		if opcode == 0x1 {
			var parsed map[string]any
			if err := json.Unmarshal(payload, &parsed); err == nil {
				c.mu.Lock()
				c.inbox = append(c.inbox, parsed)
				c.mu.Unlock()
				select {
				case c.notify <- struct{}{}:
				default:
				}
			}
		}
	}
}

func (c *testWSClient) writeFrame(opcode byte, payload []byte) error {
	var mask [4]byte
	_, _ = rand.Read(mask[:])
	maskedPayload := make([]byte, len(payload))
	for i := range payload {
		maskedPayload[i] = payload[i] ^ mask[i%4]
	}

	n := len(payload)
	var header []byte
	switch {
	case n < 126:
		header = []byte{0x80 | opcode, 0x80 | byte(n)}
	case n < 65536:
		header = make([]byte, 4)
		header[0] = 0x80 | opcode
		header[1] = 0x80 | 126
		binary.BigEndian.PutUint16(header[2:4], uint16(n))
	default:
		header = make([]byte, 10)
		header[0] = 0x80 | opcode
		header[1] = 0x80 | 127
		binary.BigEndian.PutUint64(header[2:10], uint64(n))
	}

	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return net.ErrClosed
	}
	if _, err := c.conn.Write(header); err != nil {
		return err
	}
	if _, err := c.conn.Write(mask[:]); err != nil {
		return err
	}
	if n > 0 {
		if _, err := c.conn.Write(maskedPayload); err != nil {
			return err
		}
	}
	return nil
}

func (c *testWSClient) send(msgType string, fields map[string]any) error {
	body := map[string]any{"type": msgType}
	for k, v := range fields {
		body[k] = v
	}
	b, err := json.Marshal(body)
	if err != nil {
		return err
	}
	return c.writeFrame(0x1, b)
}

func (c *testWSClient) waitFor(pred func(map[string]any) bool, timeout time.Duration) (map[string]any, error) {
	deadline := time.Now().Add(timeout)
	for {
		c.mu.Lock()
		for i, m := range c.inbox {
			if pred(m) {
				c.inbox = append(c.inbox[:i], c.inbox[i+1:]...)
				c.mu.Unlock()
				return m, nil
			}
		}
		c.mu.Unlock()

		rem := time.Until(deadline)
		if rem <= 0 {
			return nil, fmt.Errorf("timed out waiting for message (%s)", c.name)
		}
		select {
		case <-c.notify:
		case <-time.After(rem):
			return nil, fmt.Errorf("timed out waiting for message (%s)", c.name)
		}
	}
}

func (c *testWSClient) close() {
	c.mu.Lock()
	if !c.closed {
		c.closed = true
		_ = c.conn.Close()
	}
	c.mu.Unlock()
}

func startTestServer(t *testing.T, opts Options) (*Server, string) {
	t.Helper()
	if opts.DBPath == "" {
		opts.DBPath = ":memory:"
	}
	srv, err := New(opts)
	if err != nil {
		t.Fatalf("failed to create server: %v", err)
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		_ = srv.Close()
		t.Fatalf("failed to listen: %v", err)
	}
	go func() {
		_ = srv.HTTP.Serve(ln)
	}()
	t.Cleanup(func() {
		_ = srv.Close()
	})
	return srv, ln.Addr().String()
}

func mapField(m map[string]any, keys ...string) map[string]any {
	cur := m
	for _, k := range keys {
		next, ok := cur[k].(map[string]any)
		if !ok {
			return nil
		}
		cur = next
	}
	return cur
}

func TestHTTPHealthStaticPWAAndEngine(t *testing.T) {
	_, addr := startTestServer(t, Options{})
	base := "http://" + addr

	resp, err := http.Get(base + "/api/health")
	if err != nil || resp.StatusCode != 200 {
		t.Fatalf("health check failed: status=%v err=%v", resp.StatusCode, err)
	}
	var health map[string]any
	_ = json.NewDecoder(resp.Body).Decode(&health)
	_ = resp.Body.Close()
	if health["ok"] != true {
		t.Fatalf("expected ok:true, got %v", health)
	}

	idxResp, err := http.Get(base + "/")
	if err != nil || idxResp.StatusCode != 200 {
		t.Fatalf("index fetch failed: %v", err)
	}
	idxBytes, _ := io.ReadAll(idxResp.Body)
	_ = idxResp.Body.Close()
	if !strings.Contains(string(idxBytes), "UNO") || !strings.Contains(string(idxBytes), "manifest.json") {
		t.Fatal("index.html missing expected UNO/manifest content")
	}

	manResp, err := http.Get(base + "/manifest.json")
	if err != nil || manResp.StatusCode != 200 {
		t.Fatalf("manifest fetch failed: %v", err)
	}
	if !strings.Contains(manResp.Header.Get("Content-Type"), "manifest+json") {
		t.Fatalf("unexpected manifest content-type: %s", manResp.Header.Get("Content-Type"))
	}
	_ = manResp.Body.Close()

	swResp, err := http.Get(base + "/sw.js")
	if err != nil || swResp.StatusCode != 200 {
		t.Fatalf("sw.js fetch failed: %v", err)
	}
	if !strings.Contains(swResp.Header.Get("Cache-Control"), "no-cache") {
		t.Fatalf("expected no-cache on sw.js, got %s", swResp.Header.Get("Cache-Control"))
	}
	_ = swResp.Body.Close()

	iconResp, err := http.Get(base + "/icons/icon-192.png")
	if err != nil || iconResp.StatusCode != 200 {
		t.Fatalf("icon fetch failed: %v", err)
	}
	if !strings.Contains(iconResp.Header.Get("Content-Type"), "image/png") {
		t.Fatalf("unexpected icon content-type: %s", iconResp.Header.Get("Content-Type"))
	}
	_ = iconResp.Body.Close()

	engResp, err := http.Get(base + "/unoEngine.js")
	if err != nil || engResp.StatusCode != 200 {
		t.Fatalf("unoEngine.js fetch failed: %v", err)
	}
	engBytes, _ := io.ReadAll(engResp.Body)
	_ = engResp.Body.Close()
	if !strings.Contains(string(engBytes), "UnoEngine") {
		t.Fatal("unoEngine.js missing UnoEngine")
	}
}

func TestFriendRoomCreationJoinChatAndStart(t *testing.T) {
	_, addr := startTestServer(t, Options{})
	alice, _, err := dialTestWS(addr, "Alice")
	if err != nil {
		t.Fatal(err)
	}
	defer alice.close()
	bob, _, err := dialTestWS(addr, "Bob")
	if err != nil {
		t.Fatal(err)
	}
	defer bob.close()

	_ = alice.send("create_room", map[string]any{"settings": map[string]any{"maxPlayers": 4, "isPublic": false}})
	created, err := alice.waitFor(func(m map[string]any) bool { return m["type"] == "room_state" }, 3*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	room := mapField(created, "room")
	roomID := room["id"].(string)
	if len(roomID) != 6 || room["mode"] != "friends" {
		t.Fatalf("unexpected friend room: id=%s mode=%v", roomID, room["mode"])
	}

	_ = bob.send("join_room", map[string]any{"roomId": roomID})
	bobJoined, err := bob.waitFor(func(m map[string]any) bool {
		if m["type"] != "room_state" {
			return false
		}
		seats, _ := mapField(m, "room")["seats"].([]any)
		return len(seats) == 2
	}, 3*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	if mapField(bobJoined, "room")["id"] != roomID {
		t.Fatal("bob joined wrong room")
	}

	_ = alice.send("send_chat", map[string]any{"text": "Hey Bob, ready for UNO?"})
	chatEv, err := bob.waitFor(func(m map[string]any) bool {
		if m["type"] != "chat_message" {
			return false
		}
		return mapField(m, "message")["kind"] == "user"
	}, 3*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	if mapField(chatEv, "message")["text"] != "Hey Bob, ready for UNO?" {
		t.Fatalf("unexpected chat message: %v", chatEv)
	}

	_ = alice.send("start_game", nil)
	aliceGame, err := alice.waitFor(func(m map[string]any) bool {
		return m["type"] == "room_state" && mapField(m, "room")["status"] == "playing"
	}, 3*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := bob.waitFor(func(m map[string]any) bool {
		return m["type"] == "room_state" && mapField(m, "room")["status"] == "playing"
	}, 3*time.Second); err != nil {
		t.Fatal(err)
	}

	players := mapField(aliceGame, "room", "game")["players"].([]any)
	if len(players) != 2 {
		t.Fatalf("expected 2 players, got %d", len(players))
	}
}

func TestRandomMatchmakingPairsTwoPlayers(t *testing.T) {
	_, addr := startTestServer(t, Options{})
	p1, _, err := dialTestWS(addr, "RandomOne")
	if err != nil {
		t.Fatal(err)
	}
	defer p1.close()
	p2, _, err := dialTestWS(addr, "RandomTwo")
	if err != nil {
		t.Fatal(err)
	}
	defer p2.close()

	_ = p1.send("join_matchmaking", map[string]any{"preferredSize": 2})
	if _, err := p1.waitFor(func(m map[string]any) bool {
		return m["type"] == "matchmaking_status" && m["inQueue"] == true
	}, 3*time.Second); err != nil {
		t.Fatal(err)
	}

	_ = p2.send("join_matchmaking", map[string]any{"preferredSize": 2})
	s1, err := p1.waitFor(func(m map[string]any) bool {
		return m["type"] == "room_state" && mapField(m, "room")["status"] == "playing"
	}, 3*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	s2, err := p2.waitFor(func(m map[string]any) bool {
		return m["type"] == "room_state" && mapField(m, "room")["status"] == "playing"
	}, 3*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	if mapField(s1, "room")["id"] != mapField(s2, "room")["id"] || mapField(s1, "room")["mode"] != "random" {
		t.Fatalf("unexpected matchmaking rooms: %v vs %v", mapField(s1, "room"), mapField(s2, "room"))
	}
}

func TestSoloGameVsRobotsAutoMove(t *testing.T) {
	_, addr := startTestServer(t, Options{})
	solo, _, err := dialTestWS(addr, "SoloHero")
	if err != nil {
		t.Fatal(err)
	}
	defer solo.close()

	_ = solo.send("create_bot_game", map[string]any{"botCount": 2, "difficulty": "smart"})
	initial, err := solo.waitFor(func(m map[string]any) bool {
		return m["type"] == "room_state" && mapField(m, "room")["status"] == "playing"
	}, 3*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	room := mapField(initial, "room")
	if room["mode"] != "bots" {
		t.Fatalf("expected bots mode, got %v", room["mode"])
	}
	mySeatID := room["mySeatId"].(string)

	_ = solo.send("draw_card", nil)
	afterDraw, err := solo.waitFor(func(m map[string]any) bool {
		if m["type"] != "room_state" {
			return false
		}
		la := mapField(m, "room", "game", "lastAction")
		return la != nil && la["playerId"] == mySeatID
	}, 3*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	if mapField(afterDraw, "room", "game")["canPass"] == true {
		_ = solo.send("pass_turn", nil)
	}

	botMoved, err := solo.waitFor(func(m map[string]any) bool {
		if m["type"] != "room_state" {
			return false
		}
		la := mapField(m, "room", "game", "lastAction")
		return la != nil && la["playerId"] != nil && la["playerId"] != mySeatID
	}, 4*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	turnNum := int(mapField(botMoved, "room", "game")["turnNumber"].(float64))
	if turnNum < 2 {
		t.Fatalf("expected turnNumber >= 2 after bot move, got %d", turnNum)
	}
}

func TestWebSocketUnoGraceTimeout(t *testing.T) {
	srv, addr := startTestServer(t, Options{})
	alice, _, err := dialTestWS(addr, "Alice")
	if err != nil {
		t.Fatal(err)
	}
	defer alice.close()
	bob, _, err := dialTestWS(addr, "Bob")
	if err != nil {
		t.Fatal(err)
	}
	defer bob.close()

	_ = alice.send("create_room", map[string]any{"settings": map[string]any{"maxPlayers": 2, "turnTimeSec": 0}})
	created, err := alice.waitFor(func(m map[string]any) bool { return m["type"] == "room_state" }, 3*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	roomID := mapField(created, "room")["id"].(string)

	_ = bob.send("join_room", map[string]any{"roomId": roomID})
	_, _ = bob.waitFor(func(m map[string]any) bool {
		return m["type"] == "room_state" && len(mapField(m, "room")["seats"].([]any)) == 2
	}, 3*time.Second)

	_ = alice.send("start_game", nil)
	_, err = alice.waitFor(func(m map[string]any) bool {
		return m["type"] == "room_state" && mapField(m, "room")["status"] == "playing"
	}, 3*time.Second)
	if err != nil {
		t.Fatal(err)
	}

	srv.RoomManager.WithRoom(roomID, func(r *rooms.Room) {
		r.Game.Rules.UnoGraceMs = 350
		r.Game.DiscardPile = []uno.Card{{ID: "t1", Color: "red", Value: "5"}}
		r.Game.ActiveColor = "red"
		r.Game.CurrentIndex = 0
		r.Game.Players[0].Hand = []uno.Card{
			{ID: "c_play", Color: "red", Value: "8"},
			{ID: "c_last", Color: "red", Value: "9"},
		}
	})

	_ = alice.send("play_card", map[string]any{"cardId": "c_play"})
	afterPlay, err := alice.waitFor(func(m map[string]any) bool {
		g := mapField(m, "room", "game")
		if g == nil {
			return false
		}
		p0 := g["players"].([]any)[0].(map[string]any)
		return int(p0["cardCount"].(float64)) == 1 && p0["unoVulnerable"] == true
	}, 3*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	if mapField(afterPlay, "room", "game")["canSayUno"] != true {
		t.Fatal("expected canSayUno true")
	}

	penalized, err := alice.waitFor(func(m map[string]any) bool {
		la := mapField(m, "room", "game", "lastAction")
		if la == nil || la["type"] != "uno_penalty" {
			return false
		}
		p0 := mapField(m, "room", "game")["players"].([]any)[0].(map[string]any)
		return int(p0["cardCount"].(float64)) == 3
	}, 3*time.Second)
	if err != nil {
		t.Fatalf("expected auto UNO penalty: %v", err)
	}
	p0 := mapField(penalized, "room", "game")["players"].([]any)[0].(map[string]any)
	if int(p0["cardCount"].(float64)) != 3 {
		t.Fatalf("expected 3 cards after penalty, got %v", p0["cardCount"])
	}
}

func TestSpectatorModeHidesHandsAndRecordsLeaderboard(t *testing.T) {
	srv, addr := startTestServer(t, Options{})
	alice, _, err := dialTestWS(addr, "Alice")
	if err != nil {
		t.Fatal(err)
	}
	defer alice.close()
	bob, _, err := dialTestWS(addr, "Bob")
	if err != nil {
		t.Fatal(err)
	}
	defer bob.close()
	watcher, _, err := dialTestWS(addr, "Watcher")
	if err != nil {
		t.Fatal(err)
	}
	defer watcher.close()

	_ = alice.send("create_room", map[string]any{"settings": map[string]any{"maxPlayers": 2, "turnTimeSec": 0, "targetScore": 500}})
	created, _ := alice.waitFor(func(m map[string]any) bool { return m["type"] == "room_state" }, 3*time.Second)
	roomID := mapField(created, "room")["id"].(string)

	_ = bob.send("join_room", map[string]any{"roomId": roomID})
	_, _ = bob.waitFor(func(m map[string]any) bool {
		return m["type"] == "room_state" && len(mapField(m, "room")["seats"].([]any)) == 2
	}, 3*time.Second)

	_ = alice.send("start_game", nil)
	_, _ = alice.waitFor(func(m map[string]any) bool {
		return m["type"] == "room_state" && mapField(m, "room")["status"] == "playing"
	}, 3*time.Second)

	_ = watcher.send("join_room", map[string]any{"roomId": roomID})
	specState, err := watcher.waitFor(func(m map[string]any) bool {
		return m["type"] == "room_state" && mapField(m, "room")["isSpectator"] == true
	}, 3*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	for _, rawP := range mapField(specState, "room", "game")["players"].([]any) {
		pm := rawP.(map[string]any)
		if _, hasHand := pm["hand"]; hasHand {
			t.Fatal("spectator should not see player hands")
		}
	}

	_ = watcher.send("send_chat", map[string]any{"text": "Cheering from the sidelines!"})
	chatEv, err := alice.waitFor(func(m map[string]any) bool {
		if m["type"] != "chat_message" {
			return false
		}
		cm := mapField(m, "message")
		return cm["kind"] == "user" && cm["senderName"] == "Watcher"
	}, 3*time.Second)
	if err != nil || mapField(chatEv, "message")["text"] != "Cheering from the sidelines!" {
		t.Fatalf("spectator chat failed: %v", err)
	}

	srv.RoomManager.WithRoom(roomID, func(r *rooms.Room) {
		r.Game.DiscardPile = []uno.Card{{ID: "t1", Color: "red", Value: "5"}}
		r.Game.ActiveColor = "red"
		r.Game.CurrentIndex = 0
		r.Game.Players[0].Hand = []uno.Card{{ID: "win_c", Color: "red", Value: "9"}}
		r.Game.Players[0].SaidUno = true
		r.Game.Players[0].UnoVulnerable = false
	})

	_ = alice.send("play_card", map[string]any{"cardId": "win_c"})
	wonState, err := alice.waitFor(func(m map[string]any) bool {
		return m["type"] == "room_state" && mapField(m, "room")["status"] == "finished"
	}, 3*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	seat0 := mapField(wonState, "room")["seats"].([]any)[0].(map[string]any)
	if int(seat0["score"].(float64)) <= 0 {
		t.Fatalf("expected positive winner score, got %v", seat0["score"])
	}

	_ = alice.send("get_leaderboard", nil)
	lbMsg, err := alice.waitFor(func(m map[string]any) bool { return m["type"] == "leaderboard" }, 3*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	entries := lbMsg["entries"].([]any)
	if len(entries) < 1 {
		t.Fatal("expected leaderboard entries")
	}
	e0 := entries[0].(map[string]any)
	if e0["name"] != "Alice" || int(e0["wins"].(float64)) != 1 {
		t.Fatalf("unexpected leaderboard entry: %v", e0)
	}
}

func TestAbruptSocketCloseDoesNotCrashServer(t *testing.T) {
	srv, addr := startTestServer(t, Options{})
	alice, _, err := dialTestWS(addr, "Alice")
	if err != nil {
		t.Fatal(err)
	}
	defer alice.close()

	if srv.WS.ClientCount() != 1 {
		t.Fatalf("expected 1 ws client, got %d", srv.WS.ClientCount())
	}
	for _, sc := range srv.WS.ClientsSnapshot() {
		sc.ForceDestroy()
	}

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) && srv.WS.ClientCount() > 0 {
		time.Sleep(15 * time.Millisecond)
	}
	if srv.WS.ClientCount() != 0 {
		t.Fatalf("expected 0 clients after destroy, got %d", srv.WS.ClientCount())
	}

	resp, err := http.Get("http://" + addr + "/api/health")
	if err != nil || resp.StatusCode != 200 {
		t.Fatalf("health failed after socket drop: %v", err)
	}
	_ = resp.Body.Close()
}

func TestPerIPConnectionLimitRejectsExcessAndRecovers(t *testing.T) {
	srv, addr := startTestServer(t, Options{MaxPerIP: 2})
	c1, _, err := dialTestWS(addr, "Conn1")
	if err != nil {
		t.Fatal(err)
	}
	defer c1.close()
	c2, _, err := dialTestWS(addr, "Conn2")
	if err != nil {
		t.Fatal(err)
	}
	defer c2.close()

	if srv.WS.ClientCount() != 2 {
		t.Fatalf("expected 2 clients, got %d", srv.WS.ClientCount())
	}
	if _, _, err := dialTestWS(addr, "Conn3"); err == nil {
		t.Fatal("expected 3rd connection from same IP to fail with 429")
	}

	c1.close()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) && srv.WS.ClientCount() != 1 {
		time.Sleep(15 * time.Millisecond)
	}

	c3, _, err := dialTestWS(addr, "Conn3")
	if err != nil {
		t.Fatalf("expected 3rd connection after closing c1 to succeed, got: %v", err)
	}
	defer c3.close()
	if srv.WS.ClientCount() != 2 {
		t.Fatalf("expected 2 clients, got %d", srv.WS.ClientCount())
	}
}

func TestPerIPRateLimitAndStaleSessionEviction(t *testing.T) {
	srv, addr := startTestServer(t, Options{
		SessionTTLMs:           500,
		MaxMessagesPerIpWindow: 3,
	})
	c1, w1, err := dialTestWS(addr, "SpammerA")
	if err != nil {
		t.Fatal(err)
	}
	defer c1.close()
	c2, w2, err := dialTestWS(addr, "SpammerB")
	if err != nil {
		t.Fatal(err)
	}
	defer c2.close()

	_ = c1.send("list_public_rooms", nil)
	_, _ = c1.waitFor(func(m map[string]any) bool { return m["type"] == "public_rooms" }, 2*time.Second)
	_ = c1.send("list_public_rooms", nil)
	_, _ = c1.waitFor(func(m map[string]any) bool { return m["type"] == "public_rooms" }, 2*time.Second)
	_ = c2.send("list_public_rooms", nil)
	_, _ = c2.waitFor(func(m map[string]any) bool { return m["type"] == "public_rooms" }, 2*time.Second)
	_ = c2.send("list_public_rooms", nil)

	errMsg, err := c2.waitFor(func(m map[string]any) bool { return m["type"] == "error" }, 3*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(strings.ToLower(errMsg["message"].(string)), "too many requests") {
		t.Fatalf("unexpected rate limit error: %v", errMsg)
	}

	c1Token := w1["token"].(string)
	c2Token := w2["token"].(string)
	c1.close()

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) && srv.WS.ClientCount() != 1 {
		time.Sleep(15 * time.Millisecond)
	}
	if !srv.RoomManager.HasSession(c1Token) {
		t.Fatal("expected disconnected c1 session to exist prior to TTL")
	}

	srv.RoomManager.ReapIdleRooms(time.Now().UnixMilli() + 1000)
	if srv.RoomManager.HasSession(c1Token) {
		t.Fatal("expected stale disconnected session c1 to be evicted")
	}
	if !srv.RoomManager.HasSession(c2Token) {
		t.Fatal("expected connected session c2 to remain")
	}
}

func TestDeltaChatBroadcastsOmitMidGameChat(t *testing.T) {
	_, addr := startTestServer(t, Options{})
	solo, _, err := dialTestWS(addr, "DeltaHero")
	if err != nil {
		t.Fatal(err)
	}
	defer solo.close()

	_ = solo.send("create_bot_game", map[string]any{"botCount": 1, "difficulty": "smart"})
	initial, err := solo.waitFor(func(m map[string]any) bool {
		return m["type"] == "room_state" && mapField(m, "room")["status"] == "playing"
	}, 3*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	chatArr, ok := mapField(initial, "room")["chat"].([]any)
	if !ok || len(chatArr) < 1 {
		t.Fatalf("expected initial chat array >= 1, got %v", mapField(initial, "room")["chat"])
	}

	mySeatID := mapField(initial, "room")["mySeatId"].(string)
	_ = solo.send("draw_card", nil)
	midGame, err := solo.waitFor(func(m map[string]any) bool {
		la := mapField(m, "room", "game", "lastAction")
		return la != nil && la["playerId"] == mySeatID
	}, 3*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	if _, hasChat := mapField(midGame, "room")["chat"]; hasChat {
		t.Fatal("expected room.chat to be omitted on mid-game state updates")
	}
}


func TestDiagnosticsBotTakeoverVoteRematchAndStreaksSync(t *testing.T) {
	srv, addr := startTestServer(t, Options{})

	// 1. Diagnostics in /api/health
	resp, err := http.Get("http://" + addr + "/api/health")
	if err != nil {
		t.Fatal(err)
	}
	var health map[string]any
	_ = json.NewDecoder(resp.Body).Decode(&health)
	_ = resp.Body.Close()
	if health["engine"] != "go" || health["roomsByMode"] == nil {
		t.Fatalf("unexpected health diagnostics: %v", health)
	}

	// 2. Random matchmaking -> vote rematch -> streaks & sync code restore
	p1, w1, err := dialTestWS(addr, "AceGo")
	if err != nil {
		t.Fatal(err)
	}
	defer p1.close()
	p2, _, err := dialTestWS(addr, "BetaGo")
	if err != nil {
		t.Fatal(err)
	}
	defer p2.close()

	_ = p1.send("join_matchmaking", map[string]any{"preferredSize": 2})
	_ = p2.send("join_matchmaking", map[string]any{"preferredSize": 2})
	m1, err := p1.waitFor(func(m map[string]any) bool {
		return m["type"] == "room_state" && mapField(m, "room")["status"] == "playing"
	}, 3*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = p2.waitFor(func(m map[string]any) bool {
		return m["type"] == "room_state" && mapField(m, "room")["status"] == "playing"
	}, 3*time.Second)
	randRoomID := mapField(m1, "room")["id"].(string)

	srv.RoomManager.WithRoom(randRoomID, func(r *rooms.Room) {
		r.Game.DiscardPile = []uno.Card{{ID: "top1", Color: "red", Value: "5"}}
		r.Game.ActiveColor = "red"
		r.Game.CurrentIndex = 0
		r.Game.Players[0].Hand = []uno.Card{
			{ID: "d2", Color: "red", Value: "draw2"},
			{ID: "win1", Color: "blue", Value: "draw2"},
		}
	})
	_ = p1.send("play_card", map[string]any{"cardId": "d2"})
	_, _ = p1.waitFor(func(m map[string]any) bool {
		g := mapField(m, "room", "game")
		return g != nil && int(g["pendingDrawCount"].(float64)) == 2
	}, 3*time.Second)

	srv.RoomManager.WithRoom(randRoomID, func(r *rooms.Room) {
		r.Game.CurrentIndex = 0
		r.Game.PendingDrawCount = 0
		r.Game.Players[0].Hand = []uno.Card{{ID: "win1", Color: "red", Value: "9"}}
		r.Game.Players[0].SaidUno = true
		r.Game.Players[0].UnoVulnerable = false
	})
	_ = p1.send("play_card", map[string]any{"cardId": "win1"})
	_, _ = p1.waitFor(func(m map[string]any) bool {
		return m["type"] == "room_state" && mapField(m, "room")["status"] == "finished"
	}, 3*time.Second)

	_ = p1.send("rematch", nil)
	voted, err := p2.waitFor(func(m map[string]any) bool {
		if m["type"] != "room_state" {
			return false
		}
		votes, _ := mapField(m, "room")["rematchVotes"].([]any)
		return len(votes) == 1
	}, 3*time.Second)
	if err != nil || mapField(voted, "room")["status"] != "finished" {
		t.Fatalf("expected 1st vote to wait in finished state: %v", err)
	}

	_ = p2.send("rematch", nil)
	if _, err := p1.waitFor(func(m map[string]any) bool {
		return m["type"] == "room_state" && mapField(m, "room")["status"] == "playing"
	}, 3*time.Second); err != nil {
		t.Fatalf("expected 2nd vote to restart match: %v", err)
	}

	// 3. Mid-game spectator takeover of a bot seat
	_ = p1.send("leave_room", nil)
	_, _ = p1.waitFor(func(m map[string]any) bool { return m["type"] == "left_room" }, 3*time.Second)
	_ = p1.send("create_room", map[string]any{"settings": map[string]any{"maxPlayers": 3, "isPublic": false}})
	fc, _ := p1.waitFor(func(m map[string]any) bool {
		return m["type"] == "room_state" && mapField(m, "room")["mode"] == "friends" && mapField(m, "room")["status"] == "waiting"
	}, 3*time.Second)
	friendID := mapField(fc, "room")["id"].(string)
	_ = p1.send("add_bot", map[string]any{"difficulty": "smart"})
	_ = p1.send("add_bot", map[string]any{"difficulty": "smart"})
	_, _ = p1.waitFor(func(m map[string]any) bool {
		return m["type"] == "room_state" && len(mapField(m, "room")["seats"].([]any)) == 3
	}, 3*time.Second)
	_ = p1.send("start_game", nil)
	_, _ = p1.waitFor(func(m map[string]any) bool {
		return m["type"] == "room_state" && mapField(m, "room")["status"] == "playing"
	}, 3*time.Second)

	watcher, _, err := dialTestWS(addr, "LateFriend")
	if err != nil {
		t.Fatal(err)
	}
	defer watcher.close()
	_ = watcher.send("join_room", map[string]any{"roomId": friendID})
	_, _ = watcher.waitFor(func(m map[string]any) bool {
		return m["type"] == "room_state" && mapField(m, "room")["isSpectator"] == true
	}, 3*time.Second)
	_ = watcher.send("join_seat", nil)
	taken, err := watcher.waitFor(func(m map[string]any) bool {
		return m["type"] == "room_state" && mapField(m, "room")["isSpectator"] == false
	}, 3*time.Second)
	if err != nil {
		t.Fatalf("failed bot seat takeover: %v", err)
	}
	if len(mapField(taken, "room")["spectators"].([]any)) != 0 {
		t.Fatal("expected spectators to be empty after seat takeover")
	}

	// 4. Streaks & sync code restore
	p1Token := w1["token"].(string)
	stats := srv.StatsStore.GetPlayerStats(p1Token)
	if stats == nil || stats.Wins != 1 || stats.CurrentStreak != 1 || stats.BestStreak != 1 || stats.BiggestStack < 2 {
		t.Fatalf("unexpected persisted stats: %+v", stats)
	}

	fresh, _, err := dialTestWS(addr, "NewDevice")
	if err != nil {
		t.Fatal(err)
	}
	defer fresh.close()
	_ = fresh.send("switch_token", map[string]any{"token": p1Token})
	restored, err := fresh.waitFor(func(m map[string]any) bool {
		return m["type"] == "welcome" && m["restored"] == true
	}, 3*time.Second)
	if err != nil || restored["token"] != p1Token {
		t.Fatalf("failed to restore token: %v", err)
	}
}


func TestPingPongQRBadgesAndPriorityReclaim(t *testing.T) {
	srv, addr := startTestServer(t, Options{})

	qrResp, err := http.Get("http://" + addr + "/qr.js")
	if err != nil || qrResp.StatusCode != 200 {
		t.Fatalf("qr.js fetch failed: %v", err)
	}
	_ = qrResp.Body.Close()

	alice, aw, err := dialTestWS(addr, "Alice")
	if err != nil {
		t.Fatal(err)
	}
	defer alice.close()
	bob, bw, err := dialTestWS(addr, "Bob")
	if err != nil {
		t.Fatal(err)
	}
	defer bob.close()

	aliceToken := aw["token"].(string)
	bobToken := bw["token"].(string)

	_ = alice.send("ping", map[string]any{"ts": 98765})
	pong, err := alice.waitFor(func(m map[string]any) bool { return m["type"] == "pong" }, 2*time.Second)
	if err != nil || int(pong["ts"].(float64)) != 98765 {
		t.Fatalf("expected pong echo 98765, got %v err=%v", pong, err)
	}

	chal := true
	_ = alice.send("create_room", map[string]any{"settings": map[string]any{"maxPlayers": 2, "turnTimeSec": 0, "challengeWild4": chal}})
	created, _ := alice.waitFor(func(m map[string]any) bool { return m["type"] == "room_state" }, 3*time.Second)
	roomID := mapField(created, "room")["id"].(string)
	_ = bob.send("join_room", map[string]any{"roomId": roomID})
	_, _ = bob.waitFor(func(m map[string]any) bool {
		return m["type"] == "room_state" && len(mapField(m, "room")["seats"].([]any)) == 2
	}, 3*time.Second)
	_ = alice.send("start_game", nil)
	_, _ = alice.waitFor(func(m map[string]any) bool {
		return m["type"] == "room_state" && mapField(m, "room")["status"] == "playing"
	}, 3*time.Second)

	srv.RoomManager.WithRoom(roomID, func(r *rooms.Room) {
		r.Game.DiscardPile = []uno.Card{{ID: "t0", Color: "red", Value: "3"}}
		r.Game.ActiveColor = "red"
		r.Game.CurrentIndex = 0
		r.Game.Players[0].Hand = []uno.Card{
			{ID: "w4", Color: "wild", Value: "wild4"},
			{ID: "r9", Color: "red", Value: "9"},
			{ID: "r8", Color: "red", Value: "8"},
		}
		r.Game.Players[1].Hand = []uno.Card{
			{ID: "b1", Color: "blue", Value: "1"},
			{ID: "b2", Color: "blue", Value: "2"},
		}
	})
	_ = alice.send("play_card", map[string]any{"cardId": "w4", "chosenColor": "blue"})
	_, _ = bob.waitFor(func(m map[string]any) bool {
		g := mapField(m, "room", "game")
		return g != nil && g["pendingWild4Challenge"] != nil
	}, 3*time.Second)
	_ = bob.send("challenge_wild4", nil)
	_, _ = bob.waitFor(func(m map[string]any) bool {
		la := mapField(m, "room", "game", "lastAction")
		return la != nil && la["type"] == "challenge_won"
	}, 3*time.Second)

	bobStats := srv.StatsStore.GetPlayerStats(bobToken)
	if bobStats == nil || !containsStr(bobStats.Badges, "bluff_buster") {
		t.Fatalf("expected bluff_buster badge for Bob, got %+v", bobStats)
	}

	// Disconnect Bob, evict to bot, then reconnect with bobToken and verify automatic reclaim!
	bob.close()
	time.Sleep(40 * time.Millisecond)
	srv.RoomManager.EvictDisconnectedSeatForTest(roomID, bobToken)

	reConn, _, err := dialTestWSWithHello(addr, map[string]any{"token": bobToken, "name": "Bob"})
	if err != nil {
		t.Fatal(err)
	}
	defer reConn.close()
	reState, err := reConn.waitFor(func(m map[string]any) bool { return m["type"] == "room_state" }, 3*time.Second)
	if err != nil {
		t.Fatalf("expected reclaimed room_state: %v", err)
	}
	if mapField(reState, "room")["isSpectator"] != false {
		t.Fatalf("expected reclaimed player not spectator, got %v", mapField(reState, "room")["isSpectator"])
	}

	// Alice wins with MaxHandSize >= 10 -> comeback_kid & first_win
	srv.RoomManager.WithRoom(roomID, func(r *rooms.Room) {
		r.Game.CurrentIndex = 0
		r.Game.Players[0].MaxHandSize = 11
		r.Game.Players[0].Hand = []uno.Card{{ID: "win_last", Color: "blue", Value: "7"}}
		r.Game.Players[0].SaidUno = true
		r.Game.Players[0].UnoVulnerable = false
		r.Game.ActiveColor = "blue"
	})
	_ = alice.send("play_card", map[string]any{"cardId": "win_last"})
	_, _ = alice.waitFor(func(m map[string]any) bool {
		return m["type"] == "room_state" && mapField(m, "room")["status"] == "finished"
	}, 3*time.Second)

	aliceStats := srv.StatsStore.GetPlayerStats(aliceToken)
	if aliceStats == nil || !containsStr(aliceStats.Badges, "first_win") || !containsStr(aliceStats.Badges, "comeback_kid") {
		t.Fatalf("expected first_win + comeback_kid badges for Alice, got %+v", aliceStats)
	}
}

func TestShortTokenNoPanicUnmaskedFrameHostEvictionAndUnoTimers(t *testing.T) {
	srv, addr := startTestServer(t, Options{})

	// 1. Short hello token (<4 chars) must not panic in getOrCreateSessionLocked
	shortC, shortWelcome, err := dialTestWSWithHello(addr, map[string]any{"token": "ab"})
	if err != nil {
		t.Fatalf("short token hello failed: %v", err)
	}
	if shortWelcome["token"] != "ab" {
		t.Fatalf("expected token ab back, got %v", shortWelcome["token"])
	}
	prof := mapField(shortWelcome, "profile")
	if prof["name"] != "Player-AB" {
		t.Fatalf("expected fallback Player-AB, got %v", prof["name"])
	}
	shortC.close()

	// 2. Unmasked client frame is rejected cleanly without crashing server
	rawConn, err := net.DialTimeout("tcp", addr, 2*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	var rawKey [16]byte
	_, _ = rand.Read(rawKey[:])
	key := base64.StdEncoding.EncodeToString(rawKey[:])
	req := strings.Join([]string{
		"GET /ws HTTP/1.1",
		"Host: " + addr,
		"Upgrade: websocket",
		"Connection: Upgrade",
		"Sec-WebSocket-Key: " + key,
		"Sec-WebSocket-Version: 13",
		"\r\n",
	}, "\r\n")
	_, _ = rawConn.Write([]byte(req))
	br := bufio.NewReader(rawConn)
	_, _ = http.ReadResponse(br, &http.Request{Method: "GET"})
	_, _ = rawConn.Write([]byte{0x81, 0x02, 'h', 'i'}) // unmasked text frame
	_ = rawConn.SetReadDeadline(time.Now().Add(2 * time.Second))
	buf := make([]byte, 32)
	n, readErr := br.Read(buf)
	_ = rawConn.Close()
	if readErr != io.EOF && (n < 2 || (buf[0]&0x0f) != 8) {
		t.Fatalf("expected WebSocket close or EOF on unmasked client frame, got n=%d err=%v", n, readErr)
	}

	// 3. Host eviction mid-game transfers HostID and say_uno preserves peer UNO timer
	host, hostWelcome, err := dialTestWS(addr, "HostGo")
	if err != nil {
		t.Fatal(err)
	}
	defer host.close()
	hostToken, _ := hostWelcome["token"].(string)

	guest, _, err := dialTestWS(addr, "GuestGo")
	if err != nil {
		t.Fatal(err)
	}
	defer guest.close()

	p3, _, err := dialTestWS(addr, "ThirdGo")
	if err != nil {
		t.Fatal(err)
	}
	defer p3.close()

	_ = host.send("create_room", map[string]any{"settings": map[string]any{"maxPlayers": 3, "turnTimeSec": 0}})
	created, err := host.waitFor(func(m map[string]any) bool { return m["type"] == "room_state" }, 3*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	roomID, _ := mapField(created, "room")["id"].(string)

	_ = guest.send("join_room", map[string]any{"roomId": roomID})
	_, _ = guest.waitFor(func(m map[string]any) bool {
		if m["type"] != "room_state" {
			return false
		}
		seats, _ := mapField(m, "room")["seats"].([]any)
		return len(seats) == 2
	}, 3*time.Second)

	_ = p3.send("join_room", map[string]any{"roomId": roomID})
	_, _ = p3.waitFor(func(m map[string]any) bool {
		if m["type"] != "room_state" {
			return false
		}
		seats, _ := mapField(m, "room")["seats"].([]any)
		return len(seats) == 3
	}, 3*time.Second)

	_ = host.send("start_game", nil)
	_, err = guest.waitFor(func(m map[string]any) bool {
		return m["type"] == "room_state" && mapField(m, "room")["status"] == "playing"
	}, 3*time.Second)
	if err != nil {
		t.Fatal(err)
	}

	var guestSeatID string
	srv.RoomManager.WithRoom(roomID, func(r *rooms.Room) {
		guestSeatID = r.Seats[1].ID
		deadline := time.Now().UnixMilli() + 250
		r.Game.Players[0].Hand = []uno.Card{{ID: "h1", Color: "red", Value: "1"}}
		r.Game.Players[0].UnoVulnerable = true
		r.Game.Players[0].UnoDeadlineAt = &deadline
		r.Game.Players[2].Hand = []uno.Card{{ID: "p3c", Color: "blue", Value: "2"}}
		r.Game.Players[2].UnoVulnerable = true
		r.Game.Players[2].UnoDeadlineAt = &deadline
	})
	_ = host.send("say_uno", nil)
	_, err = guest.waitFor(func(m map[string]any) bool {
		if m["type"] != "room_state" {
			return false
		}
		players, _ := mapField(m, "room", "game")["players"].([]any)
		if len(players) < 3 {
			return false
		}
		p0, _ := players[0].(map[string]any)
		return p0["saidUno"] == true
	}, 3*time.Second)
	if err != nil {
		t.Fatalf("expected say_uno update: %v", err)
	}

	// Verify p3's UNO timer was preserved when host shouted UNO and penalizes p3 automatically
	_, err = guest.waitFor(func(m map[string]any) bool {
		return m["type"] == "room_state" && m["soundCue"] == "uno_penalty"
	}, 3*time.Second)
	if err != nil {
		t.Fatalf("expected p3 auto UNO penalty timer to survive host say_uno: %v", err)
	}

	host.close()
	time.Sleep(40 * time.Millisecond)
	srv.RoomManager.EvictDisconnectedSeatForTest(roomID, hostToken)

	stateAfterEvict, err := guest.waitFor(func(m map[string]any) bool {
		return m["type"] == "room_state" && mapField(m, "room")["hostId"] == guestSeatID
	}, 3*time.Second)
	if err != nil {
		t.Fatalf("expected HostID transfer on eviction: %v", err)
	}
	if mapField(stateAfterEvict, "room")["hostId"] != guestSeatID {
		t.Fatalf("expected hostId %s, got %v", guestSeatID, mapField(stateAfterEvict, "room")["hostId"])
	}
}

func TestSixPlayerBotCustomRoomsAndMatchmaking(t *testing.T) {
	_, addr := startTestServer(t, Options{})

	solo, _, err := dialTestWS(addr, "SixSoloGo")
	if err != nil {
		t.Fatal(err)
	}
	defer solo.close()

	host, _, err := dialTestWS(addr, "SixHostGo")
	if err != nil {
		t.Fatal(err)
	}
	defer host.close()

	queueC, _, err := dialTestWS(addr, "SixQueueGo")
	if err != nil {
		t.Fatal(err)
	}
	defer queueC.close()

	// 1. 1v5 Robots (6 players)
	_ = solo.send("create_bot_game", map[string]any{"botCount": 5, "difficulty": "smart"})
	botState, err := solo.waitFor(func(m map[string]any) bool {
		if m["type"] != "room_state" {
			return false
		}
		seats, _ := mapField(m, "room")["seats"].([]any)
		return mapField(m, "room")["status"] == "playing" && len(seats) == 6
	}, 3*time.Second)
	if err != nil {
		t.Fatalf("expected 6-player bot game: %v", err)
	}
	players, _ := mapField(botState, "room", "game")["players"].([]any)
	if len(players) != 6 {
		t.Fatalf("expected 6 game players, got %d", len(players))
	}

	// 2. Friend room up to 6 players
	_ = host.send("create_room", map[string]any{"settings": map[string]any{"maxPlayers": 6, "isPublic": false}})
	created, err := host.waitFor(func(m map[string]any) bool { return m["type"] == "room_state" }, 3*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	if mapField(created, "room", "settings")["maxPlayers"] != float64(6) {
		t.Fatalf("expected maxPlayers=6, got %v", mapField(created, "room", "settings")["maxPlayers"])
	}
	for i := 0; i < 5; i++ {
		_ = host.send("add_bot", map[string]any{"difficulty": "smart"})
	}
	_, err = host.waitFor(func(m map[string]any) bool {
		if m["type"] != "room_state" {
			return false
		}
		seats, _ := mapField(m, "room")["seats"].([]any)
		return len(seats) == 6
	}, 3*time.Second)
	if err != nil {
		t.Fatalf("expected 6 seats after adding bots: %v", err)
	}

	// 3. Matchmaking with preferredSize 6 + fill with bots
	_ = queueC.send("join_matchmaking", map[string]any{"preferredSize": 6})
	mm, err := queueC.waitFor(func(m map[string]any) bool {
		return m["type"] == "matchmaking_status" && m["inQueue"] == true
	}, 3*time.Second)
	if err != nil || mm["preferredSize"] != float64(6) {
		t.Fatalf("expected matchmaking preferredSize=6, got %+v err=%v", mm, err)
	}
	_ = queueC.send("fill_matchmaking_with_bots", nil)
	_, err = queueC.waitFor(func(m map[string]any) bool {
		if m["type"] != "room_state" {
			return false
		}
		seats, _ := mapField(m, "room")["seats"].([]any)
		return mapField(m, "room")["status"] == "playing" && len(seats) == 6
	}, 3*time.Second)
	if err != nil {
		t.Fatalf("expected 6-player matched room after bot fill: %v", err)
	}
}

func dialTestWSWithHello(addr string, helloFields map[string]any) (*testWSClient, map[string]any, error) {
	conn, err := net.DialTimeout("tcp", addr, 3*time.Second)
	if err != nil {
		return nil, nil, err
	}
	var rawKey [16]byte
	_, _ = rand.Read(rawKey[:])
	key := base64.StdEncoding.EncodeToString(rawKey[:])
	req := strings.Join([]string{
		"GET /ws HTTP/1.1",
		"Host: " + addr,
		"Upgrade: websocket",
		"Connection: Upgrade",
		"Sec-WebSocket-Key: " + key,
		"Sec-WebSocket-Version: 13",
		"\r\n",
	}, "\r\n")
	if _, err := conn.Write([]byte(req)); err != nil {
		_ = conn.Close()
		return nil, nil, err
	}
	br := bufio.NewReader(conn)
	resp, err := http.ReadResponse(br, &http.Request{Method: "GET"})
	if err != nil || resp.StatusCode != http.StatusSwitchingProtocols {
		_ = conn.Close()
		return nil, nil, fmt.Errorf("handshake failed: %v", err)
	}
	c := &testWSClient{conn: conn, reader: br, name: "Reconn", notify: make(chan struct{}, 128)}
	go c.readLoop()
	if err := c.send("hello", helloFields); err != nil {
		c.close()
		return nil, nil, err
	}
	welcome, err := c.waitFor(func(m map[string]any) bool { return m["type"] == "welcome" }, 3*time.Second)
	if err != nil {
		c.close()
		return nil, nil, err
	}
	return c, welcome, nil
}

func containsStr(list []string, target string) bool {
	for _, s := range list {
		if s == target {
			return true
		}
	}
	return false
}
