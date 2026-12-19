'use strict';

const crypto = require('crypto');
const uno = require('./unoEngine');

const ROOM_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const BOT_NAMES = ['NovaBot', 'PixelBot', 'EchoBot', 'BlazeBot', 'VortexBot', 'ZenBot'];
const BOT_AVATARS = ['🤖', '🦾', '👾', '🛸', '🧠'];
const BOT_DIFFICULTIES = new Set(['smart', 'casual', 'bluffer', 'hoarder']);
const MAX_ROOMS = 250;

function normalizeBotDifficulty(raw) {
  return BOT_DIFFICULTIES.has(raw) ? raw : 'smart';
}
const IDLE_ROOM_TTL_MS = 30 * 60 * 1000;
const DEFAULT_SESSION_TTL_MS = 60 * 60 * 1000;

function sanitizeName(raw, fallback = 'Player') {
  const cleaned = String(raw || '')
    .replace(/[\r\n\t]+/g, ' ')
    .trim()
    .slice(0, 20);
  return cleaned || fallback;
}

function sanitizeChat(raw) {
  return String(raw || '')
    .replace(/[\r\n]+/g, ' ')
    .trim()
    .slice(0, 300);
}

function generateRoomId() {
  let code = '';
  for (let i = 0; i < 6; i++) {
    code += ROOM_ALPHABET[Math.floor(Math.random() * ROOM_ALPHABET.length)];
  }
  return code;
}

class RoomManager {
  constructor(options = {}) {
    this.statsStore = options.statsStore || null;
    this.sessionTtlMs = options.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
    this.maxMessagesPerIpWindow = options.maxMessagesPerIpWindow ?? 120;
    this.rooms = new Map();
    this.sessions = new Map();
    this.ipRates = new Map();
    this.socketToToken = new WeakMap();
    this.matchQueue = [];

    this._reaperTimer = setInterval(() => {
      this._reapIdleRooms();
    }, 60000);
    this._reaperTimer.unref();
  }

  close() {
    if (this._reaperTimer) {
      clearInterval(this._reaperTimer);
      this._reaperTimer = null;
    }
    for (const room of this.rooms.values()) {
      this._clearAllTimers(room);
      for (const seat of room.seats) {
        if (seat.disconnectTimer) clearTimeout(seat.disconnectTimer);
      }
    }
  }

  _reapIdleRooms(now = Date.now()) {
    for (const [roomId, room] of this.rooms.entries()) {
      const anyConnected =
        room.seats.some((s) => !s.isBot && s.connected) ||
        room.spectators.some((sp) => sp.connected);
      if (!anyConnected && now - room.lastActivityAt > 5 * 60 * 1000) {
        this._destroyRoom(roomId);
      } else if (room.status !== 'playing' && now - room.lastActivityAt > IDLE_ROOM_TTL_MS) {
        this._destroyRoom(roomId);
      }
    }

    for (const [token, session] of this.sessions.entries()) {
      if (!session.connected && !session.roomId && now - session.lastSeenAt > this.sessionTtlMs) {
        this.sessions.delete(token);
      }
    }

    for (const [ip, rate] of this.ipRates.entries()) {
      if (now - rate.windowStart > 5 * 60 * 1000 && now - rate.roomWindowStart > 5 * 60 * 1000) {
        this.ipRates.delete(ip);
      }
    }
  }

  registerConnection(ws) {
    ws.on('message', (raw) => {
      if (typeof raw !== 'string') return;
      let msg;
      try {
        msg = JSON.parse(raw);
      } catch {
        ws.sendJSON({ type: 'error', message: 'Invalid JSON payload.' });
        return;
      }
      this._handleMessage(ws, msg);
    });

    ws.on('error', () => {
      this._handleDisconnect(ws);
    });

    ws.on('close', () => {
      this._handleDisconnect(ws);
    });
  }

  _getOrCreateSession(ws, token, name, avatar) {
    let resolvedToken = token && typeof token === 'string' && token.length <= 64 ? token : null;
    if (!resolvedToken) {
      resolvedToken = crypto.randomUUID();
    }

    const now = Date.now();
    let session = this.sessions.get(resolvedToken);
    if (!session) {
      session = {
        token: resolvedToken,
        name: sanitizeName(name, `Player-${resolvedToken.slice(0, 4).toUpperCase()}`),
        avatar: typeof avatar === 'string' && avatar.length <= 8 ? avatar : '🦊',
        ws,
        ip: ws.ip || 'unknown',
        roomId: null,
        connected: true,
        lastChatAt: 0,
        lastSeenAt: now,
        rateWindowStart: now,
        rateCount: 0,
      };
      this.sessions.set(resolvedToken, session);
    } else {
      if (session.ws && session.ws !== ws && session.ws.readyState === 1) {
        this.socketToToken.delete(session.ws);
      }
      session.ws = ws;
      session.ip = ws.ip || session.ip || 'unknown';
      session.connected = true;
      session.lastSeenAt = now;
      if (name) session.name = sanitizeName(name, session.name);
      if (avatar && typeof avatar === 'string' && avatar.length <= 8) session.avatar = avatar;
    }

    if (this.statsStore) {
      this.statsStore.upsertProfile(session.token, session.name, session.avatar);
    }

    this.socketToToken.set(ws, resolvedToken);
    return session;
  }

  _getSession(ws) {
    const token = this.socketToToken.get(ws);
    return token ? this.sessions.get(token) : null;
  }

  _getIpRate(ip, now) {
    let rate = this.ipRates.get(ip);
    if (!rate) {
      rate = { windowStart: now, count: 0, roomWindowStart: now, roomCount: 0 };
      this.ipRates.set(ip, rate);
    }
    return rate;
  }

  _checkRateLimit(session) {
    const now = Date.now();
    session.lastSeenAt = now;
    if (now - session.rateWindowStart > 5000) {
      session.rateWindowStart = now;
      session.rateCount = 1;
    } else {
      session.rateCount += 1;
      if (session.rateCount > 45) return false;
    }

    const ip = (session.ws && session.ws.ip) || session.ip || 'unknown';
    const ipRate = this._getIpRate(ip, now);
    if (now - ipRate.windowStart > 5000) {
      ipRate.windowStart = now;
      ipRate.count = 1;
    } else {
      ipRate.count += 1;
      if (ipRate.count > this.maxMessagesPerIpWindow) return false;
    }
    return true;
  }

  _checkRoomCreationRate(session) {
    const now = Date.now();
    const ip = (session.ws && session.ws.ip) || session.ip || 'unknown';
    const ipRate = this._getIpRate(ip, now);
    if (now - ipRate.roomWindowStart > 60000) {
      ipRate.roomWindowStart = now;
      ipRate.roomCount = 1;
      return true;
    }
    ipRate.roomCount += 1;
    return ipRate.roomCount <= 12;
  }

