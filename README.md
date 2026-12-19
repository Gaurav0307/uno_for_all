<div align="center">

<img src="public/icons/icon.svg" alt="UNO Arena Logo" width="96" height="96" />

# 🎴 UNO Arena

**A mobile-first multiplayer UNO Progressive Web App with both a zero-dependency Node.js backend and a single-binary Go backend.**

Play live with random players, smart AI bots, or friends via Room ID — complete with 4-sided tabletop animations, in-room chat, UNO! callout penalties, house rules, SQLite leaderboards, and offline solo practice. Run via **Node.js** or compile a **standalone Go executable** (`CGO_ENABLED=0`) with all frontend assets embedded.

![Node.js](https://img.shields.io/badge/Node.js-22%2B-339933?logo=node.js&logoColor=white)
![Go](https://img.shields.io/badge/Go-1.26%2B%20Single%20Binary-00ADD8?logo=go&logoColor=white)
![PWA](https://img.shields.io/badge/PWA-Installable%20%26%20Offline%20Solo-5A0FC8)
![Tests](https://img.shields.io/badge/Tests-27%20Node%20%2B%2026%20Go-brightgreen)
![License](https://img.shields.io/badge/License-MIT-yellow)

</div>

---

## ✨ Features

### 🎮 Game Modes
- **Random Matchmaking**: Join a live queue by table size (`Any`, `2`, `3`, `4`, `5`, or `6` players) with an instant **Start Now with Robots** option if you don't want to wait.
- **Play vs Robots**: Jump straight into a 2–6 player match against `Smart`, `Casual`, `Bluffer`, or `Hoarder` AI opponents — works both online and **offline**!
- **Play with Friends (Room ID)**: Create private or public rooms with a 6-character Room ID, one-click invite link (`?room=CODE`), host seat management, and a live **Open Public Rooms** browser.
- **Spectator Mode**: Join an ongoing or full room as a spectator with hidden player hands, live table animations, chat, and a **Take Open Seat** option between rounds.

### 🃏 Tabletop Experience & Animations
- **4-Sided Live Table**: Players sit around all four sides of the felt table (`Top`, `Left`, `Right`, `Bottom`) with fanned card backs and active-turn halos.
- **Tactile Animations**:
  - Round-robin **card distribution animation** peeling directly from the center draw stack.
  - Flip-and-fly **"Used Card" reveal** showing the exact card each opponent played (`<Player> used`).
  - **Drag-to-play** or click-to-play curved card fan, **⇅ Sort** button, stacked discard trail, color aura pulse, and victory confetti.
- **UNO! Button & +2 Penalty**: Press **UNO!** (or `U`) when down to 2 cards or within the 5-second grace countdown at 1 card — otherwise receive **+2 penalty cards** automatically or get caught by opponents (**Catch UNO! (+2)**).
- **House Rules & Multi-Round Matches**:
  - **Stack `+2` / `+4`**
  - **Wild `+4` Challenge** (bluff caught = `+4` to offender; legal `+4` = `+6` to challenger)
  - **7-0 Rule** (`7` swaps hands with a chosen player, `0` rotates all hands)
  - **Jump-In** (play exact color + value duplicates out of turn)
  - **Draw Until Playable** (keeps drawing until you find a playable card)
  - **Match Target** (`Single Round`, `200 pts`, or `500 pts`)
- **Cosmetics & Audio**: 3 table themes (`Emerald Felt`, `Midnight Slate`, `Royal Velvet`), 3 card back styles (`Classic Red`, `Midnight Gold`, `Cyber Neon`), synthesized Web Audio sound effects with mute toggle, and mobile haptic feedback.

### 💬 Real-Time Chat & Persistence
- **Table & Lobby Chat**: Live room chat with system game alerts, emoji reactions (`🔥 😂 😱 👏 💀 ⚡`), and one-tap quick-chat presets (`Good luck!`, `Nice move!`, `Oops!`, `GG!`).
- **SQLite Leaderboard**: Persists player wins, games played, UNO catches, and total points in `data/uno_stats.db` (via Node's built-in `node:sqlite` or pure-Go `modernc.org/sqlite`).
- **PWA & Offline Support**: Installable app manifest, custom PNG/SVG icons, service worker app-shell caching, and client-side offline solo play powered by the shared UMD `unoEngine.js`.

---

## 🚀 Quick Start

### Option A: Single-Binary Go Edition (`golang/`)
Runs from a single self-contained binary with all `public/` UI assets, PWA files, and `unoEngine.js` embedded inside via `//go:embed`.

**Prerequisites**: Go `1.26+` (no Cgo or GCC required).

```bash
cd golang
go build -ldflags="-s -w" -o uno-server ./cmd/server
./uno-server
```
Or cross-compile / force pure-Go static binary:
```bash
cd golang
CGO_ENABLED=0 go build -ldflags="-s -w" -o uno-server ./cmd/server
```
If you modify files in root `public/` or `src/unoEngine.js`, re-sync the embedded assets before rebuilding:
```bash
cd golang
go generate .
CGO_ENABLED=0 go build -ldflags="-s -w" -o uno-server ./cmd/server
```

Run Go tests:
```bash
cd golang
CGO_ENABLED=0 go test ./...
```

### Option B: Node.js Edition (`v22.0.0+`)
Uses Node's built-in `http`, `node:sqlite`, and `node:test` with zero external npm packages.

```bash
npm start
```
Run Node.js tests:
```bash
npm test
```

Both servers listen on `http://localhost:3000` by default and run matching test suites (**27** Node.js tests + **26** Go tests) covering the UNO rules engine, Draw Until Playable, bot archetypes, UNO! timeout penalties, Wild +4 challenges, 7-0, Jump-In, matchmaking, friend rooms, spectator mode (with mid-game bot takeover & priority reconnect reclaim), random vote rematch, SQLite streaks/badges/sync restore, QR generation, abrupt socket close handling, ping/pong RTT, per-IP connection/rate limits, stale session eviction, and delta chat broadcasts.

---

## ⚙️ Configuration

| Environment Variable | Go CLI Flag | Default | Description |
| :--- | :--- | :--- | :--- |
| `PORT` | `-port` | `3000` | HTTP & WebSocket server port |
| `HOST` | `-host` | `0.0.0.0` | Network interface to bind |
| `UNO_DB_PATH` | `-db` | `data/uno_stats.db` | SQLite database file path (Go uses `-db` or `UNO_DB_PATH`) |
| `TRUST_PROXY` | `-trust-proxy` | `0` / `false` | Set to `1` / `-trust-proxy` behind a reverse proxy (NGINX / Cloudflare) to read `X-Forwarded-For` for per-IP limits |
| — | `-max-clients` | `2000` | Maximum concurrent WebSocket connections (Go server flag) |
| — | `-max-per-ip` | `25` | Maximum concurrent WebSocket connections per IP (Go server flag) |

---

## ⌨️ Controls & Shortcuts

| Action | Desktop | Mobile |
| :--- | :--- | :--- |
| **Play Card** | Click card or drag onto discard pile | Tap card or drag upward onto table |
| **Shout UNO!** | Click **UNO!** or press `U` | Tap **UNO!** button |
| **Draw Card** | Click Draw Pile or press `D` | Tap Draw Pile |
| **Jump-In** | Click cyan-highlighted duplicate card | Tap cyan-highlighted duplicate card |

---

## 🏗️ Project Structure

```text
uno_for_all/
├── server.js                 # Node.js HTTP static server, /api/* endpoints, & WebSocket setup
├── package.json              # Node scripts (npm start, npm test)
├── src/
│   ├── unoEngine.js          # UMD 108-card UNO engine & bot AI (shared with offline PWA)
│   ├── roomManager.js        # Rooms, matchmaking, spectators, timers, rate limits, delta chat
│   ├── ws.js                 # Zero-dependency RFC 6455 WebSocket server & per-IP limits
│   └── statsStore.js         # SQLite leaderboard & player stats persistence
├── golang/
│   ├── go.mod                # Go module definition (uses modernc.org/sqlite & google/uuid)
│   ├── assets.go             # //go:embed bundle for public/ and unoEngine.js
│   ├── gen_assets.go         # Syncs ../public and ../src/unoEngine.js into golang/assets/
│   ├── assets/               # Embedded copy of frontend assets & unoEngine.js
│   ├── cmd/server/main.go    # Standalone Go server binary entrypoint & CLI flags
│   └── internal/
│       ├── uno/              # Go port of the UNO rules engine, bot AI, & unit tests
│       ├── rooms/            # Thread-safe RoomManager, matchmaking, timers, & rate limits
│       ├── ws/               # Stdlib RFC 6455 WebSocket server, IP limits, & heartbeats
│       ├── store/            # Pure-Go SQLite persistence (data/uno_stats.db)
│       └── server/           # HTTP handlers, embedded SPA server, & integration tests
├── public/
│   ├── index.html            # Mobile-first SPA views & modals
│   ├── styles.css            # Mobile-first responsive CSS, themes, card backs, & animations
│   ├── app.js                # WebSocket client, animations, drag-to-play, & offline mode
│   ├── sound.js              # Web Audio API sound synthesizer
│   ├── manifest.json         # PWA manifest
│   ├── sw.js                 # Service Worker (app shell + offline fallback)
│   └── icons/                # App icons (SVG, 192px/512px PNG, maskable PNG)
└── tests/
    ├── unoEngine.test.js     # Node unit tests (rules, UNO penalties, +4 challenge, 7-0, Jump-In)
    └── serverIntegration.test.js # Node HTTP, WS, matchmaking, spectator, & scaling tests
```

---

## 🔌 HTTP & WebSocket Endpoints

- `GET /api/health` — Returns `{ ok, rooms, queue }`.
- `GET /api/leaderboard` — Returns top players from SQLite (`{ entries }`).
- `GET /unoEngine.js` — Serves the shared UMD UNO engine for offline solo practice.
- `WS /ws` — Real-time JSON protocol for rooms, matchmaking, gameplay, chat, reactions, and leaderboard queries.

---

## 🛡️ Built-In Production Safeguards

- Per-IP concurrent WebSocket cap (`25` per IP, `2000` global default) and per-IP message/room-creation rate limiting.
- Abrupt socket reset (`ECONNRESET`) protection and `30s` WebSocket ping/pong heartbeats.
- Automatic idle-room reaper (`30m` idle / `5m` empty) and stale disconnected session eviction (`60m` TTL).
- Automatic bot takeover if a player disconnects mid-match without reconnecting within `45s`.

---

## 📄 License

Licensed under the [MIT License](package.json).
