package ws

import (
	"bufio"
	"bytes"
	"crypto/sha1"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	wsMagic        = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
	maxPayloadSize = 1024 * 1024 // 1 MiB
	writeTimeout   = 10 * time.Second
)

// Client represents a single RFC 6455 WebSocket connection.
type Client struct {
	conn       net.Conn
	reader     *bufio.Reader
	ip         string
	isAlive    atomic.Bool
	closed     atomic.Bool
	writeMu    sync.Mutex
	cleanupMu  sync.Once
	onMessage  func(data []byte, isText bool)
	onClose    func()
	serverDrop func()
}

// IP returns the normalized remote IP address of the client.
func (c *Client) IP() string {
	return c.ip
}

// IsOpen returns true while the WebSocket connection has not started closing.
func (c *Client) IsOpen() bool {
	return !c.closed.Load()
}

// SetHandlers attaches message and close callbacks before the read loop starts.
func (c *Client) SetHandlers(onMessage func(data []byte, isText bool), onClose func()) {
	c.onMessage = onMessage
	c.onClose = onClose
}

// SendText writes a UTF-8 text frame to the client.
func (c *Client) SendText(text string) error {
	return c.sendFrame(0x1, []byte(text))
}

// SendJSON marshals v to JSON and sends it as a UTF-8 text frame.
func (c *Client) SendJSON(v any) error {
	data, err := json.Marshal(v)
	if err != nil {
		return err
	}
	return c.sendFrame(0x1, data)
}

// Ping sends a WebSocket ping frame.
func (c *Client) Ping() error {
	return c.sendFrame(0x9, nil)
}

// Close sends a close frame (if still open) and closes the underlying TCP socket.
func (c *Client) Close(code uint16, reason string) {
	if c.closed.Swap(true) {
		return
	}
	reasonBytes := []byte(reason)
	if len(reasonBytes) > 123 {
		reasonBytes = reasonBytes[:123]
	}
	payload := make([]byte, 2+len(reasonBytes))
	binary.BigEndian.PutUint16(payload[0:2], code)
	copy(payload[2:], reasonBytes)

	c.writeMu.Lock()
	_ = c.writeFrameLocked(0x8, payload)
	_ = c.conn.Close()
	c.writeMu.Unlock()

	c.finishClose()
}

// ForceDestroy immediately drops the underlying network connection (useful in tests).
func (c *Client) ForceDestroy() {
	_ = c.conn.Close()
}

func (c *Client) finishClose() {
	c.cleanupMu.Do(func() {
		c.closed.Store(true)
		if c.serverDrop != nil {
			c.serverDrop()
		}
		if c.onClose != nil {
			c.onClose()
		}
	})
}

func (c *Client) sendFrame(opcode byte, payload []byte) error {
	if c.closed.Load() {
		return net.ErrClosed
	}
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	if c.closed.Load() {
		return net.ErrClosed
	}
	return c.writeFrameLocked(opcode, payload)
}

func (c *Client) writeFrameLocked(opcode byte, payload []byte) error {
	_ = c.conn.SetWriteDeadline(time.Now().Add(writeTimeout))
	n := len(payload)
	var header []byte
	switch {
	case n < 126:
		header = []byte{0x80 | opcode, byte(n)}
	case n < 65536:
		header = make([]byte, 4)
		header[0] = 0x80 | opcode
		header[1] = 126
		binary.BigEndian.PutUint16(header[2:4], uint16(n))
	default:
		header = make([]byte, 10)
		header[0] = 0x80 | opcode
		header[1] = 127
		binary.BigEndian.PutUint64(header[2:10], uint64(n))
	}

	if _, err := c.conn.Write(header); err != nil {
		return err
	}
	if n > 0 {
		if _, err := c.conn.Write(payload); err != nil {
			return err
		}
	}
	return nil
}