  _send(session, payload) {
    if (session && session.ws && session.ws.readyState === 1) {
      session.ws.sendJSON(payload);
    }
  }

  _handleDisconnect(ws) {
    const token = this.socketToToken.get(ws);
    if (!token) return;
    this.socketToToken.delete(ws);

    const session = this.sessions.get(token);
    if (!session || session.ws !== ws) return;

    session.connected = false;
    session.ws = null;
    session.lastSeenAt = Date.now();
    this._removeFromQueue(token);

    if (session.roomId) {
      const room = this.rooms.get(session.roomId);
      if (room) {
        const specIdx = room.spectators.findIndex((sp) => sp.token === token);
        if (specIdx !== -1) {
          room.spectators.splice(specIdx, 1);
          session.roomId = null;
          this._broadcastRoomState(room);
        } else {
          const seat = room.seats.find((s) => s.token === token);
          if (seat) {
            seat.connected = false;
            if (room.rematchVotes) room.rematchVotes.delete(seat.id);
            this._broadcastRoomState(room);
            if (seat.disconnectTimer) clearTimeout(seat.disconnectTimer);
            seat.disconnectTimer = setTimeout(() => {
              this._evictDisconnectedSeat(room.id, token);
            }, 45000);
            seat.disconnectTimer.unref();
          }
        }
      }
    }
    this._broadcastPublicRooms();
  }

  _evictDisconnectedSeat(roomId, token) {
    const room = this.rooms.get(roomId);
    if (!room) return;
    const seat = room.seats.find((s) => s.token === token);
    if (!seat || seat.connected) return;

    if (room.status === 'playing' && room.game) {
      seat.isBot = true;
      seat.difficulty = 'smart';
      seat.name = `${seat.name} (Bot)`;
      seat.formerToken = token;
      seat.token = `bot_${crypto.randomUUID()}`;
      const gPlayer = room.game.players.find((p) => p.id === seat.id);
      if (gPlayer) {
        gPlayer.isBot = true;
        gPlayer.difficulty = 'smart';
        gPlayer.name = seat.name;
      }
      if (room.hostId === seat.id) {
        const nextHuman = room.seats.find((s) => !s.isBot && s.id !== seat.id);
        if (nextHuman) {
          room.hostId = nextHuman.id;
          this._addSystemChat(room, `${nextHuman.name} is now the room host.`);
        }
      }
      this._addSystemChat(room, `${seat.name} took over for disconnected player.`);
      this._broadcastRoomState(room);
      const cur = uno.getCurrentPlayer(room.game);
      if (cur && cur.id === seat.id) {
        this._scheduleNextAutomation(room);
      }
    } else {
      this._removeSeatFromRoom(room, seat.id);
      if (this.rooms.has(room.id)) {
        this._broadcastRoomState(room);
      }
    }

    if (!room.game || room.status !== 'playing') {
      const session = this.sessions.get(token);
      if (session && session.roomId === roomId) {
        session.roomId = null;
      }
    }
    this._broadcastPublicRooms();
  }

  _reclaimFormerBotSeat(room, session, deferChat = false) {
    if (!room || !session) return null;
    const botSeat = room.seats.find((s) => s.isBot && s.formerToken === session.token);
    if (!botSeat) return null;
    botSeat.isBot = false;
    botSeat.token = session.token;
    botSeat.formerToken = null;
    botSeat.name = session.name;
    botSeat.avatar = session.avatar;
    botSeat.connected = true;
    if (botSeat.disconnectTimer) {
      clearTimeout(botSeat.disconnectTimer);
      botSeat.disconnectTimer = null;
    }
    if (room.game) {
      const gp = room.game.players.find((p) => p.id === botSeat.id);
      if (gp) {
        gp.isBot = false;
        gp.name = session.name;
        gp.avatar = session.avatar;
      }
      const cur = uno.getCurrentPlayer(room.game);
      if (cur && cur.id === botSeat.id) {
        this._scheduleNextAutomation(room);
      }
    }
    session.roomId = room.id;
    if (!deferChat) {
      this._addSystemChat(room, `🔄 ${botSeat.name} reconnected and reclaimed their seat!`);
    }
    return botSeat;
  }

  _syncSessionRoomAfterAuth(session) {
    const room = session.roomId ? this.rooms.get(session.roomId) : null;
    if (!room) {
      session.roomId = null;
      return { room: null, seat: null, spec: null, reclaimedName: null };
    }
    let seat = room.seats.find((s) => s.token === session.token);
    let reclaimedName = null;
    if (!seat) {
      seat = this._reclaimFormerBotSeat(room, session, true);
      if (seat) reclaimedName = seat.name;
    }
    const spec = room.spectators.find((sp) => sp.token === session.token);
    if (seat) {
      seat.connected = true;
      seat.name = session.name;
      seat.avatar = session.avatar;
      if (seat.disconnectTimer) {
        clearTimeout(seat.disconnectTimer);
        seat.disconnectTimer = null;
      }
      if (room.game) {
        const gp = room.game.players.find((p) => p.id === seat.id);
        if (gp) {
          gp.name = seat.name;
          gp.avatar = seat.avatar;
        }
      }
    } else if (spec) {
      spec.connected = true;
      spec.name = session.name;
      spec.avatar = session.avatar;
    } else {
      session.roomId = null;
    }
    return { room, seat, spec, reclaimedName };
  }

  _sendReconnectedRoomState(session, sync) {
    const { room, seat, spec, reclaimedName } = sync;
    if (!room || !session.roomId) return;
    if (seat) {
      this._sendRoomStateToSession(session, room, seat.id, false, null, true);
    } else if (spec) {
      this._sendRoomStateToSession(session, room, spec.id, true, null, true);
    }
    if (reclaimedName) {
      this._addSystemChat(room, `🔄 ${reclaimedName} reconnected and reclaimed their seat!`);
    }
    this._broadcastRoomState(room);
  }

