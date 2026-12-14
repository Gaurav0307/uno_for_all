<div align="center">

<img src="public/icons/icon.svg" alt="UNO Arena Logo" width="96" height="96" />

# 🎴 UNO Arena

**A zero-dependency, mobile-first multiplayer UNO Progressive Web App built with Node.js & WebSockets.**

Play live with random players, smart AI bots, or friends via Room ID — complete with 4-sided tabletop animations, in-room chat, UNO! callout penalties, house rules, SQLite leaderboards, and offline solo practice.

![Node.js](https://img.shields.io/badge/Node.js-22%2B-339933?logo=node.js&logoColor=white)
![Dependencies](https://img.shields.io/badge/Dependencies-Zero-blue)
![PWA](https://img.shields.io/badge/PWA-Installable%20%26%20Offline%20Solo-5A0FC8)
![Tests](https://img.shields.io/badge/Tests-22%20Passing-brightgreen)
![License](https://img.shields.io/badge/License-MIT-yellow)

</div>

---

## ✨ Features

### 🎮 Game Modes
- **Random Matchmaking**: Join a live queue by table size (`Any`, `2`, `3`, or `4` players) with an instant **Start Now with Robots** option if you don't want to wait.
- **Play vs Robots**: Jump straight into a 2–4 player match against `Smart` or `Casual` AI opponents — works both online and **offline**!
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
  - **Match Target** (`Single Round`, `200 pts`, or `500 pts`)
- **Cosmetics & Audio**: 3 table themes (`Emerald Felt`, `Midnight Slate`, `Royal Velvet`), 3 card back styles (`Classic Red`, `Midnight Gold`, `Cyber Neon`), synthesized Web Audio sound effects with mute toggle, and mobile haptic feedback.

### 💬 Real-Time Chat & Persistence
- **Table & Lobby Chat**: Live room chat with system game alerts, emoji reactions (`🔥 😂 😱 👏 💀 ⚡`), and one-tap quick-chat presets (`Good luck!`, `Nice move!`, `Oops!`, `GG!`).
- **SQLite Leaderboard**: Persists player wins, games played, UNO catches, and total points via Node's built-in `node:sqlite`.
- **PWA & Offline Support**: Installable app manifest, custom PNG/SVG icons, service worker app-shell caching, and client-side offline solo play powered by the shared UMD `unoEngine.js`.

---

## 🚀 Quick Start

### Prerequisites
- **Node.js `v22.0.0+`** (uses built-in `node:sqlite` and `node:test`, with zero external npm dependencies).

### Run Locally
```bash
git clone <your-repo-url>
cd uno_for_all
npm start
```
Open `http://localhost:3000` in your browser (open multiple tabs or devices on your LAN to test multiplayer rooms).

### Run Tests
```bash
npm test
```
Runs all **22** unit and WebSocket integration tests covering the UNO rules engine, UNO! timeout penalties, Wild +4 challenges, 7-0, Jump-In, matchmaking, friend rooms, spectator mode, SQLite leaderboard, `ECONNRESET` handling, per-IP connection/rate limits, stale session eviction, and delta chat broadcasts.

---

## ⚙️ Configuration

| Environment Variable | Default | Description |
| :--- | :--- | :--- |
| `PORT` | `3000` | HTTP & WebSocket server port |
| `HOST` | `0.0.0.0` | Network interface to bind |
| `TRUST_PROXY` | `0` | Set to `1` behind a reverse proxy (NGINX / Cloudflare) to read `X-Forwarded-For` for per-IP limits |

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
├── server.js                 # HTTP static server, /api/* endpoints, & WebSocket setup
├── package.json              # Scripts (npm start, npm test)
├── src/
│   ├── unoEngine.js          # UMD 108-card UNO engine & bot AI (shared with offline PWA)
│   ├── roomManager.js        # Rooms, matchmaking, spectators, timers, rate limits, delta chat
│   ├── ws.js                 # Zero-dependency RFC 6455 WebSocket server & per-IP limits
│   └── statsStore.js         # SQLite leaderboard & player stats persistence
├── public/
│   ├── index.html            # Mobile-first SPA views & modals
│   ├── styles.css            # Mobile-first responsive CSS, themes, card backs, & animations
│   ├── app.js                # WebSocket client, animations, drag-to-play, & offline mode
│   ├── sound.js              # Web Audio API sound synthesizer
│   ├── manifest.json         # PWA manifest
│   ├── sw.js                 # Service Worker (app shell + offline fallback)
│   └── icons/                # App icons (SVG, 192px/512px PNG, maskable PNG)
└── tests/
    ├── unoEngine.test.js     # Core rules, UNO penalties, +4 challenge, 7-0, Jump-In tests
    └── serverIntegration.test.js # Live HTTP, WS, matchmaking, spectator, & scaling tests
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
