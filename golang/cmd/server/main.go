package main

import (
	"errors"
	"flag"
	"fmt"
	"log"
	"net/http"
	"os"
	"os/signal"
	"syscall"

	"uno_for_all/internal/server"
)

func main() {
	defaultPort := os.Getenv("PORT")
	if defaultPort == "" {
		defaultPort = "3000"
	}
	defaultHost := os.Getenv("HOST")
	if defaultHost == "" {
		defaultHost = "0.0.0.0"
	}
	defaultDB := os.Getenv("UNO_DB_PATH")
	defaultTrustProxy := os.Getenv("TRUST_PROXY") == "1"

	host := flag.String("host", defaultHost, "Host interface to bind")
	port := flag.String("port", defaultPort, "TCP port to listen on")
	dbPath := flag.String("db", defaultDB, "Path to SQLite stats database (defaults to data/uno_stats.db)")
	trustProxy := flag.Bool("trust-proxy", defaultTrustProxy, "Trust X-Forwarded-For header for client IP limits")
	maxClients := flag.Int("max-clients", 2000, "Maximum concurrent WebSocket clients")
	maxPerIP := flag.Int("max-per-ip", 25, "Maximum concurrent WebSocket connections per IP")
	flag.Parse()

	srv, err := server.New(server.Options{
		DBPath:     *dbPath,
		MaxClients: *maxClients,
		MaxPerIP:   *maxPerIP,
		TrustProxy: *trustProxy,
	})
	if err != nil {
		log.Fatalf("Failed to initialize UNO server: %v", err)
	}

	addr := fmt.Sprintf("%s:%s", *host, *port)
	displayHost := *host
	if displayHost == "0.0.0.0" {
		displayHost = "localhost"
	}

	go func() {
		sigCh := make(chan os.Signal, 1)
		signal.Notify(sigCh, os.Interrupt, syscall.SIGTERM)
		<-sigCh
		_ = srv.Close()
	}()

	log.Printf("UNO Arena server (Go) running at http://%s:%s", displayHost, *port)
	if err := srv.ListenAndServe(addr); err != nil && !errors.Is(err, http.ErrServerClosed) {
		log.Fatalf("Server stopped with error: %v", err)
	}
}