  _handleMessage(ws, msg) {
    const type = msg && msg.type;
    if (!type) return;

    if (type === 'hello') {
      const session = this._getOrCreateSession(ws, msg.token, msg.name, msg.avatar);
      const sync = this._syncSessionRoomAfterAuth(session);

      this._send(session, {
        type: 'welcome',
        token: session.token,
        profile: { name: session.name, avatar: session.avatar },
        myStats: this.statsStore ? this.statsStore.getPlayerStats(session.token) : null,
        publicRooms: this._getPublicRoomSummaries(),
      });

      this._sendReconnectedRoomState(session, sync);
      return;
    }

    const session = this._getSession(ws);
    if (!session) {
      ws.sendJSON({ type: 'error', message: 'Please initialize session first.' });
      return;
    }

    if (type === 'ping') {
      session.lastSeenAt = Date.now();
      this._send(session, { type: 'pong', ts: msg.ts || Date.now() });
      return;
    }

    if (!this._checkRateLimit(session)) {
      this._send(session, { type: 'error', message: 'Too many requests. Please slow down.' });
      return;
    }

    switch (type) {
      case 'update_profile': {
        session.name = sanitizeName(msg.name, session.name);
        if (typeof msg.avatar === 'string' && msg.avatar.length <= 8) {
          session.avatar = msg.avatar;
        }
        if (this.statsStore) {
          this.statsStore.upsertProfile(session.token, session.name, session.avatar);
        }
        this._send(session, {
          type: 'profile_updated',
          profile: { name: session.name, avatar: session.avatar },
        });
        break;
      }
      case 'switch_token': {
        const nextToken = typeof msg.token === 'string' ? msg.token.trim() : '';
        if (!nextToken || nextToken.length < 8 || nextToken.length > 64) {
          this._send(session, { type: 'error', message: 'Invalid Profile Sync Code (must be 8–64 chars).' });
          return;
        }
        this._leaveCurrentRoom(session);
        this._removeFromQueue(session.token);
        const existingStats = this.statsStore ? this.statsStore.getPlayerStats(nextToken) : null;
        if (session.token !== nextToken) {
          session.connected = false;
          session.ws = null;
        }
        const nextSession = this._getOrCreateSession(
          ws,
          nextToken,
          existingStats ? existingStats.name : session.name,
          existingStats ? existingStats.avatar : session.avatar
        );
        const sync = this._syncSessionRoomAfterAuth(nextSession);
        this._send(nextSession, {
          type: 'welcome',
          token: nextSession.token,
          profile: { name: nextSession.name, avatar: nextSession.avatar },
          myStats: this.statsStore ? this.statsStore.getPlayerStats(nextSession.token) : null,
          publicRooms: this._getPublicRoomSummaries(),
          restored: Boolean(existingStats),
        });
        this._sendReconnectedRoomState(nextSession, sync);
        break;
      }
      case 'get_leaderboard': {
        this._send(session, {
          type: 'leaderboard',
          entries: this.statsStore ? this.statsStore.getLeaderboard(15) : [],
          myStats: this.statsStore ? this.statsStore.getPlayerStats(session.token) : null,
        });
        break;
      }
      case 'list_public_rooms': {
        this._send(session, {
          type: 'public_rooms',
          rooms: this._getPublicRoomSummaries(),
        });
        break;
      }
      case 'create_room': {
        if (this.rooms.size >= MAX_ROOMS) {
          this._send(session, { type: 'error', message: 'Server room limit reached. Try joining an existing room.' });
          return;
        }
        if (!this._checkRoomCreationRate(session)) {
          this._send(session, { type: 'error', message: 'Creating rooms too fast. Please wait a minute.' });
          return;
        }
        this._leaveCurrentRoom(session);
        this._removeFromQueue(session.token);
        const room = this._createRoom(session, msg.settings || {}, 'friends');
        this._broadcastRoomState(room, null, true);
        this._broadcastPublicRooms();
        break;
      }
      case 'create_bot_game': {
        if (this.rooms.size >= MAX_ROOMS) {
          this._send(session, { type: 'error', message: 'Server room limit reached.' });
          return;
        }
        if (!this._checkRoomCreationRate(session)) {
          this._send(session, { type: 'error', message: 'Creating rooms too fast. Please wait a minute.' });
          return;
        }
        this._leaveCurrentRoom(session);
        this._removeFromQueue(session.token);
        const botCount = Math.min(5, Math.max(1, Number(msg.botCount) || 3));
        const difficulty = normalizeBotDifficulty(msg.difficulty);
        const room = this._createRoom(
          session,
          {
            ...(msg.settings || {}),
            isPublic: false,
            maxPlayers: botCount + 1,
          },
          'bots'
        );
        for (let i = 0; i < botCount; i++) {
          this._addBotToRoom(room, difficulty);
        }
        this._startRoomGame(room, true);
        break;
      }
      case 'join_room': {
        this._removeFromQueue(session.token);
        const code = String(msg.roomId || '').trim().toUpperCase();
        const room = this.rooms.get(code);
        if (!room) {
          this._send(session, { type: 'error', message: `Room "${code}" was not found.` });
          return;
        }
        room.lastActivityAt = Date.now();

        let existingSeat = room.seats.find((s) => s.token === session.token);
        let reclaimedFromBot = false;
        if (!existingSeat) {
          existingSeat = this._reclaimFormerBotSeat(room, session, true);
          reclaimedFromBot = Boolean(existingSeat);
        }
        if (existingSeat) {
          if (session.roomId && session.roomId !== room.id) {
            this._leaveCurrentRoom(session);
          }
          existingSeat.connected = true;
          existingSeat.name = session.name;
          existingSeat.avatar = session.avatar;
          if (existingSeat.disconnectTimer) {
            clearTimeout(existingSeat.disconnectTimer);
            existingSeat.disconnectTimer = null;
          }
          if (room.game) {
            const gp = room.game.players.find((p) => p.id === existingSeat.id);
            if (gp) {
              gp.name = session.name;
              gp.avatar = session.avatar;
            }
          }
          session.roomId = room.id;
          this._sendRoomStateToSession(session, room, existingSeat.id, false, null, true);
          if (reclaimedFromBot) {
            this._addSystemChat(room, `🔄 ${existingSeat.name} reconnected and reclaimed their seat!`);
          }
          this._broadcastRoomState(room);
          return;
        }

        const existingSpec = room.spectators.find((sp) => sp.token === session.token);
        if (existingSpec) {
          if (session.roomId && session.roomId !== room.id) {
            this._leaveCurrentRoom(session);
          }
          existingSpec.connected = true;
          existingSpec.name = session.name;
          existingSpec.avatar = session.avatar;
          session.roomId = room.id;
          this._sendRoomStateToSession(session, room, existingSpec.id, true, null, true);
          this._broadcastRoomState(room);
          return;
        }

        // Join as spectator if game already started or room is full
        if (room.status !== 'waiting' || room.seats.length >= room.settings.maxPlayers) {
          if (room.spectators.length >= 12) {
            this._send(session, { type: 'error', message: 'That room and its spectator gallery are full.' });
            return;
          }
          this._leaveCurrentRoom(session);
          const spec = {
            id: `spec_${crypto.randomUUID().slice(0, 8)}`,
            token: session.token,
            name: session.name,
            avatar: session.avatar,
            connected: true,
          };
          room.spectators.push(spec);
          session.roomId = room.id;
          this._addSystemChat(room, `👀 ${spec.name} joined as a spectator.`);
          this._sendRoomStateToSession(session, room, spec.id, true, null, true);
          this._broadcastRoomState(room);
          return;
        }

        this._leaveCurrentRoom(session);
        const seat = this._makeHumanSeat(session);
        room.seats.push(seat);
        session.roomId = room.id;
        this._addSystemChat(room, `${seat.name} joined the room.`);
        this._sendRoomStateToSession(session, room, seat.id, false, null, true);
        this._broadcastRoomState(room);
        this._broadcastPublicRooms();
        break;
      }
      case 'join_seat': {
        const room = session.roomId ? this.rooms.get(session.roomId) : null;
        if (!room) return;
        const specIdx = room.spectators.findIndex((sp) => sp.token === session.token);
        if (specIdx === -1) return;

        if (room.status === 'playing' && room.game) {
          const botSeat =
            room.seats.find((s) => s.isBot && (s.formerToken || (!s.token && s.name.endsWith(' (Bot)')))) ||
            room.seats.find((s) => s.isBot);
          if (!botSeat) {
            this._send(session, { type: 'error', message: 'No Robot seats available to take over right now.' });
            return;
          }
          room.spectators.splice(specIdx, 1);
          const oldName = botSeat.name;
          botSeat.isBot = false;
          botSeat.token = session.token;
          botSeat.formerToken = null;
          botSeat.name = session.name;
          botSeat.avatar = session.avatar;
          botSeat.connected = true;
          const gp = room.game.players.find((p) => p.id === botSeat.id);
          if (gp) {
            gp.isBot = false;
            gp.name = session.name;
            gp.avatar = session.avatar;
          }
          this._addSystemChat(room, `🔄 ${session.name} took over ${oldName}'s seat!`);
          const current = uno.getCurrentPlayer(room.game);
          if (current && current.id === botSeat.id) {
            this._scheduleNextAutomation(room);
          }
          this._sendRoomStateToSession(session, room, botSeat.id, false, null, true);
          this._broadcastRoomState(room);
          break;
        }

        if (room.seats.length >= room.settings.maxPlayers) {
          this._send(session, { type: 'error', message: 'No open player seats right now.' });
          return;
        }
        room.spectators.splice(specIdx, 1);
        const seat = this._makeHumanSeat(session);
        room.seats.push(seat);
        this._addSystemChat(room, `${seat.name} took a seat at the table!`);
        this._broadcastRoomState(room);
        break;
      }
      case 'leave_room': {
        this._leaveCurrentRoom(session);
        this._send(session, { type: 'left_room' });
        this._broadcastPublicRooms();
        break;
      }
      case 'join_matchmaking': {
        this._leaveCurrentRoom(session);
        this._removeFromQueue(session.token);
        const preferredSize = ['2', '3', '4', '5', '6', 2, 3, 4, 5, 6].includes(msg.preferredSize)
          ? Number(msg.preferredSize)
          : 'any';
        this.matchQueue.push({
          token: session.token,
          preferredSize,
          joinedAt: Date.now(),
        });
        this._send(session, {
          type: 'matchmaking_status',
          inQueue: true,
          preferredSize,
          queueCount: this.matchQueue.length,
        });
        this._tryMatchmaking();
        break;
      }
      case 'leave_matchmaking': {
        this._removeFromQueue(session.token);
        this._send(session, { type: 'matchmaking_status', inQueue: false });
        break;
      }
      case 'fill_matchmaking_with_bots': {
        if (this.rooms.size >= MAX_ROOMS) {
          this._send(session, { type: 'error', message: 'Server room limit reached. Please try again shortly.' });
          return;
        }
        const entry = this.matchQueue.find((q) => q.token === session.token);
        if (!entry) return;
        this._removeFromQueue(session.token);
        const targetCount = entry.preferredSize === 'any' ? 4 : entry.preferredSize;
        const room = this._createRoom(
          session,
          {
            isPublic: false,
            maxPlayers: targetCount,
            turnTimeSec: 25,
          },
          'random'
        );
        while (room.seats.length < targetCount) {
          this._addBotToRoom(room, 'smart');
        }
        this._addSystemChat(room, 'Quick Match filled remaining seats with Robots!');
        this._startRoomGame(room, true);
        break;
      }
      case 'add_bot': {
        const room = this._requireHostRoom(session);
        if (!room || room.status !== 'waiting') return;
        if (room.seats.length >= room.settings.maxPlayers) {
          this._send(session, { type: 'error', message: 'Room is already full.' });
          return;
        }
        const difficulty = normalizeBotDifficulty(msg.difficulty);
        const bot = this._addBotToRoom(room, difficulty);
        this._addSystemChat(room, `${bot.name} joined the table.`);
        this._broadcastRoomState(room);
        this._broadcastPublicRooms();
        break;
      }
      case 'remove_seat': {
        const room = this._requireHostRoom(session);
        if (!room || room.status !== 'waiting') return;
        const targetId = msg.playerId;
        if (targetId === room.hostId) return;
        const target = room.seats.find((s) => s.id === targetId);
        if (!target) return;
        this._removeSeatFromRoom(room, targetId);
        if (!target.isBot && target.token) {
          const targetSession = this.sessions.get(target.token);
          if (targetSession) {
            targetSession.roomId = null;
            this._send(targetSession, { type: 'kicked', message: 'You were removed by the host.' });
          }
        }
        this._broadcastRoomState(room);
        this._broadcastPublicRooms();
        break;
      }
      case 'update_settings': {
        const room = this._requireHostRoom(session);
        if (!room || room.status !== 'waiting') return;
        const s = msg.settings || {};
        if (s.maxPlayers !== undefined) {
          room.settings.maxPlayers = Math.min(6, Math.max(room.seats.length, Math.max(2, Number(s.maxPlayers) || 4)));
        }
        if (s.startingHandSize !== undefined) {
          room.settings.startingHandSize = Math.min(10, Math.max(5, Number(s.startingHandSize) || 7));
        }
        if (s.stacking !== undefined) room.settings.stacking = Boolean(s.stacking);
        if (s.challengeWild4 !== undefined) room.settings.challengeWild4 = Boolean(s.challengeWild4);
        if (s.sevenZero !== undefined) room.settings.sevenZero = Boolean(s.sevenZero);
        if (s.jumpIn !== undefined) room.settings.jumpIn = Boolean(s.jumpIn);
        if (s.drawUntilPlayable !== undefined) room.settings.drawUntilPlayable = Boolean(s.drawUntilPlayable);
        if (s.isPublic !== undefined) room.settings.isPublic = Boolean(s.isPublic);
        if (s.targetScore !== undefined && [0, 200, 500].includes(Number(s.targetScore))) {
          room.settings.targetScore = Number(s.targetScore);
        }
        if (s.turnTimeSec !== undefined && [0, 15, 25, 35].includes(Number(s.turnTimeSec))) {
          room.settings.turnTimeSec = Number(s.turnTimeSec);
        }
        room.lastActivityAt = Date.now();
        this._broadcastRoomState(room);
        this._broadcastPublicRooms();
        break;
      }
      case 'start_game': {
        const room = this._requireHostRoom(session);
        if (!room || room.status !== 'waiting') return;
        if (room.seats.length < 2) {
          this._send(session, { type: 'error', message: 'Need at least 2 players (or add a Robot) to start.' });
          return;
        }
        this._startRoomGame(room);
        this._broadcastPublicRooms();
        break;
      }
      case 'rematch': {
        const room = session.roomId ? this.rooms.get(session.roomId) : null;
        if (!room || room.status !== 'finished') return;
        if (room.seats.length < 2) {
          this._send(session, { type: 'error', message: 'Need at least 2 players for a rematch.' });
          return;
        }
        if (room.mode === 'random') {
          const seat = room.seats.find((s) => s.token === session.token);
          if (!seat) return;
          if (!room.rematchVotes) room.rematchVotes = new Set();
          const alreadyVoted = room.rematchVotes.has(seat.id);
          if (!alreadyVoted) {
            room.rematchVotes.add(seat.id);
          }
          const humanSeats = room.seats.filter((s) => !s.isBot && s.connected);
          const readyCount = humanSeats.filter((s) => room.rematchVotes.has(s.id)).length;
          const allReady = humanSeats.length > 0 && readyCount === humanSeats.length;
          if (!allReady) {
            if (!alreadyVoted) {
              this._addSystemChat(room, `🔄 ${seat.name} wants a rematch (${readyCount}/${humanSeats.length} ready).`);
              this._broadcastRoomState(room);
            }
            return;
          }
        } else {
          if (!this._requireHostRoom(session)) return;
        }
        if (room.matchWinnerId) {
          for (const s of room.seats) s.score = 0;
          room.matchWinnerId = null;
        }
        room.rematchVotes = new Set();
        this._startRoomGame(room);
        break;
      }
      case 'play_card': {
        const ctx = this._getPlayerGameContext(session);
        if (!ctx) return;
        const { room, seat } = ctx;
        const res = uno.playCard(room.game, seat.id, msg.cardId, msg.chosenColor || null, Date.now(), {
          swapTargetId: msg.swapTargetId || null,
        });
        if (!res.ok) {
          this._send(session, { type: 'error', message: res.error });
          return;
        }
        this._handleEngineEvents(room, res.events);
        this._afterGameMutation(room, res.penalizedForNoUno ? 'uno_penalty' : 'play');
        break;
      }
      case 'jump_in': {
        const ctx = this._getPlayerGameContext(session);
        if (!ctx) return;
        const { room, seat } = ctx;
        const res = uno.jumpInCard(room.game, seat.id, msg.cardId, Date.now(), {
          swapTargetId: msg.swapTargetId || null,
        });
        if (!res.ok) {
          this._send(session, { type: 'error', message: res.error });
          return;
        }
        this._addSystemChat(room, `⚡ ${seat.name} jumped in!`);
        this._handleEngineEvents(room, res.events);
        this._afterGameMutation(room, 'play');
        break;
      }
      case 'challenge_wild4': {
        const ctx = this._getPlayerGameContext(session);
        if (!ctx) return;
        const { room, seat } = ctx;
        const res = uno.challengeWild4(room.game, seat.id);
        if (!res.ok) {
          this._send(session, { type: 'error', message: res.error });
          return;
        }
        if (res.wonChallenge && this.statsStore) {
          this.statsStore.recordBluffCatch(session.token);
        }
        this._addSystemChat(room, res.text);
        this._afterGameMutation(room, res.wonChallenge ? 'uno' : 'uno_penalty');
        break;
      }
      case 'draw_card': {
        const ctx = this._getPlayerGameContext(session);
        if (!ctx) return;
        const { room, seat } = ctx;
        const res = uno.drawCard(room.game, seat.id);
        if (!res.ok) {
          this._send(session, { type: 'error', message: res.error });
          return;
        }
        this._afterGameMutation(room, 'draw');
        break;
      }
      case 'pass_turn': {
        const ctx = this._getPlayerGameContext(session);
        if (!ctx) return;
        const { room, seat } = ctx;
        const res = uno.passTurn(room.game, seat.id);
        if (!res.ok) {
          this._send(session, { type: 'error', message: res.error });
          return;
        }
        this._afterGameMutation(room, 'pass');
        break;
      }
      case 'say_uno': {
        const ctx = this._getPlayerGameContext(session);
        if (!ctx) return;
        const { room, seat } = ctx;
        const res = uno.sayUno(room.game, seat.id);
        if (!res.ok) {
          this._send(session, { type: 'error', message: res.error });
          return;
        }
        this._addSystemChat(room, `${seat.name} shouted UNO!`);
        this._syncUnoTimers(room);
        this._broadcastRoomState(room, 'uno');
        break;
      }
      case 'catch_uno': {
        const ctx = this._getPlayerGameContext(session);
        if (!ctx) return;
        const { room, seat } = ctx;
        const targetId = msg.targetPlayerId;
        if (targetId === seat.id) return;
        const res = uno.applyUnoPenalty(room.game, targetId, seat.name);
        if (!res.ok) {
          this._send(session, { type: 'error', message: res.error });
          return;
        }
        if (this.statsStore) {
          this.statsStore.recordUnoCatch(session.token);
        }
        this._addSystemChat(room, res.text);
        this._syncUnoTimers(room);
        this._broadcastRoomState(room, 'uno_penalty');
        break;
      }
      case 'send_chat': {
        const room = session.roomId ? this.rooms.get(session.roomId) : null;
        if (!room) return;
        const now = Date.now();
        if (now - session.lastChatAt < 350) return;
        session.lastChatAt = now;
        room.lastActivityAt = now;
        const text = sanitizeChat(msg.text);
        if (!text) return;
        const chatEntry = {
          id: crypto.randomUUID(),
          kind: 'user',
          senderId: this._viewerIdForSession(room, session),
          senderName: session.name,
          avatar: session.avatar,
          text,
          at: now,
        };
        room.chat.push(chatEntry);
        if (room.chat.length > 80) room.chat.shift();
        this._broadcastToRoom(room, { type: 'chat_message', message: chatEntry });
        break;
      }
      case 'send_reaction': {
        const room = session.roomId ? this.rooms.get(session.roomId) : null;
        if (!room) return;
        const allowed = ['🔥', '😂', '😱', '👏', '💀', '⚡', '❤️', '😎'];
        const emoji = allowed.includes(msg.emoji) ? msg.emoji : null;
        if (!emoji) return;
        room.lastActivityAt = Date.now();
        const senderId = this._viewerIdForSession(room, session);
        this._broadcastToRoom(room, {
          type: 'reaction',
          senderId,
          senderName: session.name,
          emoji,
        });
        break;
      }
      default:
        break;
    }
  }

