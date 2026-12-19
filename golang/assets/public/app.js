'use strict';

(function () {
  const TOKEN_KEY = 'uno_arena_token';
  const NAME_KEY = 'uno_arena_name';
  const AVATAR_KEY = 'uno_arena_avatar';
  const THEME_KEY = 'uno_arena_theme';
  const CARDBACK_KEY = 'uno_arena_cardback';

  const state = {
    ws: null,
    connected: false,
    offlineMode: false,
    offlineGame: null,
    offlineRoom: null,
    offlineBotTimer: null,
    offlineUnoTimers: [],
    token: localStorage.getItem(TOKEN_KEY) || '',
    profile: {
      name: localStorage.getItem(NAME_KEY) || `Player${Math.floor(100 + Math.random() * 900)}`,
      avatar: localStorage.getItem(AVATAR_KEY) || '🦊',
    },
    room: null,
    publicRooms: [],
    pendingWildCardId: null,
    pendingSwapCardId: null,
    matchmakingInterval: null,
    matchmakingStart: 0,
    unreadChat: 0,
    chatDrawerOpen: false,
    historyOpen: false,
    myStats: null,
    pendingRoomFromUrl: new URLSearchParams(window.location.search).get('room') || '',
    prevGame: null,
    discardTrail: [],
    knownHandIds: new Set(),
    lastPlayedCardRect: null,
    sortMode: 'none',
    pingMs: null,
    pingInterval: null,
    qrOpen: false,
    confettiRaf: null,
    dealTimers: [],
  };

  const $ = (id) => document.getElementById(id);

  // Views
  const views = {
    home: $('view-home'),
    lobby: $('view-lobby'),
    game: $('view-game'),
  };

  function showView(name) {
    for (const [k, el] of Object.entries(views)) {
      el.classList.toggle('active', k === name);
    }
  }

  function showToast(message, kind = 'info') {
    const container = $('toast-container');
    const toast = document.createElement('div');
    toast.className = `toast ${kind}`;
    toast.textContent = message;
    container.appendChild(toast);
    setTimeout(() => {
      toast.remove();
    }, 3400);
  }

  function updateMuteIcons() {
    const muted = window.soundEngine.isMuted();
    const icon = muted ? '🔇' : '🔊';
    for (const id of ['btn-mute-home', 'btn-mute-lobby', 'btn-mute-game']) {
      const btn = $(id);
      if (btn) btn.textContent = icon;
    }
  }

  function applyTheme(themeName) {
    const labels = {
      'theme-emerald': 'Emerald Felt',
      'theme-obsidian': 'Midnight Slate',
      'theme-crimson': 'Royal Velvet',
    };
    const valid = Object.keys(labels);
    const theme = valid.includes(themeName) ? themeName : 'theme-emerald';
    document.body.classList.remove(...valid);
    document.body.classList.add(theme);
    localStorage.setItem(THEME_KEY, theme);
    const labelEl = $('theme-label');
    if (labelEl) labelEl.textContent = labels[theme];
    document.querySelectorAll('#theme-menu button[data-theme]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.theme === theme);
    });
  }

  function applyCardBack(styleName) {
    const valid = ['cardback-classic', 'cardback-gold', 'cardback-neon'];
    const style = valid.includes(styleName) ? styleName : 'cardback-classic';
    document.body.classList.remove(...valid);
    document.body.classList.add(style);
    localStorage.setItem(CARDBACK_KEY, style);
    const sel = $('select-cardback');
    if (sel) sel.value = style;
  }

  function haptic(pattern) {
    if (navigator && typeof navigator.vibrate === 'function') {
      try {
        navigator.vibrate(pattern);
      } catch {
        // Ignore unsupported environments
      }
    }
  }

  function clearPingTimer() {
    if (state.pingInterval) {
      clearInterval(state.pingInterval);
      state.pingInterval = null;
    }
  }

  function updateConnLabel(text) {
    const label = $('conn-status').querySelector('.label');
    if (label) label.textContent = text;
  }

  // ---------- WebSocket Connection ----------
  function connect() {
    clearPingTimer();
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${proto}//${window.location.host}/ws`;
    const ws = new WebSocket(wsUrl);
    state.ws = ws;

    const pill = $('conn-status');
    pill.classList.remove('online', 'offline');
    updateConnLabel('Connecting...');

    ws.addEventListener('open', () => {
      state.connected = true;
      pill.classList.add('online');
      pill.classList.remove('offline');
      updateConnLabel('Connected');
      const reconn = $('reconnect-banner');
      if (reconn) reconn.hidden = true;
      send('hello', {
        token: state.token || undefined,
        name: state.profile.name,
        avatar: state.profile.avatar,
      });
      send('ping', { ts: Date.now() });
      clearPingTimer();
      state.pingInterval = setInterval(() => {
        if (state.connected) send('ping', { ts: Date.now() });
      }, 10000);
    });

    ws.addEventListener('message', (ev) => {
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (msg.type === 'pong') {
        const rtt = Math.max(1, Date.now() - Number(msg.ts || Date.now()));
        state.pingMs = rtt;
        if (state.connected) updateConnLabel(`Connected (${rtt}ms)`);
        return;
      }
      handleServerMessage(msg);
    });

    ws.addEventListener('close', () => {
      clearPingTimer();
      state.connected = false;
      pill.classList.remove('online');
      pill.classList.add('offline');
      updateConnLabel('Reconnecting...');
      const reconn = $('reconnect-banner');
      if (reconn && state.room && !state.offlineMode) {
        reconn.hidden = false;
      }
      setTimeout(connect, 1800);
    });
  }

  function send(type, payload = {}) {
    if (state.offlineMode) {
      handleOfflineAction(type, payload);
      return true;
    }
    if (!state.ws || state.ws.readyState !== 1) {
      showToast('Connecting to server, please wait...', 'error');
      return false;
    }
    state.ws.send(JSON.stringify({ type, ...payload }));
    return true;
  }

  function handleServerMessage(msg) {
    switch (msg.type) {
      case 'welcome': {
        state.token = msg.token;
        localStorage.setItem(TOKEN_KEY, state.token);
        if ($('sync-code-display')) {
          $('sync-code-display').value = state.token || '';
        }
        if (msg.profile) {
          state.profile = msg.profile;
          localStorage.setItem(NAME_KEY, state.profile.name);
          localStorage.setItem(AVATAR_KEY, state.profile.avatar);
          syncProfileUI();
        }
        if (msg.myStats !== undefined) {
          state.myStats = msg.myStats;
        }
        if (msg.restored !== undefined) {
          if (msg.restored) {
            showToast('Stats & profile restored from Sync Code!', 'success');
          } else {
            showToast('Sync Code applied (no prior stats on this server yet).', 'info');
          }
          if (!$('modal-leaderboard').hidden) {
            send('get_leaderboard');
          }
        }
        state.publicRooms = msg.publicRooms || [];
        renderPublicRooms();
        if (state.pendingRoomFromUrl && !state.room) {
          const code = state.pendingRoomFromUrl.trim().toUpperCase();
          state.pendingRoomFromUrl = '';
          if (code) {
            $('input-join-code').value = code;
            send('join_room', { roomId: code });
          }
        }
        break;
      }
      case 'profile_updated': {
        state.profile = msg.profile;
        localStorage.setItem(NAME_KEY, state.profile.name);
        localStorage.setItem(AVATAR_KEY, state.profile.avatar);
        syncProfileUI();
        showToast('Profile saved!', 'success');
        break;
      }
      case 'public_rooms': {
        state.publicRooms = msg.rooms || [];
        renderPublicRooms();
        break;
      }
      case 'leaderboard': {
        renderLeaderboardModal(msg.entries || [], msg.myStats || null);
        break;
      }
      case 'matchmaking_status': {
        if (msg.inQueue) {
          openMatchmakingModal(msg.preferredSize);
        } else {
          closeMatchmakingModal();
        }
        break;
      }
      case 'room_state': {
        closeMatchmakingModal();
        const prevRoom = state.room;
        const prevStatus = prevRoom ? prevRoom.status : null;
        if (msg.room.chat === undefined && prevRoom && prevRoom.id === msg.room.id) {
          msg.room.chat = prevRoom.chat || [];
        }
        state.room = msg.room;
        if (state.room.status === 'waiting') {
          clearDealTimers();
          state.prevGame = null;
          state.discardTrail = [];
          state.knownHandIds = new Set();
          $('modal-winner').hidden = true;
          showView('lobby');
          renderLobby();
        } else {
          if (prevStatus !== 'playing' && state.room.status === 'playing') {
            clearDealTimers();
            state.prevGame = null;
            state.discardTrail = [];
            state.knownHandIds = new Set();
          }
          if (msg.soundCue) {
            const top = state.room.game && state.room.game.topCard;
            let cue = msg.soundCue;
            if (cue === 'play' && top) {
              if (top.value === 'skip') cue = 'skip';
              else if (top.value === 'reverse') cue = 'reverse';
              else if (top.color === 'wild') cue = 'wild';
            }
            window.soundEngine.playCue(cue);
            if (cue === 'uno_penalty') haptic([40, 40]);
          }
          showView('game');
          renderGame(prevStatus);
        }
        break;
      }
      case 'left_room':
      case 'kicked': {
        clearDealTimers();
        clearOfflineTimers();
        state.offlineMode = false;
        state.offlineGame = null;
        state.offlineRoom = null;
        state.room = null;
        state.prevGame = null;
        state.discardTrail = [];
        state.knownHandIds = new Set();
        state.historyOpen = false;
        state.qrOpen = false;
        $('turn-history-popover').hidden = true;
        $('modal-winner').hidden = true;
        $('modal-color-picker').hidden = true;
        $('modal-swap-picker').hidden = true;
        showView('home');
        if (state.connected) send('list_public_rooms');
        if (msg.type === 'kicked') {
          showToast(msg.message || 'You were removed from the room.', 'error');
        }
        break;
      }
      case 'chat_message': {
        if (!state.room) break;
        state.room.chat = state.room.chat || [];
        if (!state.room.chat.some((c) => c.id === msg.message.id)) {
          state.room.chat.push(msg.message);
        }
        renderChatLists();
        if (msg.message.kind === 'user' && msg.message.senderId !== state.room.mySeatId) {
          window.soundEngine.playCue('chat');
          if (state.room.status !== 'waiting' && window.innerWidth <= 980 && !state.chatDrawerOpen) {
            state.unreadChat += 1;
            updateUnreadBadge();
          }
        }
        break;
      }
      case 'reaction': {
        showFloatingReaction(msg.senderId, msg.emoji);
        break;
      }
      case 'error': {
        showToast(msg.message || 'Action failed.', 'error');
        break;
      }
      default:
        break;
    }
  }

  // ---------- Profile & Home ----------
  function syncProfileUI() {
    $('input-player-name').value = state.profile.name;
    $('btn-cycle-avatar').textContent = state.profile.avatar;
    const choices = $('avatar-choices');
    if (choices) {
      choices.querySelectorAll('button[data-avatar]').forEach((btn) => {
        btn.classList.toggle('selected', btn.dataset.avatar === state.profile.avatar);
      });
    }
  }

  function saveProfile() {
    const name = $('input-player-name').value.trim() || state.profile.name;
    state.profile.name = name.slice(0, 20);
    localStorage.setItem(NAME_KEY, state.profile.name);
    localStorage.setItem(AVATAR_KEY, state.profile.avatar);
    if (state.connected) {
      send('update_profile', { name: state.profile.name, avatar: state.profile.avatar });
    }
  }

  function renderPublicRooms() {
    const container = $('public-rooms-list');
    container.textContent = '';
    if (!state.publicRooms.length) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.textContent = 'No public rooms waiting right now. Create a Public room or start a Random Match!';
      container.appendChild(empty);
      return;
    }

    for (const r of state.publicRooms) {
      const item = document.createElement('div');
      item.className = 'public-room-item';

      const left = document.createElement('div');
      const title = document.createElement('strong');
      title.textContent = `${r.hostName}'s Table`;
      const meta = document.createElement('div');
      meta.className = 'muted';
      meta.textContent = `ID: ${r.id} • ${r.playerCount}/${r.maxPlayers} players • ${r.stacking ? 'Stack On' : 'Classic'}`;
      left.appendChild(title);
      left.appendChild(meta);

      const btn = document.createElement('button');
      btn.className = 'btn btn-primary';
      btn.textContent = 'Join';
      btn.addEventListener('click', () => {
        saveProfileSilent();
        send('join_room', { roomId: r.id });
      });

      item.appendChild(left);
      item.appendChild(btn);
      container.appendChild(item);
    }
  }

  function saveProfileSilent() {
    const raw = $('input-player-name').value.trim();
    if (raw && raw !== state.profile.name) {
      state.profile.name = raw.slice(0, 20);
      localStorage.setItem(NAME_KEY, state.profile.name);
      if (state.connected) {
        send('update_profile', { name: state.profile.name, avatar: state.profile.avatar });
      }
    }
  }

  function renderLeaderboardModal(entries, myStats) {
    $('modal-leaderboard').hidden = false;
    if (myStats) state.myStats = myStats;
    const stats = myStats || state.myStats;
    const summaryEl = $('my-stats-summary');
    summaryEl.hidden = false;
    if (stats) {
      summaryEl.textContent =
        `Your Stats: ${stats.wins}W / ${stats.games_played}G • ` +
        `🔥 Streak ${stats.current_streak || 0} (Best ${stats.best_streak || 0}) • ` +
        `💥 Max Stack +${stats.biggest_stack || 0} • ${stats.total_points} Pts`;
    } else {
      summaryEl.textContent = 'Play a round to record your stats on the leaderboard!';
    }
    const syncEl = $('sync-code-display');
    if (syncEl) {
      syncEl.value = state.token || '';
    }
    const badgesEl = $('my-badges-row');
    if (badgesEl) {
      const badgeCatalog = {
        first_win: '🏆 First Victory',
        hot_streak: '🔥 Hot Streak',
        stack_survivor: '💥 Stack Master',
        quick_catch: '👀 UNO Shark',
        bluff_buster: '🕵️ Bluff Buster',
        comeback_kid: '🚀 Comeback Kid',
      };
      const unlocked = (stats && Array.isArray(stats.badges) ? stats.badges : []).filter((id) => badgeCatalog[id]);
      badgesEl.textContent = '';
      badgesEl.hidden = unlocked.length === 0;
      for (const id of unlocked) {
        const chip = document.createElement('span');
        chip.className = 'badge-pill';
        chip.textContent = badgeCatalog[id];
        badgesEl.appendChild(chip);
      }
    }

    const listEl = $('leaderboard-list');
    listEl.textContent = '';
    if (!entries.length) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.textContent = 'No completed games yet. Be the first on the board!';
      listEl.appendChild(empty);
      return;
    }

    entries.forEach((e, idx) => {
      const row = document.createElement('div');
      row.className = `score-row ${idx === 0 ? 'winner' : ''}`;
      const left = document.createElement('div');
      const streakBadge = (e.best_streak || 0) >= 2 ? ` 🔥${e.best_streak}` : '';
      left.textContent = `#${idx + 1} ${e.avatar} ${e.name}${streakBadge}`;
      const right = document.createElement('strong');
      right.textContent = `${e.wins}W / ${e.games_played}G • ${e.total_points} pts`;
      row.appendChild(left);
      row.appendChild(right);
      listEl.appendChild(row);
    });
  }

  // ---------- Offline Solo Practice (Powered by UnoEngine) ----------
  function clearOfflineTimers() {
    if (state.offlineBotTimer) {
      clearTimeout(state.offlineBotTimer);
      state.offlineBotTimer = null;
    }
    for (const id of state.offlineUnoTimers) clearTimeout(id);
    state.offlineUnoTimers = [];
  }

  function getBotCustomSettings() {
    const stackEl = $('bot-set-stacking');
    const chalEl = $('bot-set-challenge');
    const szEl = $('bot-set-sevenzero');
    const jumpEl = $('bot-set-jumpin');
    const drawEl = $('bot-set-drawuntil');
    const targetEl = $('bot-set-target');
    return {
      stacking: stackEl ? stackEl.checked : true,
      challengeWild4: chalEl ? chalEl.checked : true,
      sevenZero: szEl ? szEl.checked : false,
      jumpIn: jumpEl ? jumpEl.checked : false,
      drawUntilPlayable: drawEl ? drawEl.checked : false,
      targetScore: targetEl ? Number(targetEl.value) : 500,
    };
  }

  function startOfflineBotGame(botCount, difficulty, customSettings = null) {
    if (!window.UnoEngine) {
      showToast('Offline engine unavailable.', 'error');
      return;
    }
    clearOfflineTimers();
    state.offlineMode = true;
    const rules = customSettings || getBotCustomSettings();
    const botNames = ['NovaBot', 'PixelBot', 'EchoBot', 'BlazeBot', 'VortexBot'];
    const botAvatars = ['🤖', '🦾', '👾', '🛸', '🧠'];
    const seats = [
      {
        id: 'local_me',
        name: state.profile.name,
        avatar: state.profile.avatar,
        isBot: false,
        connected: true,
        wins: 0,
        score: 0,
      },
    ];
    for (let i = 0; i < botCount; i++) {
      seats.push({
        id: `local_bot_${i + 1}`,
        name: botNames[i],
        avatar: botAvatars[i],
        isBot: true,
        difficulty,
        connected: true,
        wins: 0,
        score: 0,
      });
    }

    state.offlineRoom = {
      id: 'OFFLINE',
      mode: 'bots',
      hostId: 'local_me',
      mySeatId: 'local_me',
      isSpectator: false,
      status: 'playing',
      settings: {
        maxPlayers: seats.length,
        startingHandSize: 7,
        stacking: rules.stacking,
        challengeWild4: rules.challengeWild4,
        sevenZero: rules.sevenZero,
        jumpIn: rules.jumpIn,
        drawUntilPlayable: rules.drawUntilPlayable,
        targetScore: rules.targetScore,
        isPublic: false,
        turnTimeSec: 0,
      },
      matchWinnerId: null,
      seats,
      spectators: [],
      chat: [
        { id: 'off_1', kind: 'system', text: 'Offline Solo Practice started (no internet needed)!', at: Date.now() },
      ],
    };
    state.offlineGame = window.UnoEngine.createGame(seats, {
      startingHandSize: 7,
      stacking: rules.stacking,
      challengeWild4: rules.challengeWild4,
      sevenZero: rules.sevenZero,
      jumpIn: rules.jumpIn,
      drawUntilPlayable: rules.drawUntilPlayable,
      unoGraceMs: 5000,
    });
    emitOfflineState('start');
  }

  function addOfflineChat(text) {
    if (!state.offlineRoom) return;
    state.offlineRoom.chat.push({ id: `oc_${Date.now()}_${Math.random()}`, kind: 'system', text, at: Date.now() });
    if (state.offlineRoom.chat.length > 50) state.offlineRoom.chat.shift();
  }

  function emitOfflineState(soundCue = null) {
    if (!state.offlineMode || !state.offlineRoom || !state.offlineGame) return;
    const uno = window.UnoEngine;
    if (state.offlineGame.winnerId) {
      state.offlineRoom.status = 'finished';
      clearOfflineTimers();
      const winRow = state.offlineGame.roundScores && state.offlineGame.roundScores.find((r) => r.isWinner);
      const seat = state.offlineRoom.seats.find((s) => s.id === state.offlineGame.winnerId);
      if (seat && winRow && !seat._countedRound) {
        seat._countedRound = true;
        seat.wins += 1;
        seat.score += winRow.handPoints;
        if (seat.score >= state.offlineRoom.settings.targetScore) {
          state.offlineRoom.matchWinnerId = seat.id;
        }
      }
      soundCue = 'win';
    } else {
      scheduleOfflineTimers();
    }

    handleServerMessage({
      type: 'room_state',
      soundCue,
      room: {
        ...state.offlineRoom,
        game: uno.serializeGameForPlayer(state.offlineGame, 'local_me'),
      },
    });
  }

  function scheduleOfflineTimers() {
    clearOfflineTimers();
    const uno = window.UnoEngine;
    const game = state.offlineGame;
    if (!game || game.winnerId) return;

    const now = Date.now();
    for (const p of game.players) {
      if (p.unoVulnerable && p.unoDeadlineAt) {
        const delay = Math.max(50, p.unoDeadlineAt - now);
        const t = setTimeout(() => {
          if (!state.offlineMode || !state.offlineGame || state.offlineGame.winnerId) return;
          const penalties = uno.checkExpiredUnoPenalties(state.offlineGame, Date.now());
          if (penalties.length > 0) {
            penalties.forEach((pen) => addOfflineChat(pen.text));
            emitOfflineState('uno_penalty');
          }
        }, delay);
        state.offlineUnoTimers.push(t);
      }
    }

    const current = uno.getCurrentPlayer(game);
    if (current && current.isBot) {
      const delay = game.drawnCardId ? 750 : 1250 + Math.floor(Math.random() * 400);
      state.offlineBotTimer = setTimeout(() => {
        if (!state.offlineMode || !state.offlineGame || state.offlineGame.winnerId) return;
        const move = uno.chooseBotMove(state.offlineGame, current.id);
        if (!move) return;
        if (move.action === 'challenge_wild4') {
          const res = uno.challengeWild4(state.offlineGame, current.id);
          if (res.ok) {
            addOfflineChat(res.text);
            emitOfflineState(res.wonChallenge ? 'uno' : 'uno_penalty');
          }
        } else if (move.action === 'play') {
          if (move.shouldSayUno) uno.sayUno(state.offlineGame, current.id);
          const res = uno.playCard(state.offlineGame, current.id, move.cardId, move.chosenColor, Date.now(), {
            swapTargetId: move.swapTargetId || null,
          });
          if (res.ok) emitOfflineState(res.penalizedForNoUno ? 'uno_penalty' : 'play');
        } else if (move.action === 'draw') {
          const res = uno.drawCard(state.offlineGame, current.id);
          if (res.ok) emitOfflineState('draw');
        } else if (move.action === 'pass') {
          const res = uno.passTurn(state.offlineGame, current.id);
          if (res.ok) emitOfflineState('pass');
        }
      }, delay);
    }
  }

  function handleOfflineAction(type, payload = {}) {
    const uno = window.UnoEngine;
    const game = state.offlineGame;
    switch (type) {
      case 'leave_room':
        handleServerMessage({ type: 'left_room' });
        break;
      case 'rematch':
        if (state.offlineRoom.matchWinnerId) {
          state.offlineRoom.seats.forEach((s) => { s.score = 0; });
          state.offlineRoom.matchWinnerId = null;
        }
        state.offlineRoom.seats.forEach((s) => { s._countedRound = false; });
        state.offlineRoom.status = 'playing';
        state.offlineGame = uno.createGame(state.offlineRoom.seats, {
          ...state.offlineRoom.settings,
          unoGraceMs: 5000,
        });
        emitOfflineState('start');
        break;
      case 'play_card': {
        const res = uno.playCard(game, 'local_me', payload.cardId, payload.chosenColor || null, Date.now(), {
          swapTargetId: payload.swapTargetId || null,
        });
        if (!res.ok) return showToast(res.error, 'error');
        emitOfflineState(res.penalizedForNoUno ? 'uno_penalty' : 'play');
        break;
      }
      case 'jump_in': {
        const res = uno.jumpInCard(game, 'local_me', payload.cardId, Date.now(), {
          swapTargetId: payload.swapTargetId || null,
        });
        if (!res.ok) return showToast(res.error, 'error');
        emitOfflineState(res.penalizedForNoUno ? 'uno_penalty' : 'play');
        break;
      }
      case 'draw_card': {
        const res = uno.drawCard(game, 'local_me');
        if (!res.ok) return showToast(res.error, 'error');
        emitOfflineState('draw');
        break;
      }
      case 'pass_turn': {
        const res = uno.passTurn(game, 'local_me');
        if (!res.ok) return showToast(res.error, 'error');
        emitOfflineState('pass');
        break;
      }
      case 'say_uno': {
        const res = uno.sayUno(game, 'local_me');
        if (!res.ok) return showToast(res.error, 'error');
        addOfflineChat(`${state.profile.name} shouted UNO!`);
        emitOfflineState('uno');
        break;
      }
      case 'catch_uno': {
        const res = uno.applyUnoPenalty(game, payload.targetPlayerId, state.profile.name);
        if (!res.ok) return showToast(res.error, 'error');
        addOfflineChat(res.text);
        emitOfflineState('uno_penalty');
        break;
      }
      case 'challenge_wild4': {
        const res = uno.challengeWild4(game, 'local_me');
        if (!res.ok) return showToast(res.error, 'error');
        addOfflineChat(res.text);
        emitOfflineState(res.wonChallenge ? 'uno' : 'uno_penalty');
        break;
      }
      case 'send_chat': {
        const text = String(payload.text || '').trim().slice(0, 300);
        if (!text) return;
        handleServerMessage({
          type: 'chat_message',
          message: {
            id: `c_${Date.now()}`,
            kind: 'user',
            senderId: 'local_me',
            senderName: state.profile.name,
            avatar: state.profile.avatar,
            text,
            at: Date.now(),
          },
        });
        break;
      }
      case 'send_reaction':
        showFloatingReaction('local_me', payload.emoji);
        break;
      default:
        break;
    }
  }

  // ---------- Matchmaking Modal ----------
  function openMatchmakingModal(preferredSize) {
    const modal = $('modal-matchmaking');
    modal.hidden = false;
    $('matchmaking-desc').textContent =
      preferredSize === 'any'
        ? 'Looking for 2–6 players online...'
        : `Looking for a ${preferredSize}-player table...`;
    state.matchmakingStart = Date.now();
    $('matchmaking-elapsed').textContent = '0s';
    if (state.matchmakingInterval) clearInterval(state.matchmakingInterval);
    state.matchmakingInterval = setInterval(() => {
      const secs = Math.floor((Date.now() - state.matchmakingStart) / 1000);
      $('matchmaking-elapsed').textContent = `${secs}s`;
    }, 500);
  }

  function closeMatchmakingModal() {
    $('modal-matchmaking').hidden = true;
    if (state.matchmakingInterval) {
      clearInterval(state.matchmakingInterval);
      state.matchmakingInterval = null;
    }
  }

  // ---------- Lobby Rendering ----------
  function renderLobby() {
    const room = state.room;
    if (!room) return;
    const isHost = room.hostId === room.mySeatId;

    $('lobby-room-id').textContent = room.id;
    $('lobby-status-text').textContent = `${room.seats.length} / ${room.settings.maxPlayers} seats filled`;
    $('host-bot-controls').hidden = !isHost || room.seats.length >= room.settings.maxPlayers;

    const qrBox = $('lobby-qr-box');
    if (qrBox) {
      qrBox.hidden = !state.qrOpen;
      if (state.qrOpen && window.UnoQR) {
        const joinUrl = `${window.location.origin}/?room=${room.id}`;
        $('lobby-qr-svg').innerHTML = window.UnoQR.toSVG(joinUrl, 132);
        $('lobby-qr-url').textContent = joinUrl;
      }
    }

    const seatsEl = $('lobby-seats');
    seatsEl.textContent = '';
    for (let i = 0; i < room.settings.maxPlayers; i++) {
      const seat = room.seats[i];
      const card = document.createElement('div');
      card.className = seat ? 'seat-card' : 'seat-card empty';

      if (seat) {
        const info = document.createElement('div');
        info.className = 'seat-info';

        const av = document.createElement('div');
        av.className = 'seat-avatar';
        av.textContent = seat.avatar;

        const details = document.createElement('div');
        const nameEl = document.createElement('strong');
        nameEl.textContent = seat.name + (seat.id === room.mySeatId ? ' (You)' : '');

        const badges = document.createElement('div');
        badges.className = 'seat-badges';
        if (seat.id === room.hostId) {
          const t = document.createElement('span');
          t.className = 'tag host';
          t.textContent = 'Host';
          badges.appendChild(t);
        }
        if (seat.isBot) {
          const t = document.createElement('span');
          t.className = 'tag bot';
          t.textContent = `Robot (${seat.difficulty})`;
          badges.appendChild(t);
        }
        if (seat.wins > 0) {
          const t = document.createElement('span');
          t.className = 'tag';
          t.textContent = `🏆 ${seat.wins}`;
          badges.appendChild(t);
        }

        details.appendChild(nameEl);
        details.appendChild(badges);
        info.appendChild(av);
        info.appendChild(details);
        card.appendChild(info);

        if (isHost && seat.id !== room.hostId) {
          const kickBtn = document.createElement('button');
          kickBtn.className = 'btn-mini';
          kickBtn.textContent = seat.isBot ? 'Remove' : 'Kick';
          kickBtn.addEventListener('click', () => send('remove_seat', { playerId: seat.id }));
          card.appendChild(kickBtn);
        }
      } else {
        const info = document.createElement('div');
        info.className = 'seat-info';
        const av = document.createElement('div');
        av.className = 'seat-avatar';
        av.textContent = '➕';
        const txt = document.createElement('span');
        txt.className = 'muted';
        txt.textContent = 'Open Seat — Invite a friend or add a Robot';
        info.appendChild(av);
        info.appendChild(txt);
        card.appendChild(info);
      }

      seatsEl.appendChild(card);
    }

    // Settings
    const maxSel = $('lobby-set-max');
    const handSel = $('lobby-set-hand');
    const timerSel = $('lobby-set-timer');
    const targetSel = $('lobby-set-target');
    const stackCb = $('lobby-set-stacking');
    const challengeCb = $('lobby-set-challenge');
    const sevenZeroCb = $('lobby-set-sevenzero');
    const jumpInCb = $('lobby-set-jumpin');
    const drawUntilCb = $('lobby-set-drawuntil');
    const pubCb = $('lobby-set-public');

    maxSel.value = String(room.settings.maxPlayers);
    handSel.value = String(room.settings.startingHandSize);
    timerSel.value = String(room.settings.turnTimeSec);
    targetSel.value = String(room.settings.targetScore ?? 500);
    stackCb.checked = Boolean(room.settings.stacking);
    challengeCb.checked = room.settings.challengeWild4 !== undefined ? Boolean(room.settings.challengeWild4) : true;
    sevenZeroCb.checked = Boolean(room.settings.sevenZero);
    jumpInCb.checked = Boolean(room.settings.jumpIn);
    if (drawUntilCb) drawUntilCb.checked = Boolean(room.settings.drawUntilPlayable);
    pubCb.checked = Boolean(room.settings.isPublic);

    for (const el of [maxSel, handSel, timerSel, targetSel, stackCb, challengeCb, sevenZeroCb, jumpInCb, drawUntilCb, pubCb]) {
      if (el) el.disabled = !isHost;
    }

    const startBtn = $('btn-start-game');
    startBtn.hidden = !isHost;
    startBtn.disabled = room.seats.length < 2;
    $('non-host-wait-msg').hidden = isHost;

    renderChatLists();
  }

  // ---------- Card Rendering ----------
  function cardSymbol(value) {
    switch (value) {
      case 'skip':
        return '⊘';
      case 'reverse':
        return '⇄';
      case 'draw2':
        return '+2';
      case 'wild':
        return 'W';
      case 'wild4':
        return '+4';
      default:
        return value;
    }
  }

  function createCardElement(card, opts = {}) {
    const el = document.createElement('div');
    el.className = `uno-card color-${card.color}`;
    if (opts.playable) el.classList.add('playable');
    if (opts.dimmed) el.classList.add('dimmed');

    const oval = document.createElement('div');
    oval.className = 'card-oval';
    el.appendChild(oval);

    const sym = cardSymbol(card.value);
    const tl = document.createElement('span');
    tl.className = 'card-corner tl';
    tl.textContent = sym;

    const br = document.createElement('span');
    br.className = 'card-corner br';
    br.textContent = sym;

    const center = document.createElement('div');
    center.className = 'card-center';
    if (card.value === 'wild') {
      const wheel = document.createElement('div');
      wheel.className = 'wild-wheel';
      center.appendChild(wheel);
    } else if (card.value === 'wild4') {
      const pips = document.createElement('div');
      pips.className = 'wild4-pips';
      for (let i = 0; i < 4; i++) pips.appendChild(document.createElement('span'));
      center.appendChild(pips);
    } else {
      if (sym.length >= 2) center.classList.add('small-text');
      center.textContent = sym;
    }

    el.appendChild(tl);
    el.appendChild(center);
    el.appendChild(br);

    if (opts.onClick) {
      el.addEventListener('click', opts.onClick);
      el.setAttribute('role', 'button');
      el.setAttribute('tabindex', '0');
    }

    return el;
  }

  function createBackCardElement() {
    const el = document.createElement('div');
    el.className = 'uno-card card-back';
    const oval = document.createElement('div');
    oval.className = 'card-oval';
    const logo = document.createElement('span');
    logo.className = 'card-logo';
    logo.textContent = 'UNO';
    el.appendChild(oval);
    el.appendChild(logo);
    return el;
  }

  // ---------- Tabletop Animations & FX ----------
  function animateFlyingCard(cardOrBack, fromRect, toRect, opts = {}) {
    if (!fromRect || !toRect || !fromRect.width || !toRect.width) return;
    const fxLayer = $('fx-layer');
    if (!fxLayer) return;

    const el = cardOrBack ? createCardElement(cardOrBack) : createBackCardElement();
    el.classList.add('flying-card');
    fxLayer.appendChild(el);

    const halfW = (el.offsetWidth || 72) / 2;
    const halfH = (el.offsetHeight || 108) / 2;
    const startX = fromRect.left + fromRect.width / 2 - halfW;
    const startY = fromRect.top + fromRect.height / 2 - halfH;
    const endX = toRect.left + toRect.width / 2 - halfW;
    const endY = toRect.top + toRect.height / 2 - halfH;
    const startScale = opts.startScale ?? 0.72;
    const endScale = opts.endScale ?? 1;
    const startRot = opts.startRot ?? -8;
    const endRot = opts.endRot ?? 0;
    const arcLift = opts.arcLift ?? 38;
    const midScaleLift = opts.midScaleLift ?? 0.12;
    const midX = (startX + endX) / 2;
    const midY = (opts.directArc ? (startY + endY) / 2 : Math.min(startY, endY)) - arcLift;

    const anim = el.animate(
      [
        {
          transform: `translate(${startX}px, ${startY}px) scale(${startScale}) rotate(${startRot}deg)`,
          opacity: 0.98,
        },
        {
          transform: `translate(${midX}px, ${midY}px) scale(${(startScale + endScale) / 2 + midScaleLift}) rotate(${(startRot + endRot) / 2}deg)`,
          opacity: 1,
          offset: 0.52,
        },
        {
          transform: `translate(${endX}px, ${endY}px) scale(${endScale}) rotate(${endRot}deg)`,
          opacity: 1,
        },
      ],
      {
        duration: opts.duration || 580,
        easing: 'cubic-bezier(0.22, 0.85, 0.3, 1)',
        fill: 'forwards',
      }
    );

    anim.onfinish = () => el.remove();
    setTimeout(() => el.remove(), (opts.duration || 580) + 140);
  }

  function formatShortCard(card) {
    if (!card) return '';
    const map = { skip: '⊘ Skip', reverse: '⇄ Reverse', draw2: '+2', wild: 'Wild', wild4: 'Wild +4' };
    const val = map[card.value] || card.value;
    if (card.color === 'wild') return val;
    return `${card.color.charAt(0).toUpperCase() + card.color.slice(1)} ${val}`;
  }

  function animateUsedCardFromOpponent(card, actorName, fromRect, toRect) {
    if (!fromRect || !toRect || !fromRect.width || !toRect.width) return;
    const fxLayer = $('fx-layer');
    if (!fxLayer) return;

    const wrap = document.createElement('div');
    wrap.className = 'flying-card-wrap';

    const label = document.createElement('div');
    label.className = 'flying-used-label';
    label.textContent = `${actorName} used`;

    const el = createCardElement(card);
    wrap.appendChild(label);
    wrap.appendChild(el);
    fxLayer.appendChild(wrap);

    const halfW = (wrap.offsetWidth || 72) / 2;
    const labelH = (label.offsetHeight || 22) + 5;
    const cardHalfH = (el.offsetHeight || 108) / 2;
    const startX = fromRect.left + fromRect.width / 2 - halfW;
    const startY = fromRect.top + fromRect.height / 2 - labelH - cardHalfH;
    const endX = toRect.left + toRect.width / 2 - halfW;
    const endY = toRect.top + toRect.height / 2 - labelH - cardHalfH;
    const midX = startX + (endX - startX) * 0.32;
    const midY = startY + (endY - startY) * 0.32 - 30;
    const glideX = startX + (endX - startX) * 0.58;
    const glideY = startY + (endY - startY) * 0.58 - 22;

    const anim = wrap.animate(
      [
        {
          transform: `translate(${startX}px, ${startY}px) scale(0.4) rotateY(90deg)`,
          opacity: 0.75,
        },
        {
          transform: `translate(${midX}px, ${midY}px) scale(1.18) rotateY(0deg)`,
          opacity: 1,
          offset: 0.34,
        },
        {
          transform: `translate(${glideX}px, ${glideY}px) scale(1.12) rotateY(0deg)`,
          opacity: 1,
          offset: 0.58,
        },
        {
          transform: `translate(${endX}px, ${endY}px) scale(1) rotateY(0deg)`,
          opacity: 1,
        },
      ],
      {
        duration: 950,
        easing: 'cubic-bezier(0.22, 0.85, 0.3, 1)',
        fill: 'forwards',
      }
    );

    anim.onfinish = () => wrap.remove();
    setTimeout(() => wrap.remove(), 1100);
  }

  function clearDealTimers() {
    for (const id of state.dealTimers) clearTimeout(id);
    state.dealTimers = [];
  }

  function runCardDistributionAnimation(game, myId, orderedOpponents) {
    clearDealTimers();
    const handEl = $('player-hand');
    const discardEl = $('discard-pile');
    const myCardEls = Array.from(handEl.querySelectorAll('.uno-card'));
    const topCardEl = discardEl.querySelector('.discard-top');

    const oppQueues = orderedOpponents.map((opp) => {
      const oppEl = document.querySelector(`.opponent-card[data-player-id="${CSS.escape(opp.id)}"]`);
      return {
        id: opp.id,
        els: oppEl ? Array.from(oppEl.querySelectorAll('.seat-card-back')) : [],
      };
    });

    for (const el of myCardEls) el.classList.add('card-dealing-wait');
    for (const oq of oppQueues) {
      for (const b of oq.els) b.classList.add('dealing-wait');
    }
    if (topCardEl) topCardEl.style.opacity = '0';

    showTableCallout('DEALING CARDS! 🎴', 'action');

    requestAnimationFrame(() => {
      const drawCardEl = document.querySelector('#btn-draw-pile .uno-card');
      const drawRect = (drawCardEl || $('btn-draw-pile')).getBoundingClientRect();
      const discardRect = discardEl.getBoundingClientRect();
      if (!drawRect.width) {
        // Fallback if layout not visible
        for (const el of myCardEls) el.classList.remove('card-dealing-wait');
        for (const oq of oppQueues) for (const b of oq.els) b.classList.remove('dealing-wait');
        if (topCardEl) topCardEl.style.opacity = '';
        return;
      }

      const dealQueue = [];
      const maxRounds = Math.max(myCardEls.length, ...oppQueues.map((o) => o.els.length));
      for (let r = 0; r < maxRounds; r++) {
        if (r < myCardEls.length) {
          dealQueue.push({ isMe: true, targetEl: myCardEls[r] });
        }
        for (const oq of oppQueues) {
          if (r < oq.els.length) {
            dealQueue.push({ isMe: false, targetEl: oq.els[r] });
          }
        }
      }

      // Count down the visible draw stack as each card peels off the top
      const totalDealtAllPlayers = game.players.reduce((s, p) => s + p.cardCount, 0);
      const totalBeforeDeal = game.drawPileCount + totalDealtAllPlayers + 1;
      const pileCountEl = $('draw-pile-count');
      if (pileCountEl) pileCountEl.textContent = String(totalBeforeDeal);

      const stepMs = Math.max(65, Math.min(95, Math.floor(2000 / Math.max(1, dealQueue.length))));

      dealQueue.forEach((item, idx) => {
        const delay = idx * stepMs;
        const t1 = setTimeout(() => {
          const freshDrawRect = (drawCardEl || $('btn-draw-pile')).getBoundingClientRect();
          const destRect = item.targetEl.getBoundingClientRect();
          if (drawCardEl) {
            drawCardEl.animate(
              [
                { transform: 'translate(0, 0)' },
                { transform: 'translate(-2px, -3px)' },
                { transform: 'translate(0, 0)' },
              ],
              { duration: 110, easing: 'ease-out' }
            );
          }
          if (pileCountEl) {
            const remaining = Math.max(
              game.drawPileCount + 1,
              Math.round(totalBeforeDeal - ((idx + 1) / dealQueue.length) * totalDealtAllPlayers)
            );
            pileCountEl.textContent = String(remaining);
          }
          animateFlyingCard(null, freshDrawRect, destRect, {
            duration: 460,
            startScale: 1,
            endScale: item.isMe ? 1 : 0.32,
            startRot: 0,
            endRot: item.isMe ? 0 : (idx % 2 === 0 ? 5 : -5),
            arcLift: 12,
            midScaleLift: 0.03,
            directArc: true,
          });
          if (idx % 2 === 0) window.soundEngine.playCue('draw');
        }, delay);

        const t2 = setTimeout(() => {
          if (item.isMe) {
            item.targetEl.classList.remove('card-dealing-wait');
            item.targetEl.classList.add('card-dealt-reveal');
          } else {
            item.targetEl.classList.remove('dealing-wait');
          }
        }, delay + 410);

        state.dealTimers.push(t1, t2);
      });

      const finishDelay = dealQueue.length * stepMs + 280;
      const tTop = setTimeout(() => {
        const freshDrawRect = (drawCardEl || $('btn-draw-pile')).getBoundingClientRect();
        if (pileCountEl) pileCountEl.textContent = String(game.drawPileCount);
        if (game.topCard) {
          animateFlyingCard(game.topCard, freshDrawRect, discardRect, {
            duration: 520,
            startScale: 1,
            endScale: 1,
            startRot: 0,
            endRot: 0,
            arcLift: 18,
            midScaleLift: 0.08,
            directArc: true,
          });
        }
      }, finishDelay);

      const tRevealTop = setTimeout(() => {
        if (topCardEl) topCardEl.style.opacity = '';
      }, finishDelay + 460);

      state.dealTimers.push(tTop, tRevealTop);
    });
  }

  function triggerColorAura(color) {
    const aura = $('color-aura');
    if (!aura) return;
    aura.className = `color-aura ${color}`;
    void aura.offsetWidth;
    aura.classList.add('pulse');
  }

  function showTableCallout(text, kind = 'action') {
    const el = $('table-callout');
    if (!el) return;
    el.textContent = text;
    el.className = `table-callout ${kind}`;
    void el.offsetWidth;
    el.classList.add('show');
  }

  function sortCards(cards, mode = 'color', playableSet = null, jumpableSet = null) {
    const colorOrder = { red: 0, blue: 1, green: 2, yellow: 3, wild: 4 };
    const valOrder = {
      0: 0, 1: 1, 2: 2, 3: 3, 4: 4, 5: 5, 6: 6, 7: 7, 8: 8, 9: 9,
      skip: 10, reverse: 11, draw2: 12, wild: 13, wild4: 14,
    };
    return cards.slice().sort((a, b) => {
      if (mode === 'playable') {
        const ap = (playableSet && playableSet.has(a.id)) || (jumpableSet && jumpableSet.has(a.id)) ? 0 : 1;
        const bp = (playableSet && playableSet.has(b.id)) || (jumpableSet && jumpableSet.has(b.id)) ? 0 : 1;
        if (ap !== bp) return ap - bp;
      }
      const cd = (colorOrder[a.color] ?? 9) - (colorOrder[b.color] ?? 9);
      if (cd !== 0) return cd;
      return (valOrder[a.value] ?? 99) - (valOrder[b.value] ?? 99);
    });
  }

  function attachCardInteraction(cardEl, card) {
    cardEl.setAttribute('role', 'button');
    cardEl.setAttribute('tabindex', '0');

    let dragging = false;
    let ghost = null;
    let startX = 0;
    let startY = 0;
    let originRect = null;

    cardEl.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      startX = e.clientX;
      startY = e.clientY;
      originRect = cardEl.getBoundingClientRect();
      dragging = false;

      const onMove = (ev) => {
        const dx = ev.clientX - startX;
        const dy = ev.clientY - startY;
        if (!dragging && Math.hypot(dx, dy) > 12) {
          dragging = true;
          cardEl.classList.add('dragging');
          ghost = createCardElement(card);
          ghost.classList.add('drag-ghost-card');
          document.body.appendChild(ghost);
        }
        if (dragging && ghost) {
          const tx = ev.clientX - originRect.width / 2;
          const ty = ev.clientY - originRect.height / 2;
          const tilt = Math.max(-14, Math.min(14, dx * 0.08));
          ghost.style.transform = `translate(${tx}px, ${ty}px) scale(1.08) rotate(${tilt}deg)`;

          const discardRect = $('discard-pile').getBoundingClientRect();
          const inDropZone = ev.clientY < $('player-dock').getBoundingClientRect().top + 10 ||
            (ev.clientX >= discardRect.left - 60 &&
              ev.clientX <= discardRect.right + 60 &&
              ev.clientY >= discardRect.top - 60 &&
              ev.clientY <= discardRect.bottom + 60);
          $('discard-pile').classList.toggle('drop-active', inDropZone);
        }
      };

      const onUp = (ev) => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
        $('discard-pile').classList.remove('drop-active');

        if (dragging) {
          const ghostRect = ghost ? ghost.getBoundingClientRect() : originRect;
          if (ghost) ghost.remove();
          cardEl.classList.remove('dragging');
          const dockTop = $('player-dock').getBoundingClientRect().top;
          if (ev.clientY < dockTop + 12) {
            onCardClicked(card, ghostRect);
          }
        } else {
          onCardClicked(card, originRect);
        }
      };

      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    });

    cardEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        onCardClicked(card, cardEl.getBoundingClientRect());
      }
    });
  }

  function launchConfetti() {
    const canvas = $('confetti-canvas');
    if (!canvas) return;
    if (state.confettiRaf) cancelAnimationFrame(state.confettiRaf);
    const ctx = canvas.getContext('2d');
    canvas.width = window.innerWidth;
    canvas.height = window.innerHeight;
    const colors = ['#ef233c', '#1d7afc', '#16a34a', '#facc15', '#ffffff'];
    const particles = Array.from({ length: 95 }, () => ({
      x: Math.random() * canvas.width,
      y: -20 - Math.random() * 140,
      w: 6 + Math.random() * 6,
      h: 9 + Math.random() * 7,
      vx: (Math.random() - 0.5) * 4.5,
      vy: 2.8 + Math.random() * 4.2,
      rot: Math.random() * Math.PI * 2,
      vr: (Math.random() - 0.5) * 0.2,
      color: colors[Math.floor(Math.random() * colors.length)],
      life: 165 + Math.floor(Math.random() * 55),
    }));

    function frame() {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      let alive = false;
      for (const p of particles) {
        if (p.life <= 0) continue;
        alive = true;
        p.x += p.vx;
        p.y += p.vy;
        p.vy += 0.04;
        p.rot += p.vr;
        p.life -= 1;
        ctx.save();
        ctx.globalAlpha = Math.min(1, p.life / 40);
        ctx.translate(p.x, p.y);
        ctx.rotate(p.rot);
        ctx.fillStyle = p.color;
        ctx.fillRect(-p.w / 2, -p.h / 2, p.w, p.h);
        ctx.restore();
      }
      if (alive) {
        state.confettiRaf = requestAnimationFrame(frame);
      } else {
        ctx.clearRect(0, 0, canvas.width, canvas.height);
      }
    }
    state.confettiRaf = requestAnimationFrame(frame);
  }

  // ---------- Game Rendering ----------
  function renderGame(prevStatus) {
    const room = state.room;
    if (!room || !room.game) return;
    const game = room.game;
    const prevGame = state.prevGame;
    const myId = room.mySeatId;
    const isSpectator = Boolean(room.isSpectator);
    const isMyTurn = !isSpectator && game.currentPlayerId === myId && !game.winnerId;
    if (prevGame) clearDealTimers();

    // Turn sound & haptic alert when turn newly arrives on you
    if (isMyTurn && prevGame && prevGame.currentPlayerId !== myId) {
      window.soundEngine.playCue('turn');
      haptic(20);
    }

    // Capture source rects BEFORE re-rendering opponents if a transition happened
    const drawCardEl = document.querySelector('#btn-draw-pile .uno-card');
    const drawRect = (drawCardEl || $('btn-draw-pile')).getBoundingClientRect();
    const discardRect = $('discard-pile').getBoundingClientRect();
    const handRect = $('player-hand').getBoundingClientRect();

    const prevCardPlayed = Boolean(
      prevGame && prevGame.topCard && game.topCard && prevGame.topCard.id !== game.topCard.id
    );
    let playFromRect = null;
    let playActorId = null;
    let playActorName = '';
    if (prevCardPlayed && game.lastAction && game.lastAction.playerId) {
      playActorId = game.lastAction.playerId;
      const actorObj = game.players.find((p) => p.id === playActorId);
      playActorName = actorObj ? actorObj.name : '';
      if (playActorId === myId) {
        playFromRect = state.lastPlayedCardRect || handRect;
        state.lastPlayedCardRect = null;
      } else {
        const oppEl = document.querySelector(`.opponent-card[data-player-id="${CSS.escape(playActorId)}"]`);
        if (oppEl) {
          const oppCards = oppEl.querySelectorAll('.seat-card-back');
          if (oppCards.length > 0) {
            const pickIdx = Math.floor(oppCards.length / 2);
            playFromRect = oppCards[pickIdx].getBoundingClientRect();
          } else {
            playFromRect = oppEl.getBoundingClientRect();
          }
        }
      }
      state.discardTrail.push(prevGame.topCard);
      if (state.discardTrail.length > 2) state.discardTrail.shift();
    }

    const showRoomId = (room.mode || 'friends') === 'friends';
    $('game-room-pill').hidden = !showRoomId;
    $('game-room-id').textContent = room.id;
    const modePill = $('game-mode-pill');
    modePill.hidden = showRoomId;
    if (!showRoomId) {
      modePill.textContent = state.offlineMode
        ? '📴 Offline Solo'
        : room.mode === 'bots'
        ? '🤖 vs Robots'
        : '🌐 Random Match';
    }
    const actionText = game.lastAction ? game.lastAction.text : '';
    $('game-action-banner').textContent = actionText;
    $('table-status-pill').textContent = actionText;

    // Rotate player order clockwise starting after me (or after player 0 if spectating)
    const myIdx = game.players.findIndex((p) => p.id === myId);
    const anchorIdx = myIdx >= 0 ? myIdx : 0;
    const orderedOpponents = [];
    for (let i = 1; i < game.players.length; i++) {
      orderedOpponents.push(game.players[(anchorIdx + i) % game.players.length]);
    }

    const slotEls = {
      left: $('opponent-left'),
      top: $('opponent-top'),
      right: $('opponent-right'),
    };
    slotEls.left.textContent = '';
    slotEls.top.textContent = '';
    slotEls.right.textContent = '';

    let sideMap = [];
    if (orderedOpponents.length === 1) {
      sideMap = ['top'];
    } else if (orderedOpponents.length === 2) {
      sideMap = ['left', 'right'];
    } else if (orderedOpponents.length === 3) {
      sideMap = ['left', 'top', 'right'];
    } else if (orderedOpponents.length === 4) {
      sideMap = ['left', 'top', 'top', 'right'];
    } else {
      sideMap = ['left', 'top', 'top', 'top', 'right'];
    }
    const topCount = sideMap.filter((s) => s === 'top').length;
    slotEls.top.dataset.oppCount = String(topCount);

    orderedOpponents.forEach((opp, idx) => {
      const targetSlot = slotEls[sideMap[idx] || 'top'];
      const card = document.createElement('div');
      card.className = 'opponent-card';
      card.dataset.playerId = opp.id;
      if (game.currentPlayerId === opp.id && !game.winnerId) {
        card.classList.add('active-turn');
      }

      const head = document.createElement('div');
      head.className = 'opponent-head';

      const av = document.createElement('div');
      av.className = 'opponent-avatar';
      av.textContent = opp.avatar;

      const info = document.createElement('div');
      info.className = 'opponent-info';

      const nameRow = document.createElement('div');
      nameRow.className = 'opponent-name';
      const nameSpan = document.createElement('span');
      nameSpan.textContent = opp.name;
      nameRow.appendChild(nameSpan);
      if (opp.isBot) {
        const botTag = document.createElement('span');
        botTag.className = 'tag bot';
        botTag.textContent = 'BOT';
        nameRow.appendChild(botTag);
      }
      if (opp.cardCount === 1 && opp.saidUno) {
        const unoTag = document.createElement('span');
        unoTag.className = 'uno-safe-badge';
        unoTag.textContent = 'UNO!';
        nameRow.appendChild(unoTag);
      }

      const countTxt = document.createElement('div');
      countTxt.className = 'opponent-count-meta';
      countTxt.textContent = `${opp.cardCount} card${opp.cardCount === 1 ? '' : 's'}`;

      info.appendChild(nameRow);
      info.appendChild(countTxt);
      head.appendChild(av);
      head.appendChild(info);
      card.appendChild(head);

      // Fanned UNO card backs for this opponent
      const fan = document.createElement('div');
      fan.className = 'seat-hand-fan';
      const compactMobile = window.innerWidth < 640;
      const maxShown = compactMobile
        ? sideMap[idx] === 'top'
          ? topCount >= 3
            ? 3
            : topCount === 2
            ? 4
            : 7
          : 4
        : sideMap[idx] === 'top'
        ? topCount >= 3
          ? 5
          : topCount === 2
          ? 7
          : 10
        : 7;
      const shownBacks = Math.min(opp.cardCount, maxShown);
      const midBack = (shownBacks - 1) / 2;
      for (let b = 0; b < shownBacks; b++) {
        const back = document.createElement('div');
        back.className = 'seat-card-back';
        const offset = b - midBack;
        back.style.setProperty('--opp-rot', `${(offset * 4).toFixed(1)}deg`);
        back.style.setProperty('--opp-y', `${Math.abs(offset * offset * 0.45).toFixed(1)}px`);
        fan.appendChild(back);
      }
      if (opp.cardCount > maxShown) {
        const extra = document.createElement('span');
        extra.className = 'seat-extra-count';
        extra.textContent = `+${opp.cardCount - maxShown}`;
        fan.appendChild(extra);
      }
      card.appendChild(fan);

      // Show badge of which card this player just used
      if (
        game.lastAction &&
        game.lastAction.type === 'play' &&
        game.lastAction.playerId === opp.id &&
        game.lastAction.card
      ) {
        const usedChip = document.createElement('div');
        usedChip.className = 'used-card-chip';
        usedChip.textContent = `Used: ${formatShortCard(game.lastAction.card)}`;
        card.appendChild(usedChip);
      }

      // Catch UNO button if opponent has 1 card and forgot to press UNO!
      if (opp.cardCount === 1 && opp.unoVulnerable && !opp.saidUno && !game.winnerId) {
        const catchBtn = document.createElement('button');
        catchBtn.className = 'catch-uno-btn';
        catchBtn.textContent = '⚡ Catch UNO! (+2)';
        catchBtn.addEventListener('click', () => {
          send('catch_uno', { targetPlayerId: opp.id });
        });
        card.appendChild(catchBtn);
      }

      targetSlot.appendChild(card);
    });

    // Center Direction & Piles
    const dirRing = $('direction-ring');
    dirRing.className = `direction-ring color-${game.activeColor} ${game.direction === -1 ? 'ccw' : ''}`;

    $('draw-pile-count').textContent = String(game.drawPileCount);
    const drawBtn = $('btn-draw-pile');
    const shouldHighlightDraw =
      isMyTurn && (game.playableCardIds.length === 0 || game.pendingDrawCount > 0) && !game.canPass;
    drawBtn.classList.toggle('highlight', shouldHighlightDraw);
    drawBtn.disabled = !isMyTurn || game.canPass;

    const stackBadge = $('stack-badge');
    if (game.pendingDrawCount > 0) {
      stackBadge.hidden = false;
      stackBadge.textContent = `+${game.pendingDrawCount}`;
    } else {
      stackBadge.hidden = true;
    }

    const discardEl = $('discard-pile');
    discardEl.textContent = '';
    const underAngles = ['-7deg', '5deg'];
    state.discardTrail.forEach((trailCard, idx) => {
      const underEl = createCardElement(trailCard);
      underEl.classList.add('discard-under');
      underEl.style.transform = `rotate(${underAngles[idx % underAngles.length]})`;
      discardEl.appendChild(underEl);
    });
    if (game.topCard) {
      const topEl = createCardElement(game.topCard);
      topEl.classList.add('discard-top');
      if (prevCardPlayed && playFromRect) {
        topEl.classList.add('discard-flight-wait');
        const revealMs = playActorId && playActorId !== myId ? 890 : 540;
        const revealTimer = setTimeout(() => {
          topEl.classList.remove('discard-flight-wait');
        }, revealMs);
        state.dealTimers.push(revealTimer);
      }
      discardEl.appendChild(topEl);
    }

    const colorPill = $('active-color-pill');
    colorPill.className = `active-color-pill ${game.activeColor}`;
    colorPill.querySelector('.color-name').textContent = game.activeColor.toUpperCase();

    // My Dock (or watched bottom seat when spectating)
    $('player-dock').classList.toggle('my-turn-glow', isMyTurn);
    const me = myIdx >= 0 ? game.players[myIdx] : game.players[0];
    if (me) {
      $('my-avatar').textContent = me.avatar;
      $('my-name').textContent = isSpectator ? `👀 ${me.name} (${me.cardCount} cards)` : me.name;
      $('my-turn-badge').hidden = isSpectator ? game.currentPlayerId !== me.id || Boolean(game.winnerId) : !isMyTurn;
      $('my-turn-badge').textContent = isSpectator ? 'PLAYING' : 'YOUR TURN';
      $('my-uno-badge').hidden = !(me.cardCount === 1 && me.saidUno);
    }

    $('btn-pass-turn').hidden = isSpectator || !game.canPass;
    $('btn-sort-hand').hidden = isSpectator;
    $('btn-sort-hand').classList.toggle('btn-primary', state.sortHand);

    // Wild +4 Challenge prompt
    const w4Bar = $('wild4-challenge-bar');
    const activeW4 = game.pendingWild4Challenge;
    if (!isSpectator && activeW4 && activeW4.victimId === myId && !game.winnerId) {
      w4Bar.hidden = false;
      $('wild4-challenge-text').textContent = `${activeW4.offenderName} played Wild +4! Accept +${game.pendingDrawCount || 4} or Challenge bluff?`;
    } else {
      w4Bar.hidden = true;
    }

    // Spectator banner
    const specBanner = $('spectator-banner');
    specBanner.hidden = !isSpectator;
    const joinSeatBtn = $('btn-join-seat');
    const hasBotSeat = room.seats.some((s) => s.isBot);
    joinSeatBtn.hidden =
      !isSpectator ||
      (room.status === 'playing' ? !hasBotSeat : room.seats.length >= room.settings.maxPlayers);
    joinSeatBtn.textContent = room.status === 'playing' ? '🤖 Take Bot Seat' : 'Take Open Seat';

    // UNO! Button state
    const unoBtn = $('btn-say-uno');
    unoBtn.hidden = isSpectator;
    const isUrgent = Boolean(!isSpectator && me && me.cardCount === 1 && me.unoVulnerable && !game.winnerId);
    unoBtn.classList.toggle('ready', Boolean(!isSpectator && game.canSayUno && !isUrgent));
    unoBtn.classList.toggle('urgent', isUrgent);
    unoBtn.disabled = isSpectator || !game.canSayUno;

    // Hand
    const handEl = $('player-hand');
    handEl.textContent = '';
    handEl.hidden = isSpectator;
    const playableSet = new Set(game.playableCardIds || []);
    const jumpableSet = new Set(game.jumpableCardIds || []);
    let myHand = (!isSpectator && me && me.hand) || [];
    if (state.sortMode !== 'none') {
      myHand = sortCards(myHand, state.sortMode, playableSet, jumpableSet);
    }
    const sortBtn = $('btn-sort-hand');
    if (sortBtn) {
      sortBtn.textContent =
        state.sortMode === 'color' ? '🎨 Color' : state.sortMode === 'playable' ? '⚡ Playable' : '⇅ Sort';
    }
    const nextKnown = new Set();
    const totalCards = myHand.length;
    handEl.classList.toggle('crowded', totalCards >= 9 && totalCards < 13);
    handEl.classList.toggle('very-crowded', totalCards >= 13);
    const mid = (totalCards - 1) / 2;

    myHand.forEach((card, idx) => {
      nextKnown.add(card.id);
      const canPlay = isMyTurn && playableSet.has(card.id);
      const canJump = !isSpectator && !isMyTurn && jumpableSet.has(card.id);
      const dimmed = isMyTurn && !canPlay;
      const cardEl = createCardElement(card, {
        playable: canPlay,
        dimmed,
      });
      if (canJump) {
        cardEl.classList.add('jumpable');
        cardEl.title = 'Jump-In! Play duplicate out of turn';
        cardEl.addEventListener('click', () => {
          state.lastPlayedCardRect = cardEl.getBoundingClientRect();
          send('jump_in', { cardId: card.id });
        });
      }

      if (totalCards >= 3 && totalCards <= 14) {
        const offset = idx - mid;
        const stepDeg = totalCards > 9 ? 1.2 : 1.9;
        cardEl.style.setProperty('--fan-rot', `${(offset * stepDeg).toFixed(1)}deg`);
        cardEl.style.setProperty('--fan-y', `${Math.min(18, Math.abs(offset * offset * 0.35)).toFixed(1)}px`);
      }

      if (prevGame && !state.knownHandIds.has(card.id)) {
        cardEl.classList.add('card-drawn-in');
      }

      if (canPlay) {
        attachCardInteraction(cardEl, card);
      }

      handEl.appendChild(cardEl);
    });
    state.knownHandIds = nextKnown;

    // Trigger card distribution animation at the start of a fresh round
    if (!prevGame && game.turnNumber === 1 && !game.winnerId && !isSpectator) {
      runCardDistributionAnimation(game, myId, orderedOpponents);
    }

    // Trigger post-render flying cards & callouts
    if (prevCardPlayed && game.topCard) {
      if (playFromRect) {
        if (playActorId && playActorId !== myId) {
          animateUsedCardFromOpponent(game.topCard, playActorName, playFromRect, discardRect);
        } else {
          animateFlyingCard(game.topCard, playFromRect, discardRect, {
            duration: 600,
            startScale: 0.85,
            endScale: 1,
            startRot: -8,
            endRot: 0,
          });
        }
      }
      const val = game.topCard.value;
      if (val === 'skip') showTableCallout('SKIP! ⊘', 'action');
      else if (val === 'reverse') showTableCallout('REVERSE! ⇄', 'action');
      else if (val === 'draw2') showTableCallout(`+${game.pendingDrawCount || 2} DRAW!`, 'action');
      else if (val === 'wild4') showTableCallout(`WILD +${game.pendingDrawCount || 4}!`, 'uno');
      else if (val === 'wild') showTableCallout(`WILD → ${game.activeColor.toUpperCase()}`, 'action');
    }

    if (prevGame && prevGame.activeColor !== game.activeColor) {
      triggerColorAura(game.activeColor);
    }

    if (prevGame && game.lastAction && (!prevGame.lastAction || game.lastAction.at !== prevGame.lastAction.at)) {
      if (game.lastAction.type === 'uno') {
        showTableCallout('UNO! 🔥', 'uno');
      } else if (game.lastAction.type === 'uno_penalty') {
        showTableCallout('NO UNO! +2 PENALTY 💀', 'penalty');
      }
    }

    if (prevGame) {
      for (const p of game.players) {
        const oldP = prevGame.players.find((op) => op.id === p.id);
        if (!oldP || p.cardCount <= oldP.cardCount) continue;
        const delta = Math.min(4, p.cardCount - oldP.cardCount);
        const destEl =
          p.id === myId
            ? $('player-hand')
            : document.querySelector(`.opponent-card[data-player-id="${CSS.escape(p.id)}"] .seat-hand-fan`);
        const destRect = destEl ? destEl.getBoundingClientRect() : null;
        if (destRect) {
          for (let d = 0; d < delta; d++) {
            setTimeout(() => {
              animateFlyingCard(null, drawRect, destRect, {
                duration: 520,
                startScale: 0.9,
                endScale: p.id === myId ? 0.95 : 0.48,
                startRot: 4,
                endRot: p.id === myId ? 0 : (d - 1) * 8,
              });
            }, d * 140);
          }
        }
      }
    }

    renderChatLists();
    renderTurnHistory(game);

    // Winner modal
    if (game.winnerId) {
      if (!prevGame || !prevGame.winnerId) {
        launchConfetti();
      }
      renderWinnerModal(game, room);
    } else if (prevStatus === 'finished') {
      $('modal-winner').hidden = true;
    }

    state.prevGame = game;
  }

  function onCardClicked(card, cardRect = null) {
    state.lastPlayedCardRect = cardRect || null;
    if (card.color === 'wild') {
      state.pendingWildCardId = card.id;
      $('modal-color-picker').hidden = false;
      return;
    }
    const game = state.room && state.room.game;
    const me = game && game.players.find((p) => p.id === state.room.mySeatId);
    if (
      game &&
      game.rules &&
      game.rules.sevenZero &&
      card.value === '7' &&
      me &&
      me.cardCount > 1 &&
      game.players.length > 2
    ) {
      openSwapModal(card.id, game.players.filter((p) => p.id !== state.room.mySeatId));
      return;
    }
    send('play_card', { cardId: card.id });
  }

  function openSwapModal(cardId, opponents) {
    state.pendingSwapCardId = cardId;
    const list = $('swap-targets-list');
    list.textContent = '';
    for (const opp of opponents) {
      const btn = document.createElement('button');
      btn.className = 'btn btn-secondary btn-block';
      btn.textContent = `${opp.avatar} ${opp.name} (${opp.cardCount} card${opp.cardCount === 1 ? '' : 's'})`;
      btn.addEventListener('click', () => {
        const cid = state.pendingSwapCardId;
        state.pendingSwapCardId = null;
        $('modal-swap-picker').hidden = true;
        if (cid) send('play_card', { cardId: cid, swapTargetId: opp.id });
      });
      list.appendChild(btn);
    }
    $('modal-swap-picker').hidden = false;
  }

  function renderWinnerModal(game, room) {
    const modal = $('modal-winner');
    modal.hidden = false;
    const winner = game.players.find((p) => p.id === game.winnerId);
    const matchChamp = room.matchWinnerId
      ? room.seats.find((s) => s.id === room.matchWinnerId)
      : null;

    if (matchChamp) {
      $('winner-title').textContent =
        matchChamp.id === room.mySeatId ? '👑 You Are Match Champion!' : `👑 ${matchChamp.name} Is Match Champion!`;
    } else {
      $('winner-title').textContent = winner
        ? winner.id === room.mySeatId
          ? 'You Won the Round!'
          : `${winner.name} Wins!`
        : 'Round Finished!';
    }

    const targetTxt = room.settings.targetScore > 0 ? ` • Target: ${room.settings.targetScore} pts` : '';
    const modeLabel =
      (room.mode || 'friends') === 'friends'
        ? `Room ${room.id}`
        : state.offlineMode
        ? 'Offline Solo'
        : room.mode === 'bots'
        ? 'Play vs Robots'
        : 'Random Match';
    $('winner-subtitle').textContent = `${modeLabel}${targetTxt}`;

    const board = $('winner-scoreboard');
    board.textContent = '';
    const scores = (game.roundScores || []).slice().sort((a, b) => a.cardsLeft - b.cardsLeft);
    for (const s of scores) {
      const seat = room.seats.find((st) => st.id === s.id);
      const totalScore = seat ? seat.score || 0 : 0;
      const row = document.createElement('div');
      row.className = `score-row ${s.isWinner ? 'winner' : ''}`;

      const left = document.createElement('div');
      left.textContent = `${s.avatar} ${s.name}${s.isWinner ? ' 🏆' : ''}`;

      const right = document.createElement('strong');
      const roundPart = s.isWinner
        ? `+${s.handPoints} pts`
        : `${s.cardsLeft} card${s.cardsLeft === 1 ? '' : 's'} (${s.handPoints} pts)`;
      right.textContent =
        room.settings.targetScore > 0 ? `${roundPart} • Match: ${totalScore}` : roundPart;

      row.appendChild(left);
      row.appendChild(right);
      board.appendChild(row);
    }

    const isHost = room.hostId === room.mySeatId;
    const rematchBtn = $('btn-rematch');
    if ((room.mode || 'friends') === 'random') {
      const humanSeats = room.seats.filter((s) => !s.isBot && s.connected);
      const votes = new Set(room.rematchVotes || []);
      const iVoted = votes.has(room.mySeatId);
      rematchBtn.hidden = room.isSpectator || room.seats.length < 2;
      rematchBtn.disabled = iVoted;
      if (humanSeats.length <= 1) {
        rematchBtn.textContent = matchChamp ? 'New Match' : 'Play Again';
      } else if (iVoted) {
        rematchBtn.textContent = `Waiting (${votes.size}/${humanSeats.length} Ready)`;
      } else {
        rematchBtn.textContent = `Play Again (${votes.size}/${humanSeats.length})`;
      }
    } else {
      rematchBtn.hidden = !isHost;
      rematchBtn.disabled = false;
      rematchBtn.textContent = matchChamp ? 'New Match' : 'Play Again';
    }
  }

  function renderTurnHistory(game) {
    const pop = $('turn-history-popover');
    const list = $('turn-history-list');
    if (!pop || !list) return;
    pop.hidden = !state.historyOpen;
    if (!state.historyOpen) return;
    const items = (game && game.history) || [];
    list.textContent = '';
    if (!items.length) {
      const empty = document.createElement('div');
      empty.className = 'muted';
      empty.textContent = 'No turns recorded yet.';
      list.appendChild(empty);
      return;
    }
    items
      .slice()
      .reverse()
      .forEach((h) => {
        const el = document.createElement('div');
        el.className = `history-item ${h.color ? 'c-' + h.color : ''}`;
        el.textContent = h.text;
        list.appendChild(el);
      });
  }

  // ---------- Chat & Reactions ----------
  function renderChatLists() {
    if (!state.room) return;
    const messages = state.room.chat || [];
    const lastId = messages.length ? messages[messages.length - 1].id : '';
    const chatKey = `${state.room.id}:${messages.length}:${lastId}`;
    const targets = [$('lobby-chat-messages'), $('game-chat-messages')];

    for (const list of targets) {
      if (!list) continue;
      if (list.dataset.chatKey === chatKey) continue;
      list.dataset.chatKey = chatKey;
      const wasAtBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 40;
      list.textContent = '';
      for (const m of messages) {
        const item = document.createElement('div');
        if (m.kind === 'system') {
          item.className = 'chat-msg system';
          item.textContent = m.text;
        } else {
          const mine = m.senderId === state.room.mySeatId;
          item.className = `chat-msg ${mine ? 'mine' : ''}`;

          const meta = document.createElement('div');
          meta.className = 'chat-meta';
          const who = document.createElement('strong');
          who.textContent = `${m.avatar || ''} ${m.senderName}`;
          const time = document.createElement('span');
          const d = new Date(m.at);
          time.textContent = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
          meta.appendChild(who);
          meta.appendChild(time);

          const body = document.createElement('div');
          body.textContent = m.text;

          item.appendChild(meta);
          item.appendChild(body);
        }
        list.appendChild(item);
      }
      if (wasAtBottom || messages.length <= 10) {
        list.scrollTop = list.scrollHeight;
      }
    }
  }

  function updateUnreadBadge() {
    const badge = $('chat-unread-badge');
    if (state.unreadChat > 0) {
      badge.hidden = false;
      badge.textContent = String(state.unreadChat);
    } else {
      badge.hidden = true;
    }
  }

  function showFloatingReaction(senderId, emoji) {
    let targetEl = null;
    if (state.room && senderId === state.room.mySeatId) {
      targetEl = $('my-status-card');
    } else {
      targetEl = document.querySelector(`.opponent-card[data-player-id="${CSS.escape(senderId)}"]`);
    }
    if (!targetEl) return;
    const floater = document.createElement('span');
    floater.className = 'floating-reaction';
    floater.textContent = emoji;
    targetEl.style.position = 'relative';
    targetEl.appendChild(floater);
    setTimeout(() => floater.remove(), 1550);
  }

  // ---------- Live Countdown Loop (Turn Timer + UNO Grace Timer) ----------
  setInterval(() => {
    const room = state.room;
    if (!room || !room.game || room.game.winnerId) {
      $('uno-countdown').hidden = true;
      $('my-timer-track').hidden = true;
      return;
    }

    const now = Date.now();
    const me = room.game.players.find((p) => p.id === room.mySeatId);
    const cdEl = $('uno-countdown');
    if (me && me.cardCount === 1 && me.unoVulnerable && me.unoDeadlineAt) {
      const leftMs = Math.max(0, me.unoDeadlineAt - now);
      cdEl.hidden = false;
      cdEl.textContent = `${(leftMs / 1000).toFixed(1)}s`;
      if (leftMs > 0 && leftMs <= 4000) {
        window.soundEngine.playTick(leftMs <= 2000);
      }
    } else {
      cdEl.hidden = true;
    }

    const track = $('my-timer-track');
    const fill = $('my-timer-fill');
    if (
      room.game.currentPlayerId === room.mySeatId &&
      room.turnDeadlineAt &&
      room.settings.turnTimeSec > 0
    ) {
      const leftTurnMs = Math.max(0, room.turnDeadlineAt - now);
      const total = room.settings.turnTimeSec * 1000;
      const pct = Math.max(0, Math.min(100, (leftTurnMs / total) * 100));
      track.hidden = false;
      fill.style.width = `${pct}%`;
      if (leftTurnMs > 0 && leftTurnMs <= 5000 && !(me && me.unoVulnerable)) {
        window.soundEngine.playTick(leftTurnMs <= 2500);
      }
    } else {
      track.hidden = true;
    }
  }, 100);

  // ---------- Event Wiring ----------
  function bindEvents() {
    applyTheme(localStorage.getItem(THEME_KEY) || 'theme-emerald');
    applyCardBack(localStorage.getItem(CARDBACK_KEY) || 'cardback-classic');
    syncProfileUI();
    updateMuteIcons();

    $('select-cardback').addEventListener('change', (e) => applyCardBack(e.target.value));

    $('btn-cycle-avatar').addEventListener('click', () => {
      const box = $('avatar-choices');
      box.hidden = !box.hidden;
    });

    $('avatar-choices').addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-avatar]');
      if (!btn) return;
      state.profile.avatar = btn.dataset.avatar;
      $('avatar-choices').hidden = true;
      syncProfileUI();
      saveProfile();
    });

    document.addEventListener('click', (e) => {
      if (!e.target.closest('.profile-avatar-wrap')) {
        $('avatar-choices').hidden = true;
      }
    });

    $('btn-save-profile').addEventListener('click', saveProfile);

    // Mute & volume controls
    const volSlider = $('input-volume');
    if (volSlider) {
      volSlider.value = String(Math.round(window.soundEngine.getVolume() * 100));
      volSlider.addEventListener('input', (e) => {
        window.soundEngine.setVolume(Number(e.target.value) / 100);
        updateMuteIcons();
      });
    }
    for (const id of ['btn-mute-home', 'btn-mute-lobby', 'btn-mute-game']) {
      $(id).addEventListener('click', () => {
        window.soundEngine.toggleMute();
        updateMuteIcons();
      });
    }

    // Leaderboard modal
    $('btn-open-leaderboard').addEventListener('click', () => {
      if (state.connected) {
        send('get_leaderboard');
      } else {
        fetch('/api/leaderboard')
          .then((r) => r.json())
          .then((data) => renderLeaderboardModal(data.entries || [], null))
          .catch(() => renderLeaderboardModal([], null));
      }
    });
    $('btn-close-leaderboard').addEventListener('click', () => ($('modal-leaderboard').hidden = true));
    const syncDisplay = $('sync-code-display');
    syncDisplay.addEventListener('click', () => {
      if (!syncDisplay.value) return;
      syncDisplay.focus();
      syncDisplay.select();
      syncDisplay.setSelectionRange(0, syncDisplay.value.length);
    });
    $('btn-copy-sync-code').addEventListener('click', () => {
      if (!state.token) {
        showToast('Connect online first to get a Sync Code.', 'error');
        return;
      }
      copyTextWithFallback(
        state.token,
        'Profile Sync Code copied!',
        'Code selected — press Ctrl+C / Copy to copy it.',
        syncDisplay
      );
    });
    $('btn-paste-sync-code').addEventListener('click', async () => {
      const inputEl = $('input-import-sync-code');
      inputEl.focus();
      if (navigator.clipboard && navigator.clipboard.readText) {
        try {
          const text = await navigator.clipboard.readText();
          if (text && text.trim()) {
            inputEl.value = text.trim();
            showToast('Sync Code pasted! Tap Restore to apply.', 'info');
            return;
          }
        } catch {
          // Clipboard read permission denied or unsupported on HTTP LAN origin
        }
      }
      showToast('Paste into the box (Ctrl+V / long-press Paste), then tap Restore.', 'info');
    });
    const submitImportSyncCode = () => {
      const inputEl = $('input-import-sync-code');
      const code = inputEl.value.trim();
      if (!code || code.length < 8) {
        showToast('Enter a valid Sync Code (min 8 chars).', 'error');
        return;
      }
      if (!state.connected) {
        showToast('Must be online to restore stats.', 'error');
        return;
      }
      send('switch_token', { token: code });
      inputEl.value = '';
    };
    $('btn-import-sync-code').addEventListener('click', submitImportSyncCode);
    $('input-import-sync-code').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        submitImportSyncCode();
      }
    });

    // Rules modal
    $('btn-open-rules').addEventListener('click', () => ($('modal-rules').hidden = false));
    $('btn-game-rules').addEventListener('click', () => ($('modal-rules').hidden = false));
    $('btn-close-rules').addEventListener('click', () => ($('modal-rules').hidden = true));

    // Mode 1: Random Matchmaking
    $('btn-find-match').addEventListener('click', () => {
      saveProfileSilent();
      send('join_matchmaking', { preferredSize: $('select-match-size').value });
    });
    $('btn-cancel-match').addEventListener('click', () => {
      send('leave_matchmaking');
      closeMatchmakingModal();
    });
    $('btn-match-fill-bots').addEventListener('click', () => {
      send('fill_matchmaking_with_bots');
    });

    // Mode 2: Play vs Robots (automatically supports Offline Solo Practice when disconnected)
    $('btn-play-bots').addEventListener('click', () => {
      saveProfileSilent();
      const botCount = Number($('select-bot-count').value);
      const difficulty = $('select-bot-diff').value;
      const settings = getBotCustomSettings();
      if (!state.connected) {
        startOfflineBotGame(botCount, difficulty, settings);
        return;
      }
      send('create_bot_game', { botCount, difficulty, settings });
    });

    // Mode 3: Friends (Create & Join)
    $('btn-create-room').addEventListener('click', () => {
      saveProfileSilent();
      send('create_room', {
        settings: {
          maxPlayers: Number($('select-create-max').value),
          isPublic: $('select-create-visibility').value === 'public',
        },
      });
    });

    $('btn-join-room').addEventListener('click', () => {
      saveProfileSilent();
      const code = $('input-join-code').value.trim().toUpperCase();
      if (!code) {
        showToast('Enter a Room ID first.', 'error');
        return;
      }
      send('join_room', { roomId: code });
    });

    $('input-join-code').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') $('btn-join-room').click();
    });

    $('btn-refresh-rooms').addEventListener('click', () => send('list_public_rooms'));

    // Lobby Controls
    $('btn-leave-lobby').addEventListener('click', () => send('leave_room'));
    $('btn-leave-game').addEventListener('click', () => send('leave_room'));
    $('btn-winner-leave').addEventListener('click', () => send('leave_room'));

    $('btn-copy-code').addEventListener('click', () => copyRoomCode(false));
    $('btn-game-copy-code').addEventListener('click', () => copyRoomCode(false));
    $('btn-copy-link').addEventListener('click', () => copyRoomCode(true));
    $('btn-toggle-qr').addEventListener('click', () => {
      state.qrOpen = !state.qrOpen;
      renderLobby();
    });

    $('btn-add-smart-bot').addEventListener('click', () => send('add_bot', { difficulty: 'smart' }));
    $('btn-start-game').addEventListener('click', () => send('start_game'));
    $('btn-rematch').addEventListener('click', () => send('rematch'));

    for (const id of [
      'lobby-set-max',
      'lobby-set-hand',
      'lobby-set-timer',
      'lobby-set-target',
      'lobby-set-stacking',
      'lobby-set-challenge',
      'lobby-set-sevenzero',
      'lobby-set-jumpin',
      'lobby-set-drawuntil',
      'lobby-set-public',
    ]) {
      $(id).addEventListener('change', () => {
        send('update_settings', {
          settings: {
            maxPlayers: Number($('lobby-set-max').value),
            startingHandSize: Number($('lobby-set-hand').value),
            turnTimeSec: Number($('lobby-set-timer').value),
            targetScore: Number($('lobby-set-target').value),
            stacking: $('lobby-set-stacking').checked,
            challengeWild4: $('lobby-set-challenge').checked,
            sevenZero: $('lobby-set-sevenzero').checked,
            jumpIn: $('lobby-set-jumpin').checked,
            drawUntilPlayable: $('lobby-set-drawuntil').checked,
            isPublic: $('lobby-set-public').checked,
          },
        });
      });
    }

    // Game Table Actions
    $('btn-sort-hand').addEventListener('click', () => {
      const order = ['none', 'color', 'playable'];
      state.sortMode = order[(order.indexOf(state.sortMode) + 1) % order.length];
      if (state.room && state.room.game) {
        renderGame(state.room.status);
      }
    });
    $('btn-draw-pile').addEventListener('click', () => send('draw_card'));
    $('btn-pass-turn').addEventListener('click', () => send('pass_turn'));
    $('btn-say-uno').addEventListener('click', () => {
      haptic([30, 30, 50]);
      send('say_uno');
    });
    $('btn-accept-wild4').addEventListener('click', () => send('draw_card'));
    $('btn-challenge-wild4').addEventListener('click', () => send('challenge_wild4'));
    $('btn-join-seat').addEventListener('click', () => send('join_seat'));
    $('btn-cancel-swap').addEventListener('click', () => {
      state.pendingSwapCardId = null;
      $('modal-swap-picker').hidden = true;
    });

    // Color picker
    document.querySelectorAll('.color-choice').forEach((btn) => {
      btn.addEventListener('click', () => {
        const cardId = state.pendingWildCardId;
        state.pendingWildCardId = null;
        $('modal-color-picker').hidden = true;
        if (cardId) {
          send('play_card', { cardId, chosenColor: btn.dataset.color });
        }
      });
    });

    $('btn-cancel-wild').addEventListener('click', () => {
      state.pendingWildCardId = null;
      $('modal-color-picker').hidden = true;
    });

    // Theme switch
    const themeBtn = $('select-theme');
    const themeMenu = $('theme-menu');
    themeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const open = themeMenu.hidden;
      themeMenu.hidden = !open;
      themeBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
    });
    document.querySelectorAll('#theme-menu button[data-theme]').forEach((btn) => {
      btn.addEventListener('click', () => {
        applyTheme(btn.dataset.theme);
        themeMenu.hidden = true;
        themeBtn.setAttribute('aria-expanded', 'false');
      });
    });
    document.addEventListener('click', (e) => {
      if (!themeMenu.hidden && !$('theme-picker').contains(e.target)) {
        themeMenu.hidden = true;
        themeBtn.setAttribute('aria-expanded', 'false');
      }
    });

    // Chat Forms
    $('lobby-chat-form').addEventListener('submit', (e) => {
      e.preventDefault();
      const input = $('lobby-chat-input');
      const text = input.value.trim();
      if (!text) return;
      send('send_chat', { text });
      input.value = '';
    });

    $('game-chat-form').addEventListener('submit', (e) => {
      e.preventDefault();
      const input = $('game-chat-input');
      const text = input.value.trim();
      if (!text) return;
      send('send_chat', { text });
      input.value = '';
    });

    // Reactions & Quick Chat Presets
    document.querySelectorAll('.reactions-bar button[data-emoji]').forEach((btn) => {
      btn.addEventListener('click', () => send('send_reaction', { emoji: btn.dataset.emoji }));
    });
    document.querySelectorAll('.quick-chat-bar button[data-quick]').forEach((btn) => {
      btn.addEventListener('click', () => send('send_chat', { text: btn.dataset.quick }));
    });

    // Mobile Chat & Turn History Toggles
    $('btn-toggle-history').addEventListener('click', () => {
      state.historyOpen = !state.historyOpen;
      renderTurnHistory(state.room && state.room.game);
    });
    $('btn-close-history').addEventListener('click', () => {
      state.historyOpen = false;
      $('turn-history-popover').hidden = true;
    });
    $('btn-toggle-chat').addEventListener('click', () => {
      state.chatDrawerOpen = !state.chatDrawerOpen;
      $('game-chat-panel').classList.toggle('open', state.chatDrawerOpen);
      if (state.chatDrawerOpen) {
        state.unreadChat = 0;
        updateUnreadBadge();
      }
    });
    $('btn-close-chat').addEventListener('click', () => {
      state.chatDrawerOpen = false;
      $('game-chat-panel').classList.remove('open');
    });

    // Keyboard shortcuts
    document.addEventListener('keydown', (e) => {
      if (!state.room || state.room.status !== 'playing') return;
      const tag = document.activeElement && document.activeElement.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (e.key === 'u' || e.key === 'U') {
        if (!$('btn-say-uno').disabled) send('say_uno');
      } else if (e.key === 'd' || e.key === 'D') {
        if (!$('btn-draw-pile').disabled) send('draw_card');
      }
    });
  }

  function fallbackExecCopy(text, sourceInputEl = null) {
    try {
      if (sourceInputEl && typeof sourceInputEl.select === 'function') {
        sourceInputEl.focus();
        sourceInputEl.select();
        sourceInputEl.setSelectionRange(0, text.length);
        if (document.execCommand('copy')) return true;
      }
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.top = '-9999px';
      ta.style.left = '-9999px';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      ta.setSelectionRange(0, text.length);
      const ok = document.execCommand('copy');
      ta.remove();
      return ok;
    } catch {
      return false;
    }
  }

  function copyTextWithFallback(text, successMsg, fallbackMsg, sourceInputEl = null) {
    if (fallbackExecCopy(text, sourceInputEl)) {
      showToast(successMsg, 'success');
      return;
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(
        () => showToast(successMsg, 'success'),
        () => showToast(fallbackMsg, 'info')
      );
      return;
    }
    showToast(fallbackMsg, 'info');
  }

  function copyRoomCode(asLink) {
    if (!state.room) return;
    const text = asLink
      ? `${window.location.origin}/?room=${state.room.id}`
      : state.room.id;
    copyTextWithFallback(
      text,
      asLink ? 'Invite link copied!' : `Room ID ${state.room.id} copied!`,
      `Room ID: ${state.room.id}`
    );
  }

  function setupPWA() {
    if ('serviceWorker' in navigator) {
      window.addEventListener('load', () => {
        navigator.serviceWorker.register('/sw.js').catch(() => {});
      });
    }

    let deferredPrompt = null;
    const installBtn = $('btn-install-app');

    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      deferredPrompt = e;
      if (installBtn) installBtn.hidden = false;
    });

    if (installBtn) {
      installBtn.addEventListener('click', async () => {
        if (!deferredPrompt) return;
        installBtn.hidden = true;
        deferredPrompt.prompt();
        await deferredPrompt.userChoice;
        deferredPrompt = null;
      });
    }

    window.addEventListener('appinstalled', () => {
      deferredPrompt = null;
      if (installBtn) installBtn.hidden = true;
      showToast('UNO Arena installed as an app!', 'success');
    });
  }

  bindEvents();
  setupPWA();
  connect();
})();