func (c *Client) readLoop() {
	defer func() {
		_ = c.conn.Close()
		c.finishClose()
	}()

	var fragOpcode byte
	var hasFrag bool
	var fragBuf bytes.Buffer

	var hdr [2]byte
	var extLen [8]byte
	var maskKey [4]byte

	for !c.closed.Load() {
		if _, err := io.ReadFull(c.reader, hdr[:]); err != nil {
			return
		}
		fin := (hdr[0] & 0x80) != 0
		opcode := hdr[0] & 0x0f
		masked := (hdr[1] & 0x80) != 0
		payloadLen := uint64(hdr[1] & 0x7f)

		switch payloadLen {
		case 126:
			if _, err := io.ReadFull(c.reader, extLen[:2]); err != nil {
				return
			}
			payloadLen = uint64(binary.BigEndian.Uint16(extLen[:2]))
		case 127:
			if _, err := io.ReadFull(c.reader, extLen[:8]); err != nil {
				return
			}
			payloadLen = binary.BigEndian.Uint64(extLen[:8])
		}

		if payloadLen > maxPayloadSize {
			c.Close(1009, "Message too large")
			return
		}

		if opcode >= 0x8 && (!fin || payloadLen > 125) {
			c.Close(1002, "Invalid control frame")
			return
		}
		if !masked {
			c.Close(1002, "Client frames must be masked")
			return
		}

		if masked {
			if _, err := io.ReadFull(c.reader, maskKey[:]); err != nil {
				return
			}
		}

		payload := make([]byte, int(payloadLen))
		if payloadLen > 0 {
			if _, err := io.ReadFull(c.reader, payload); err != nil {
				return
			}
		}
		if opcode >= 0x8 && (!fin || payloadLen > 125) {
			c.Close(1002, "Invalid control frame")
			return
		}
		if !masked {
			c.Close(1002, "Client frames must be masked")
			return
		}

		if masked {
			for i := range payload {
				payload[i] ^= maskKey[i%4]
			}
		}

		switch opcode {
		case 0x8:
			c.Close(1000, "Normal closure")
			return
		case 0x9:
			_ = c.sendFrame(0xA, payload)
		case 0xA:
			c.isAlive.Store(true)
		case 0x0:
			if !hasFrag {
				continue
			}
			if fragBuf.Len()+len(payload) > maxPayloadSize {
				c.Close(1009, "Message too large")
				return
			}
			fragBuf.Write(payload)
			if fin {
				full := append([]byte(nil), fragBuf.Bytes()...)
				op := fragOpcode
				hasFrag = false
				fragOpcode = 0
				fragBuf.Reset()
				c.dispatchMessage(op, full)
			}
		case 0x1, 0x2:
			if !fin {
				fragOpcode = opcode
				hasFrag = true
				fragBuf.Reset()
				fragBuf.Write(payload)
			} else {
				c.dispatchMessage(opcode, payload)
			}
		}
	}
}

func (c *Client) dispatchMessage(opcode byte, payload []byte) {
	if c.onMessage != nil {
		c.onMessage(payload, opcode == 0x1)
	}
}

// Config configures the WebSocket server's limits and connection callback.
type Config struct {
	Path         string
	MaxClients   int
	MaxPerIP     int
	TrustProxy   bool
	OnConnection func(client *Client, reqURL *url.URL)
}

// Server accepts RFC 6455 upgrades, enforces client/IP limits, and runs heartbeat pings.
type Server struct {
	cfg      Config
	mu       sync.Mutex
	clients  map[*Client]struct{}
	ipCounts map[string]int
	stopOnce sync.Once
	stopCh   chan struct{}
}

// NewServer creates a WebSocket Server and starts its 30s heartbeat loop.
func NewServer(cfg Config) *Server {
	if cfg.Path == "" {
		cfg.Path = "/ws"
	}
	if cfg.MaxClients <= 0 {
		cfg.MaxClients = 2000
	}
	if cfg.MaxPerIP <= 0 {
		cfg.MaxPerIP = 25
	}
	s := &Server{
		cfg:      cfg,
		clients:  make(map[*Client]struct{}),
		ipCounts: make(map[string]int),
		stopCh:   make(chan struct{}),
	}
	go s.heartbeatLoop()
	return s
}

func extractClientIP(r *http.Request, trustProxy bool) string {
	if trustProxy {
		if xff := r.Header.Get("X-Forwarded-For"); strings.TrimSpace(xff) != "" {
			parts := strings.Split(xff, ",")
			if first := strings.TrimSpace(parts[0]); first != "" {
				return first
			}
		}
	}
	raw := r.RemoteAddr
	if raw == "" {
		return "unknown"
	}
	if host, _, err := net.SplitHostPort(raw); err == nil {
		raw = host
	}
	return strings.TrimPrefix(raw, "::ffff:")
}