  _viewerIdForSession(room, session) {
    const seat = room.seats.find((s) => s.token === session.token);
    if (seat) return seat.id;
    const spec = room.spectators.find((sp) => sp.token === session.token);
    return spec ? spec.id : session.token;
  }

  _makeHumanSeat(session) {
    return {
      id: `p_${crypto.randomUUID().slice(0, 8)}`,
      token: session.token,
      name: session.name,
      avatar: session.avatar,
      isBot: false,
      connected: true,
      wins: 0,
      score: 0,
      disconnectTimer: null,
    };
  }

  _createRoom(hostSession, rawSettings = {}, mode = 'friends') {
    let id = generateRoomId();
    while (this.rooms.has(id)) id = generateRoomId();

    const hostSeat = this._makeHumanSeat(hostSession);
    const now = Date.now();
    const room = {
      id,
      mode,
      hostId: hostSeat.id,
      status: 'waiting',
      settings: {
        maxPlayers: Math.min(6, Math.max(2, Number(rawSettings.maxPlayers) || 4)),
        startingHandSize: Math.min(10, Math.max(5, Number(rawSettings.startingHandSize) || 7)),
        stacking: rawSettings.stacking !== undefined ? Boolean(rawSettings.stacking) : true,
        challengeWild4: rawSettings.challengeWild4 !== undefined ? Boolean(rawSettings.challengeWild4) : true,
        sevenZero: Boolean(rawSettings.sevenZero),
        jumpIn: Boolean(rawSettings.jumpIn),
        drawUntilPlayable: Boolean(rawSettings.drawUntilPlayable),
        targetScore: [0, 200, 500].includes(Number(rawSettings.targetScore))
          ? Number(rawSettings.targetScore)
          : 500,
        isPublic: Boolean(rawSettings.isPublic),
        turnTimeSec: [0, 15, 25, 35].includes(Number(rawSettings.turnTimeSec))
          ? Number(rawSettings.turnTimeSec)
          : 25,
      },
      seats: [hostSeat],
      spectators: [],
      rematchVotes: new Set(),
      matchWinnerId: null,
      game: null,
      chat: [],
      botTimer: null,
      turnTimer: null,
      turnDeadlineAt: null,
      unoTimers: new Map(),
      createdAt: now,
      lastActivityAt: now,
    };

    this.rooms.set(id, room);
    hostSession.roomId = id;
    if (mode === 'friends') {
      this._addSystemChat(room, `${hostSeat.name} created room ${id}.`);
    }
    return room;
  }

