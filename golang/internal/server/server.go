package server

import (
	"context"
	"encoding/json"
	"io/fs"
	"net"
	"net/http"
	"net/url"
	"path"
	"runtime"
	"strings"
	"time"

	assets "uno_for_all"
	"uno_for_all/internal/rooms"
	"uno_for_all/internal/store"
	"uno_for_all/internal/ws"
)

var mimeTypes = map[string]string{
	".html": "text/html; charset=utf-8",
	".css":  "text/css; charset=utf-8",
	".js":   "application/javascript; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".svg":  "image/svg+xml",
	".png":  "image/png",
	".ico":  "image/x-icon",
}

// Options configures an embedded UNO HTTP + WebSocket server instance.
type Options struct {
	DBPath                 string
	MaxClients             int
	MaxPerIP               int
	TrustProxy             bool
	SessionTTLMs           int64
	MaxMessagesPerIpWindow int
}

// Server bundles HTTP static/API serving, WebSocket transport, room management, and SQLite persistence.
type Server struct {
	HTTP        *http.Server
	WS          *ws.Server
	RoomManager *rooms.Manager
	StatsStore  *store.StatsStore
	publicFS    fs.FS
}

// New constructs a Server using the embedded public assets and src/unoEngine.js.
func New(opts Options) (*Server, error) {
	stats, err := store.NewStatsStore(opts.DBPath)
	if err != nil {
		return nil, err
	}

	subPublic, err := fs.Sub(assets.PublicFS, "assets/public")
	if err != nil {
		_ = stats.Close()
		return nil, err
	}

	mgr := rooms.NewManager(rooms.Options{
		StatsStore:             stats,
		SessionTTLMs:           opts.SessionTTLMs,
		MaxMessagesPerIpWindow: opts.MaxMessagesPerIpWindow,
	})

	wsSrv := ws.NewServer(ws.Config{
		Path:       "/ws",
		MaxClients: opts.MaxClients,
		MaxPerIP:   opts.MaxPerIP,
		TrustProxy: opts.TrustProxy,
		OnConnection: func(client *ws.Client, _ *url.URL) {
			mgr.RegisterConnection(client)
		},
	})

	srv := &Server{
		WS:          wsSrv,
		RoomManager: mgr,
		StatsStore:  stats,
		publicFS:    subPublic,
	}

	mux := http.NewServeMux()
	mux.HandleFunc("/api/health", srv.handleHealth)
	mux.HandleFunc("/api/leaderboard", srv.handleLeaderboard)
	mux.HandleFunc("/unoEngine.js", srv.handleUnoEngine)
	mux.Handle("/ws", wsSrv)
	mux.HandleFunc("/", srv.handleStatic)

	srv.HTTP = &http.Server{
		Handler:           mux,
		ReadHeaderTimeout: 10 * time.Second,
	}
	return srv, nil
}

// ListenAndServe binds addr and starts serving until Shutdown/Close.
func (s *Server) ListenAndServe(addr string) error {
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		return err
	}
	return s.HTTP.Serve(ln)
}

// Close gracefully closes all WebSocket clients, HTTP listeners, timers, and SQLite DB.
func (s *Server) Close() error {
	s.WS.CloseAll()
	ctx, cancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
	defer cancel()
	httpErr := s.HTTP.Shutdown(ctx)
	if httpErr != nil {
		httpErr = s.HTTP.Close()
	}
	s.RoomManager.Close()
	_ = s.StatsStore.Close()
	return httpErr
}

func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) {
	roomsCount, byMode, queueCount := s.RoomManager.HealthStats()
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	_ = json.NewEncoder(w).Encode(map[string]any{
		"ok":          true,
		"engine":      "go",
		"rooms":       roomsCount,
		"roomsByMode": byMode,
		"queue":       queueCount,
		"wsClients":   s.WS.ClientCount(),
		"goroutines":  runtime.NumGoroutine(),
	})
}

func (s *Server) handleLeaderboard(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	_ = json.NewEncoder(w).Encode(map[string]any{
		"entries": s.StatsStore.GetLeaderboard(15),
	})
}

func (s *Server) handleUnoEngine(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/javascript; charset=utf-8")
	_, _ = w.Write(assets.UnoEngineJS)
}

func (s *Server) handleStatic(w http.ResponseWriter, r *http.Request) {
	reqPath := r.URL.Path
	if reqPath == "" || reqPath == "/" {
		reqPath = "/index.html"
	}
	clean := strings.TrimPrefix(path.Clean("/"+reqPath), "/")
	if clean == "" || clean == "." {
		clean = "index.html"
	}

	data, err := fs.ReadFile(s.publicFS, clean)
	if err != nil {
		// SPA fallback to index.html, matching Node server.js
		idxData, idxErr := fs.ReadFile(s.publicFS, "index.html")
		if idxErr != nil {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = w.Write(idxData)
		return
	}

	ext := strings.ToLower(path.Ext(clean))
	base := path.Base(clean)
	contentType := mimeTypes[ext]
	if contentType == "" {
		contentType = "application/octet-stream"
	}
	if base == "manifest.json" {
		contentType = "application/manifest+json; charset=utf-8"
	} else if base == "sw.js" {
		w.Header().Set("Cache-Control", "no-cache")
	}
	w.Header().Set("Content-Type", contentType)
	_, _ = w.Write(data)
}