// ServeHTTP handles WebSocket upgrade requests on the configured path.
func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path != s.cfg.Path {
		http.NotFound(w, r)
		return
	}

	clientIP := extractClientIP(r, s.cfg.TrustProxy)

	s.mu.Lock()
	if len(s.clients) >= s.cfg.MaxClients {
		s.mu.Unlock()
		http.Error(w, "Service Unavailable", http.StatusServiceUnavailable)
		return
	}
	if s.ipCounts[clientIP] >= s.cfg.MaxPerIP {
		s.mu.Unlock()
		http.Error(w, "Too Many Requests", http.StatusTooManyRequests)
		return
	}
	s.mu.Unlock()

	key := r.Header.Get("Sec-WebSocket-Key")
	upgrade := strings.ToLower(r.Header.Get("Upgrade"))
	if key == "" || upgrade != "websocket" {
		http.Error(w, "Bad Request", http.StatusBadRequest)
		return
	}

	hijacker, ok := w.(http.Hijacker)
	if !ok {
		http.Error(w, "WebSocket hijacking unsupported", http.StatusInternalServerError)
		return
	}

	conn, bufrw, err := hijacker.Hijack()
	if err != nil {
		return
	}

	if tcpConn, ok := conn.(*net.TCPConn); ok {
		_ = tcpConn.SetNoDelay(true)
	}

	sum := sha1.Sum([]byte(key + wsMagic))
	accept := base64.StdEncoding.EncodeToString(sum[:])

	handshake := strings.Join([]string{
		"HTTP/1.1 101 Switching Protocols",
		"Upgrade: websocket",
		"Connection: Upgrade",
		"Sec-WebSocket-Accept: " + accept,
		"\r\n",
	}, "\r\n")

	if _, err := bufrw.WriteString(handshake); err != nil {
		_ = conn.Close()
		return
	}
	if err := bufrw.Flush(); err != nil {
		_ = conn.Close()
		return
	}

	client := &Client{
		conn:   conn,
		reader: bufrw.Reader,
		ip:     clientIP,
	}
	client.isAlive.Store(true)

	if s.cfg.OnConnection != nil {
		s.cfg.OnConnection(client, r.URL)
	}

	s.mu.Lock()
	if len(s.clients) >= s.cfg.MaxClients || s.ipCounts[clientIP] >= s.cfg.MaxPerIP {
		s.mu.Unlock()
		_ = conn.Close()
		return
	}
	s.clients[client] = struct{}{}
	s.ipCounts[clientIP]++
	s.mu.Unlock()

	client.serverDrop = func() {
		s.mu.Lock()
		if _, exists := s.clients[client]; exists {
			delete(s.clients, client)
			if cnt := s.ipCounts[clientIP]; cnt <= 1 {
				delete(s.ipCounts, clientIP)
			} else {
				s.ipCounts[clientIP] = cnt - 1
			}
		}
		s.mu.Unlock()
	}

	go client.readLoop()
}

func (s *Server) heartbeatLoop() {
	ticker := time.NewTicker(30 * time.Second)
	defer ticker.Stop()

	for {
		select {
		case <-s.stopCh:
			return
		case <-ticker.C:
			var stale []*Client
			var alive []*Client
			s.mu.Lock()
			for c := range s.clients {
				if !c.isAlive.Load() {
					stale = append(stale, c)
				} else {
					c.isAlive.Store(false)
					alive = append(alive, c)
				}
			}
			s.mu.Unlock()

			for _, c := range stale {
				c.Close(1001, "Heartbeat timeout")
			}
			for _, c := range alive {
				_ = c.Ping()
			}
		}
	}
}

// ClientCount returns the number of currently registered WebSocket clients.
func (s *Server) ClientCount() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.clients)
}

// ClientsSnapshot returns a slice copy of active WebSocket clients.
func (s *Server) ClientsSnapshot() []*Client {
	s.mu.Lock()
	defer s.mu.Unlock()
	list := make([]*Client, 0, len(s.clients))
	for c := range s.clients {
		list = append(list, c)
	}
	return list
}

// CloseAll stops heartbeats and closes all active client connections.
func (s *Server) CloseAll() {
	s.stopOnce.Do(func() {
		close(s.stopCh)
	})
	for _, c := range s.ClientsSnapshot() {
		c.Close(1001, "Server shutting down")
	}
}