  _addBotToRoom(room, difficulty = 'smart') {
    const usedNames = new Set(room.seats.map((s) => s.name));
    const baseName = BOT_NAMES.find((n) => !usedNames.has(n)) || `Robot-${room.seats.length + 1}`;
    const bot = {
      id: `bot_${crypto.randomUUID().slice(0, 8)}`,
      token: null,
      name: baseName,
      avatar: BOT_AVATARS[room.seats.length % BOT_AVATARS.length],
      isBot: true,
      difficulty,
      connected: true,
      wins: 0,
      score: 0,
    };
    room.seats.push(bot);
    return bot;
  }

  _removeSeatFromRoom(room, seatId) {
    const idx = room.seats.findIndex((s) => s.id === seatId);
    if (idx === -1) return;
    const [removed] = room.seats.splice(idx, 1);
    if (room.rematchVotes) room.rematchVotes.delete(seatId);
    if (removed.disconnectTimer) clearTimeout(removed.disconnectTimer);

    if (room.seats.filter((s) => !s.isBot).length === 0) {
      this._destroyRoom(room.id);
      return;
    }
    if (room.hostId === seatId) {
      const nextHuman = room.seats.find((s) => !s.isBot);
      if (nextHuman) {
        room.hostId = nextHuman.id;
        this._addSystemChat(room, `${nextHuman.name} is now the room host.`);
      }
    }
    this._addSystemChat(room, `${removed.name} left the room.`);
  }

  _leaveCurrentRoom(session) {
    if (!session.roomId) return;
    const room = this.rooms.get(session.roomId);
    session.roomId = null;
    if (!room) return;

    const specIdx = room.spectators.findIndex((sp) => sp.token === session.token);
    if (specIdx !== -1) {
      const [spec] = room.spectators.splice(specIdx, 1);
      this._addSystemChat(room, `${spec.name} stopped spectating.`);
      this._broadcastRoomState(room);
      return;
    }

    const seat = room.seats.find((s) => s.token === session.token);
    if (!seat) return;
    if (room.rematchVotes) room.rematchVotes.delete(seat.id);

    if (room.status === 'playing' && room.game) {
      const remainingHumans = room.seats.filter((s) => !s.isBot && s.id !== seat.id);
      if (remainingHumans.length === 0) {
        this._destroyRoom(room.id);
        return;
      }
      seat.isBot = true;
      seat.difficulty = 'smart';
      seat.name = `${seat.name} (Bot)`;
      seat.token = null;
      const gp = room.game.players.find((p) => p.id === seat.id);
      if (gp) {
        gp.isBot = true;
        gp.difficulty = 'smart';
        gp.name = seat.name;
      }
      if (room.hostId === seat.id) {
        room.hostId = remainingHumans[0].id;
        this._addSystemChat(room, `${remainingHumans[0].name} is now the room host.`);
      }
      this._addSystemChat(room, `${seat.name} took over the seat.`);
      this._broadcastRoomState(room);
      const cur = uno.getCurrentPlayer(room.game);
      if (cur && cur.id === seat.id) {
        this._scheduleNextAutomation(room);
      }
    } else {
      this._removeSeatFromRoom(room, seat.id);
      if (this.rooms.has(room.id)) {
        this._broadcastRoomState(room);
      }
    }
  }

  _destroyRoom(roomId) {
    const room = this.rooms.get(roomId);
    if (!room) return;
    this._clearAllTimers(room);
    for (const seat of room.seats) {
      if (seat.disconnectTimer) clearTimeout(seat.disconnectTimer);
      for (const t of [seat.token, seat.formerToken]) {
        if (!t) continue;
        const s = this.sessions.get(t);
        if (s && s.roomId === roomId) s.roomId = null;
      }
    }
    for (const sp of room.spectators) {
      const s = this.sessions.get(sp.token);
      if (s && s.roomId === roomId) s.roomId = null;
    }
    this.rooms.delete(roomId);
  }

  _requireHostRoom(session) {
    if (!session.roomId) return null;
    const room = this.rooms.get(session.roomId);
    if (!room) return null;
    const seat = room.seats.find((s) => s.token === session.token);
    if (!seat || room.hostId !== seat.id) {
      this._send(session, { type: 'error', message: 'Only the room host can do that.' });
      return null;
    }
    return room;
  }

  _getPlayerGameContext(session) {
    if (!session.roomId) return null;
    const room = this.rooms.get(session.roomId);
    if (!room || room.status !== 'playing' || !room.game) return null;
    const seat = room.seats.find((s) => s.token === session.token);
    if (!seat) return null;
    room.lastActivityAt = Date.now();
    return { room, seat };
  }

  _startRoomGame(room, includeChat = false) {
    this._clearAllTimers(room);
    room.status = 'playing';
    room.rematchVotes = new Set();
    room.lastActivityAt = Date.now();
    room.game = uno.createGame(room.seats, {
      startingHandSize: room.settings.startingHandSize,
      stacking: room.settings.stacking,
      challengeWild4: room.settings.challengeWild4,
      sevenZero: room.settings.sevenZero,
      jumpIn: room.settings.jumpIn,
      drawUntilPlayable: room.settings.drawUntilPlayable,
      unoGraceMs: 5000,
    });
    this._addSystemChat(room, 'Round started! Good luck!');
    this._afterGameMutation(room, 'start', includeChat);
  }

  _handleEngineEvents(room, events = []) {
    for (const ev of events) {
      if (ev.type === 'uno_safe') {
        this._addSystemChat(room, `${ev.playerName} shouted UNO!`);
      } else if (ev.type === 'uno_penalty') {
        this._addSystemChat(room, ev.text);
      } else if (ev.type === 'win') {
        const seat = room.seats.find((s) => s.id === ev.winnerId);
        const winRow = room.game.roundScores && room.game.roundScores.find((r) => r.isWinner);
        const pts = winRow ? winRow.handPoints : 0;
        if (seat) {
          seat.wins += 1;
          seat.score = (seat.score || 0) + pts;
          if (room.settings.targetScore > 0 && seat.score >= room.settings.targetScore) {
            room.matchWinnerId = seat.id;
          }
        }
        if (this.statsStore && room.game.roundScores) {
          this.statsStore.recordRoundResult(room.game.roundScores, room.seats);
        }
        room.status = 'finished';
        this._addSystemChat(
          room,
          room.matchWinnerId
            ? `👑 ${ev.winnerName} won the round (+${pts} pts) and became Match Champion!`
            : `🏆 ${ev.winnerName} won the round (+${pts} pts)!`
        );
      }
    }
  }

  _afterGameMutation(room, soundCue = null, includeChat = false) {
    if (!room.game) return;
    if (room.game.winnerId) {
      room.status = 'finished';
      this._clearAllTimers(room);
      this._broadcastRoomState(room, 'win', includeChat);
      return;
    }

    this._syncUnoTimers(room);
    this._scheduleNextAutomation(room);
    this._broadcastRoomState(room, soundCue, includeChat);
  }

  _clearUnoTimers(room) {
    for (const t of room.unoTimers.values()) clearTimeout(t);
    room.unoTimers.clear();
  }

  _clearAllTimers(room) {
    if (room.botTimer) {
      clearTimeout(room.botTimer);
      room.botTimer = null;
    }
    if (room.turnTimer) {
      clearTimeout(room.turnTimer);
      room.turnTimer = null;
    }
    room.turnDeadlineAt = null;
    this._clearUnoTimers(room);
  }

  _syncUnoTimers(room) {
    this._clearUnoTimers(room);
    if (!room.game || room.game.winnerId) return;

    const now = Date.now();
    for (const player of room.game.players) {
      if (player.unoVulnerable && player.unoDeadlineAt) {
        const delay = Math.max(50, player.unoDeadlineAt - now);
        const timer = setTimeout(() => {
          room.unoTimers.delete(player.id);
          if (!this.rooms.has(room.id) || !room.game || room.game.winnerId) return;
          const penalties = uno.checkExpiredUnoPenalties(room.game, Date.now());
          if (penalties.length > 0) {
            for (const p of penalties) {
              this._addSystemChat(room, p.text);
            }
            this._broadcastRoomState(room, 'uno_penalty');
          }
        }, delay);
        timer.unref();
        room.unoTimers.set(player.id, timer);
      }
    }
  }

  _scheduleNextAutomation(room) {
    if (room.botTimer) {
      clearTimeout(room.botTimer);
      room.botTimer = null;
    }
    if (room.turnTimer) {
      clearTimeout(room.turnTimer);
      room.turnTimer = null;
    }
    room.turnDeadlineAt = null;

    if (!room.game || room.game.winnerId || room.status !== 'playing') return;

    const current = uno.getCurrentPlayer(room.game);
    if (!current) return;

    if (current.isBot) {
      const delay = room.game.drawnCardId ? 750 : 1250 + Math.floor(Math.random() * 400);
      room.botTimer = setTimeout(() => {
        room.botTimer = null;
        this._executeBotTurn(room, current.id);
      }, delay);
      room.botTimer.unref();
    } else if (room.settings.turnTimeSec > 0) {
      const ms = room.settings.turnTimeSec * 1000;
      room.turnDeadlineAt = Date.now() + ms;
      room.turnTimer = setTimeout(() => {
        room.turnTimer = null;
        this._executeTurnTimeout(room, current.id);
      }, ms);
      room.turnTimer.unref();
    }
  }

  _executeBotTurn(room, botId) {
    if (!this.rooms.has(room.id) || !room.game || room.game.winnerId) return;
    const current = uno.getCurrentPlayer(room.game);
    if (!current || current.id !== botId) return;

    const move = uno.chooseBotMove(room.game, botId);
    if (!move) return;

    if (move.action === 'challenge_wild4') {
      const res = uno.challengeWild4(room.game, botId);
      if (res.ok) {
        this._addSystemChat(room, res.text);
        this._afterGameMutation(room, res.wonChallenge ? 'uno' : 'uno_penalty');
      }
    } else if (move.action === 'play') {
      if (move.shouldSayUno) {
        uno.sayUno(room.game, botId);
      }
      const res = uno.playCard(room.game, botId, move.cardId, move.chosenColor, Date.now(), {
        swapTargetId: move.swapTargetId || null,
      });
      if (res.ok) {
        this._handleEngineEvents(room, res.events);
        this._afterGameMutation(room, res.penalizedForNoUno ? 'uno_penalty' : 'play');
      }
    } else if (move.action === 'draw') {
      const res = uno.drawCard(room.game, botId);
      if (res.ok) {
        this._afterGameMutation(room, 'draw');
      }
    } else if (move.action === 'pass') {
      const res = uno.passTurn(room.game, botId);
      if (res.ok) {
        this._afterGameMutation(room, 'pass');
      }
    }
  }

  _executeTurnTimeout(room, playerId) {
    if (!this.rooms.has(room.id) || !room.game || room.game.winnerId) return;
    const current = uno.getCurrentPlayer(room.game);
    if (!current || current.id !== playerId) return;

    if (room.game.drawnCardId) {
      uno.passTurn(room.game, playerId);
      this._addSystemChat(room, `${current.name} timed out and passed.`);
      this._afterGameMutation(room, 'pass');
    } else {
      const res = uno.drawCard(room.game, playerId);
      if (res.ok && res.canPlayDrawn) {
        uno.passTurn(room.game, playerId);
      }
      this._addSystemChat(room, `${current.name} timed out and drew a card.`);
      this._afterGameMutation(room, 'draw');
    }
  }

  _removeFromQueue(token) {
    const idx = this.matchQueue.findIndex((q) => q.token === token);
    if (idx !== -1) this.matchQueue.splice(idx, 1);
  }

  _tryMatchmaking() {
    this.matchQueue = this.matchQueue.filter((q) => {
      const s = this.sessions.get(q.token);
      return s && s.connected && !s.roomId;
    });

    for (const size of [6, 5, 4, 3, 2]) {
      const candidates = this.matchQueue.filter(
        (q) => q.preferredSize === size || q.preferredSize === 'any'
      );
      const exactOnly = this.matchQueue.filter((q) => q.preferredSize === size);
      if (exactOnly.length >= size || (size === 2 && candidates.length >= 2)) {
        const picked = (exactOnly.length >= size ? exactOnly : candidates).slice(0, size);
        this._launchMatchedRoom(picked);
        return this._tryMatchmaking();
      }
    }
  }

  _launchMatchedRoom(entries) {
    if (this.rooms.size >= MAX_ROOMS) return;
    const sessions = entries
      .map((e) => this.sessions.get(e.token))
      .filter((s) => s && s.connected);
    if (sessions.length < 2) return;

    for (const e of entries) this._removeFromQueue(e.token);

    const [host, ...others] = sessions;
    const room = this._createRoom(
      host,
      {
        isPublic: false,
        maxPlayers: sessions.length,
        turnTimeSec: 25,
      },
      'random'
    );
    for (const s of others) {
      const seat = this._makeHumanSeat(s);
      room.seats.push(seat);
      s.roomId = room.id;
    }
    this._addSystemChat(room, 'Random Match found! Starting game...');
    this._startRoomGame(room, true);
  }

  _addSystemChat(room, text) {
    const entry = {
      id: crypto.randomUUID(),
      kind: 'system',
      text,
      at: Date.now(),
    };
    room.chat.push(entry);
    if (room.chat.length > 80) room.chat.shift();
    this._broadcastToRoom(room, { type: 'chat_message', message: entry });
  }

  _broadcastToRoom(room, payload) {
    for (const seat of room.seats) {
      if (seat.isBot || !seat.token) continue;
      const session = this.sessions.get(seat.token);
      if (session && session.connected) {
        this._send(session, payload);
      }
    }
    for (const spec of room.spectators) {
      const session = this.sessions.get(spec.token);
      if (session && session.connected) {
        this._send(session, payload);
      }
    }
  }

  _buildRoomPayload(room, viewerSeatId, isSpectator, soundCue, includeChat = false) {
    const roomPayload = {
      id: room.id,
      mode: room.mode || 'friends',
      hostId: room.hostId,
      mySeatId: viewerSeatId,
      isSpectator,
      status: room.status,
      settings: room.settings,
      matchWinnerId: room.matchWinnerId,
      rematchVotes: Array.from(room.rematchVotes || []),
      turnDeadlineAt: room.turnDeadlineAt,
      seats: room.seats.map((s) => ({
        id: s.id,
        name: s.name,
        avatar: s.avatar,
        isBot: s.isBot,
        difficulty: s.difficulty,
        connected: s.connected,
        wins: s.wins,
        score: s.score || 0,
      })),
      spectators: room.spectators.map((sp) => ({
        id: sp.id,
        name: sp.name,
        avatar: sp.avatar,
      })),
      game: room.game ? uno.serializeGameForPlayer(room.game, viewerSeatId) : null,
    };
    if (includeChat) {
      roomPayload.chat = room.chat.slice(-50);
    }
    return {
      type: 'room_state',
      soundCue,
      room: roomPayload,
    };
  }

  _sendRoomStateToSession(session, room, viewerSeatId, isSpectator, soundCue = null, includeChat = false) {
    this._send(session, this._buildRoomPayload(room, viewerSeatId, isSpectator, soundCue, includeChat));
  }

  _broadcastRoomState(room, soundCue = null, includeChat = false) {
    for (const seat of room.seats) {
      if (seat.isBot || !seat.token) continue;
      const session = this.sessions.get(seat.token);
      if (!session || !session.connected) continue;
      this._send(session, this._buildRoomPayload(room, seat.id, false, soundCue, includeChat));
    }
    for (const spec of room.spectators) {
      const session = this.sessions.get(spec.token);
      if (!session || !session.connected) continue;
      this._send(session, this._buildRoomPayload(room, spec.id, true, soundCue, includeChat));
    }
  }

  _getPublicRoomSummaries() {
    const list = [];
    for (const room of this.rooms.values()) {
      if (room.settings.isPublic && room.status === 'waiting') {
        const host = room.seats.find((s) => s.id === room.hostId);
        list.push({
          id: room.id,
          hostName: host ? host.name : 'Host',
          playerCount: room.seats.length,
          maxPlayers: room.settings.maxPlayers,
          stacking: room.settings.stacking,
          sevenZero: room.settings.sevenZero,
          jumpIn: room.settings.jumpIn,
        });
      }
    }
    return list;
  }

  _broadcastPublicRooms() {
    const rooms = this._getPublicRoomSummaries();
    for (const session of this.sessions.values()) {
      if (session.connected && !session.roomId) {
        this._send(session, { type: 'public_rooms', rooms });
      }
    }
  }
}

module.exports = { RoomManager };
