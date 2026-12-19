'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createUnoServer } = require('../server');

function connectClient(port, name) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const messages = [];
    const waiters = [];

    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      const idx = waiters.findIndex((w) => w.predicate(msg));
      if (idx !== -1) {
        const [waiter] = waiters.splice(idx, 1);
        clearTimeout(waiter.timer);
        waiter.resolve(msg);
      } else {
        messages.push(msg);
      }
    });

    function waitFor(predicate, timeoutMs = 4000) {
      const existingIdx = messages.findIndex(predicate);
      if (existingIdx !== -1) {
        return Promise.resolve(messages.splice(existingIdx, 1)[0]);
      }
      return new Promise((res, rej) => {
        const timer = setTimeout(() => {
          const i = waiters.findIndex((w) => w.resolve === res);
          if (i !== -1) waiters.splice(i, 1);
          rej(new Error(`Timed out waiting for message (${name})`));
        }, timeoutMs);
        waiters.push({ predicate, resolve: res, reject: rej, timer });
      });
    }

    function send(type, payload = {}) {
      ws.send(JSON.stringify({ type, ...payload }));
    }

    ws.addEventListener('open', () => {
      send('hello', { name });
    });
    ws.addEventListener('error', (err) => reject(err));

    waitFor((m) => m.type === 'welcome').then((welcome) => {
      resolve({ ws, welcome, send, waitFor, close: () => ws.close() });
    }, reject);
  });
}

test('HTTP health and static index.html are served', async () => {
  const srv = createUnoServer({ dbPath: ':memory:' });
  await new Promise((r) => srv.httpServer.listen(0, '127.0.0.1', r));
  const { port } = srv.httpServer.address();

  try {
    const healthRes = await fetch(`http://127.0.0.1:${port}/api/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.ok, true);

    const htmlRes = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.match(html, /UNO/);
    assert.match(html, /manifest\.json/);

    const manifestRes = await fetch(`http://127.0.0.1:${port}/manifest.json`);
    assert.equal(manifestRes.status, 200);
    assert.match(manifestRes.headers.get('content-type') || '', /manifest\+json/);
    const manifest = await manifestRes.json();
    assert.equal(manifest.display, 'standalone');
    assert.ok(Array.isArray(manifest.icons) && manifest.icons.length >= 2);

    const swRes = await fetch(`http://127.0.0.1:${port}/sw.js`);
    assert.equal(swRes.status, 200);
    assert.match(swRes.headers.get('cache-control') || '', /no-cache/);

    const iconRes = await fetch(`http://127.0.0.1:${port}/icons/icon-192.png`);
    assert.equal(iconRes.status, 200);
    assert.match(iconRes.headers.get('content-type') || '', /image\/png/);

    const lbRes = await fetch(`http://127.0.0.1:${port}/api/leaderboard`);
    assert.equal(lbRes.status, 200);
    const lb = await lbRes.json();
    assert.ok(Array.isArray(lb.entries));

    const engineRes = await fetch(`http://127.0.0.1:${port}/unoEngine.js`);
    assert.equal(engineRes.status, 200);
    const engineCode = await engineRes.text();
    assert.match(engineCode, /UnoEngine/);
  } finally {
    await srv.close();
  }
});

test('Friend room creation, joining by room ID, room chat, and game start', async () => {
  const srv = createUnoServer({ dbPath: ':memory:' });
  await new Promise((r) => srv.httpServer.listen(0, '127.0.0.1', r));
  const { port } = srv.httpServer.address();

  const alice = await connectClient(port, 'Alice');
  const bob = await connectClient(port, 'Bob');

  try {
    alice.send('create_room', { settings: { maxPlayers: 4, isPublic: false } });
    const createdState = await alice.waitFor((m) => m.type === 'room_state');
    const roomId = createdState.room.id;
    assert.equal(roomId.length, 6);
    assert.equal(createdState.room.mode, 'friends');

    bob.send('join_room', { roomId });
    const bobJoined = await bob.waitFor((m) => m.type === 'room_state' && m.room.seats.length === 2);
    assert.equal(bobJoined.room.id, roomId);

    alice.send('send_chat', { text: 'Hey Bob, ready for UNO?' });
    const chatEv = await bob.waitFor(
      (m) => m.type === 'chat_message' && m.message.kind === 'user'
    );
    assert.equal(chatEv.message.text, 'Hey Bob, ready for UNO?');
    assert.equal(chatEv.message.senderName, 'Alice');

    alice.send('start_game');
    const aliceGame = await alice.waitFor(
      (m) => m.type === 'room_state' && m.room.status === 'playing'
    );
    const bobGame = await bob.waitFor(
      (m) => m.type === 'room_state' && m.room.status === 'playing'
    );

    assert.equal(aliceGame.room.game.players.length, 2);
    assert.equal(bobGame.room.game.players.length, 2);
    const aliceMe = aliceGame.room.game.players.find((p) => p.id === aliceGame.room.mySeatId);
    assert.equal(aliceMe.hand.length, 7);
  } finally {
    alice.close();
    bob.close();
    await srv.close();
  }
});

test('Random matchmaking pairs two players into an active match', async () => {
  const srv = createUnoServer({ dbPath: ':memory:' });
  await new Promise((r) => srv.httpServer.listen(0, '127.0.0.1', r));
  const { port } = srv.httpServer.address();

  const p1 = await connectClient(port, 'RandomOne');
  const p2 = await connectClient(port, 'RandomTwo');

  try {
    p1.send('join_matchmaking', { preferredSize: 2 });
    await p1.waitFor((m) => m.type === 'matchmaking_status' && m.inQueue === true);

    p2.send('join_matchmaking', { preferredSize: 2 });
    const state1 = await p1.waitFor((m) => m.type === 'room_state' && m.room.status === 'playing');
    const state2 = await p2.waitFor((m) => m.type === 'room_state' && m.room.status === 'playing');
    assert.equal(state1.room.id, state2.room.id);
    assert.equal(state1.room.mode, 'random');
    assert.equal(state1.room.game.players.length, 2);
  } finally {
    p1.close();
    p2.close();
    await srv.close();
  }
});

test('Solo game vs Robots starts immediately and bots respond automatically', async () => {
  const srv = createUnoServer({ dbPath: ':memory:' });
  await new Promise((r) => srv.httpServer.listen(0, '127.0.0.1', r));
  const { port } = srv.httpServer.address();

  const solo = await connectClient(port, 'SoloHero');

  try {
    solo.send('create_bot_game', { botCount: 2, difficulty: 'smart' });
    const initial = await solo.waitFor(
      (m) => m.type === 'room_state' && m.room.status === 'playing'
    );
    assert.equal(initial.room.mode, 'bots');
    assert.equal(initial.room.game.players.length, 3);
    assert.equal(initial.room.game.players.filter((p) => p.isBot).length, 2);

    // Human draws (or passes if drawn card playable) so turn moves to Bot 1
    solo.send('draw_card');
    const afterDraw = await solo.waitFor(
      (m) => m.type === 'room_state' && m.room.game.lastAction.playerId === initial.room.mySeatId
    );
    if (afterDraw.room.game.canPass) {
      solo.send('pass_turn');
    }

    // Bot 1 should automatically take a turn within ~2s
    const botMoved = await solo.waitFor(
      (m) =>
        m.type === 'room_state' &&
        m.room.game.lastAction &&
        m.room.game.lastAction.playerId !== initial.room.mySeatId,
      3500
    );
    assert.ok(botMoved.room.game.turnNumber >= 2);
  } finally {
    solo.close();
    await srv.close();
  }
});

test('WebSocket UNO grace timeout automatically adds +2 penalty cards if UNO! button is not pressed', async () => {
  const srv = createUnoServer({ dbPath: ':memory:' });
  await new Promise((r) => srv.httpServer.listen(0, '127.0.0.1', r));
  const { port } = srv.httpServer.address();

  const alice = await connectClient(port, 'Alice');
  const bob = await connectClient(port, 'Bob');

  try {
    alice.send('create_room', { settings: { maxPlayers: 2, turnTimeSec: 0 } });
    const created = await alice.waitFor((m) => m.type === 'room_state');
    const roomId = created.room.id;

    bob.send('join_room', { roomId });
    await bob.waitFor((m) => m.type === 'room_state' && m.room.seats.length === 2);

    alice.send('start_game');
    const started = await alice.waitFor(
      (m) => m.type === 'room_state' && m.room.status === 'playing'
    );

    // Manipulate room game state cleanly to test 2 -> 1 card UNO penalty timer end-to-end
    const room = srv.roomManager.rooms.get(roomId);
    room.game.rules.unoGraceMs = 350;
    room.game.discardPile = [{ id: 't1', color: 'red', value: '5' }];
    room.game.activeColor = 'red';
    room.game.currentIndex = 0;
    room.game.players[0].hand = [
      { id: 'c_play', color: 'red', value: '8' },
      { id: 'c_last', color: 'red', value: '9' },
    ];

    alice.send('play_card', { cardId: 'c_play' });
    const afterPlay = await alice.waitFor(
      (m) =>
        m.type === 'room_state' &&
        m.room.game &&
        m.room.game.players[0].cardCount === 1 &&
        m.room.game.players[0].unoVulnerable === true
    );
    assert.equal(afterPlay.room.game.canSayUno, true);

    // Do NOT press UNO! Wait for automatic +2 penalty
    const penalized = await alice.waitFor(
      (m) =>
        m.type === 'room_state' &&
        m.room.game &&
        m.room.game.lastAction &&
        m.room.game.lastAction.type === 'uno_penalty' &&
        m.room.game.players[0].cardCount === 3,
      2500
    );
    assert.equal(penalized.room.game.players[0].cardCount, 3);
  } finally {
    alice.close();
    bob.close();
    await srv.close();
  }
});

test('Spectator mode hides player hands, allows chat, and SQLite leaderboard records wins', async () => {
  const srv = createUnoServer({ dbPath: ':memory:' });
  await new Promise((r) => srv.httpServer.listen(0, '127.0.0.1', r));
  const { port } = srv.httpServer.address();

  const alice = await connectClient(port, 'Alice');
  const bob = await connectClient(port, 'Bob');
  const watcher = await connectClient(port, 'Watcher');

  try {
    alice.send('create_room', { settings: { maxPlayers: 2, turnTimeSec: 0, targetScore: 500 } });
    const created = await alice.waitFor((m) => m.type === 'room_state');
    const roomId = created.room.id;

    bob.send('join_room', { roomId });
    await bob.waitFor((m) => m.type === 'room_state' && m.room.seats.length === 2);

    alice.send('start_game');
    await alice.waitFor((m) => m.type === 'room_state' && m.room.status === 'playing');

    // Watcher joins an active match -> enters as spectator with hidden hands
    watcher.send('join_room', { roomId });
    const specState = await watcher.waitFor(
      (m) => m.type === 'room_state' && m.room.isSpectator === true
    );
    assert.equal(specState.room.isSpectator, true);
    assert.equal(specState.room.spectators.length, 1);
    for (const p of specState.room.game.players) {
      assert.equal(p.hand, undefined);
    }

    watcher.send('send_chat', { text: 'Cheering from the sidelines!' });
    const chatEv = await alice.waitFor(
      (m) => m.type === 'chat_message' && m.message.kind === 'user' && m.message.senderName === 'Watcher'
    );
    assert.equal(chatEv.message.text, 'Cheering from the sidelines!');

    // Alice wins the round -> recorded in SQLite leaderboard
    const room = srv.roomManager.rooms.get(roomId);
    room.game.discardPile = [{ id: 't1', color: 'red', value: '5' }];
    room.game.activeColor = 'red';
    room.game.currentIndex = 0;
    room.game.players[0].hand = [{ id: 'win_c', color: 'red', value: '9' }];
    room.game.players[0].saidUno = true;
    room.game.players[0].unoVulnerable = false;

    alice.send('play_card', { cardId: 'win_c' });
    const wonState = await alice.waitFor((m) => m.type === 'room_state' && m.room.status === 'finished');
    assert.ok(wonState.room.seats[0].score > 0);

    alice.send('get_leaderboard');
    const lbMsg = await alice.waitFor((m) => m.type === 'leaderboard');
    assert.ok(lbMsg.entries.length >= 1);
    const aliceEntry = lbMsg.entries.find((e) => e.name === 'Alice');
    assert.ok(aliceEntry);
    assert.equal(aliceEntry.wins, 1);
  } finally {
    alice.close();
    bob.close();
    watcher.close();
    await srv.close();
  }
});

test('Abrupt socket ECONNRESET error does not crash server and cleans up client', async () => {
  const srv = createUnoServer({ dbPath: ':memory:' });
  await new Promise((r) => srv.httpServer.listen(0, '127.0.0.1', r));
  const { port } = srv.httpServer.address();

  const alice = await connectClient(port, 'Alice');
  try {
    assert.equal(srv.wss.clients.size, 1);
    const [serverClient] = Array.from(srv.wss.clients);

    const err = new Error('read ECONNRESET');
    err.code = 'ECONNRESET';
    serverClient.socket.destroy(err);

    await new Promise((r) => setTimeout(r, 50));
    assert.equal(srv.wss.clients.size, 0);

    // Server still responds cleanly
    const healthRes = await fetch(`http://127.0.0.1:${port}/api/health`);
    assert.equal(healthRes.status, 200);
  } finally {
    alice.close();
    await srv.close();
  }
});

test('Per-IP connection limit rejects excess connections and recovers after close', async () => {
  const srv = createUnoServer({ dbPath: ':memory:', maxPerIp: 2 });
  await new Promise((r) => srv.httpServer.listen(0, '127.0.0.1', r));
  const { port } = srv.httpServer.address();

  const c1 = await connectClient(port, 'Conn1');
  const c2 = await connectClient(port, 'Conn2');
  try {
    assert.equal(srv.wss.clients.size, 2);
    // 3rd simultaneous connection from 127.0.0.1 must fail handshake (429)
    await assert.rejects(connectClient(port, 'Conn3'));
    assert.equal(srv.wss.clients.size, 2);

    // Closing one frees a slot for 127.0.0.1
    c1.close();
    await new Promise((r) => setTimeout(r, 40));
    const c3 = await connectClient(port, 'Conn3');
    assert.equal(srv.wss.clients.size, 2);
    c3.close();
  } finally {
    c1.close();
    c2.close();
    await srv.close();
  }
});

test('Per-IP message rate limit and stale session eviction work cleanly', async () => {
  const srv = createUnoServer({
    dbPath: ':memory:',
    sessionTtlMs: 500,
    maxMessagesPerIpWindow: 3,
  });
  await new Promise((r) => srv.httpServer.listen(0, '127.0.0.1', r));
  const { port } = srv.httpServer.address();

  const c1 = await connectClient(port, 'SpammerA');
  const c2 = await connectClient(port, 'SpammerB');
  try {
    // 3 messages allowed across the IP, 4th triggers rate-limit error
    c1.send('list_public_rooms');
    await c1.waitFor((m) => m.type === 'public_rooms');
    c1.send('list_public_rooms');
    await c1.waitFor((m) => m.type === 'public_rooms');
    c2.send('list_public_rooms');
    await c2.waitFor((m) => m.type === 'public_rooms');
    c2.send('list_public_rooms');
    const errMsg = await c2.waitFor((m) => m.type === 'error');
    assert.match(errMsg.message, /Too many requests/i);

    // Disconnect c1 and verify stale session eviction removes it after TTL while keeping connected c2
    const c1Token = c1.welcome.token;
    const c2Token = c2.welcome.token;
    c1.close();
    await new Promise((r) => setTimeout(r, 40));
    assert.ok(srv.roomManager.sessions.has(c1Token));

    // Advance reaper past 500ms TTL
    srv.roomManager._reapIdleRooms(Date.now() + 1000);
    assert.equal(srv.roomManager.sessions.has(c1Token), false);
    assert.equal(srv.roomManager.sessions.has(c2Token), true);
  } finally {
    c1.close();
    c2.close();
    await srv.close();
  }
});

test('Delta chat broadcasts include chat on room entry and omit chat on mid-game state updates', async () => {
  const srv = createUnoServer({ dbPath: ':memory:' });
  await new Promise((r) => srv.httpServer.listen(0, '127.0.0.1', r));
  const { port } = srv.httpServer.address();

  const solo = await connectClient(port, 'DeltaHero');
  try {
    solo.send('create_bot_game', { botCount: 1, difficulty: 'smart' });
    const initial = await solo.waitFor(
      (m) => m.type === 'room_state' && m.room.status === 'playing'
    );
    assert.ok(Array.isArray(initial.room.chat));
    assert.ok(initial.room.chat.length >= 1);

    // Mid-game action should omit room.chat
    solo.send('draw_card');
    const midGame = await solo.waitFor(
      (m) =>
        m.type === 'room_state' &&
        m.room.game &&
        m.room.game.lastAction &&
        m.room.game.lastAction.playerId === initial.room.mySeatId
    );
    assert.equal(midGame.room.chat, undefined);
  } finally {
    solo.close();
    await srv.close();
  }
});


test('Health diagnostics, mid-game bot seat takeover, random vote rematch, and streaks/sync restore work end-to-end', async () => {
  const srv = createUnoServer({ dbPath: ':memory:' });
  await new Promise((r) => srv.httpServer.listen(0, '127.0.0.1', r));
  const { port } = srv.httpServer.address();

  const p1 = await connectClient(port, 'AcePlayer');
  const p2 = await connectClient(port, 'BetaPlayer');
  const watcher = await connectClient(port, 'DropInFriend');

  try {
    // 1. Extended /api/health diagnostics
    const healthRes = await fetch(`http://127.0.0.1:${port}/api/health`);
    const health = await healthRes.json();
    assert.equal(health.engine, 'node');
    assert.ok(health.roomsByMode && typeof health.wsClients === 'number');

    // 2. Random matchmaking -> finish round -> vote rematch requires both human players
    p1.send('join_matchmaking', { preferredSize: 2 });
    p2.send('join_matchmaking', { preferredSize: 2 });
    const matchState1 = await p1.waitFor((m) => m.type === 'room_state' && m.room.status === 'playing');
    await p2.waitFor((m) => m.type === 'room_state' && m.room.status === 'playing');
    const randRoomId = matchState1.room.id;

    const randRoom = srv.roomManager.rooms.get(randRoomId);
    randRoom.game.discardPile = [{ id: 'top1', color: 'red', value: '5' }];
    randRoom.game.activeColor = 'red';
    randRoom.game.currentIndex = 0;
    randRoom.game.players[0].hand = [
      { id: 'd2', color: 'red', value: 'draw2' },
      { id: 'win1', color: 'blue', value: 'draw2' },
    ];
    p1.send('play_card', { cardId: 'd2' });
    await p1.waitFor((m) => m.type === 'room_state' && m.room.game.pendingDrawCount === 2);
    // Win directly for clean streak + maxStack check
    randRoom.game.currentIndex = 0;
    randRoom.game.pendingDrawCount = 0;
    randRoom.game.players[0].hand = [{ id: 'win1', color: 'red', value: '9' }];
    randRoom.game.players[0].saidUno = true;
    randRoom.game.players[0].unoVulnerable = false;
    p1.send('play_card', { cardId: 'win1' });
    await p1.waitFor((m) => m.type === 'room_state' && m.room.status === 'finished');

    // First vote updates rematchVotes without starting yet
    p1.send('rematch');
    const votedState = await p2.waitFor(
      (m) => m.type === 'room_state' && Array.isArray(m.room.rematchVotes) && m.room.rematchVotes.length === 1
    );
    assert.equal(votedState.room.status, 'finished');

    // Second vote launches fresh round
    p2.send('rematch');
    const restarted = await p1.waitFor((m) => m.type === 'room_state' && m.room.status === 'playing');
    assert.equal(restarted.room.id, randRoomId);

    // 3. Spectator mid-game takes over a Robot seat cleanly
    p1.send('leave_room');
    p2.send('leave_room');
    await p1.waitFor((m) => m.type === 'left_room');

    p1.send('create_room', { settings: { maxPlayers: 3, isPublic: false } });
    const friendCreated = await p1.waitFor(
      (m) => m.type === 'room_state' && m.room.mode === 'friends' && m.room.status === 'waiting'
    );
    const friendRoomId = friendCreated.room.id;
    p1.send('add_bot', { difficulty: 'smart' });
    p1.send('add_bot', { difficulty: 'smart' });
    await p1.waitFor((m) => m.type === 'room_state' && m.room.seats.length === 3);
    p1.send('start_game');
    await p1.waitFor((m) => m.type === 'room_state' && m.room.status === 'playing');

    watcher.send('join_room', { roomId: friendRoomId });
    await watcher.waitFor((m) => m.type === 'room_state' && m.room.isSpectator === true);

    watcher.send('join_seat');
    const takenSeat = await watcher.waitFor(
      (m) => m.type === 'room_state' && m.room.isSpectator === false
    );
    assert.equal(takenSeat.room.spectators.length, 0);
    const myPlayer = takenSeat.room.game.players.find((pl) => pl.id === takenSeat.room.mySeatId);
    assert.ok(Array.isArray(myPlayer.hand) && myPlayer.hand.length >= 1);

    // 4. Streak + Biggest Stack persisted & restorable via switch_token
    const p1Token = p1.welcome.token;
    const stats = srv.statsStore.getPlayerStats(p1Token);
    assert.equal(stats.wins, 1);
    assert.equal(stats.current_streak, 1);
    assert.equal(stats.best_streak, 1);
    assert.ok(stats.biggest_stack >= 2);

    const freshDevice = await connectClient(port, 'NewBrowser');
    try {
      freshDevice.send('switch_token', { token: p1Token });
      const restored = await freshDevice.waitFor(
        (m) => m.type === 'welcome' && m.restored === true
      );
      assert.equal(restored.token, p1Token);
      assert.equal(restored.myStats.wins, 1);
      assert.equal(restored.myStats.best_streak, 1);
    } finally {
      freshDevice.close();
    }
  } finally {
    p1.close();
    p2.close();
    watcher.close();
    await srv.close();
  }
});


test('Ping/pong RTT echo, bot persona rules, badges, and priority reclaim after 45s takeover', async () => {
  const srv = createUnoServer({ dbPath: ':memory:' });
  await new Promise((r) => srv.httpServer.listen(0, '127.0.0.1', r));
  const { port } = srv.httpServer.address();

  const alice = await connectClient(port, 'Alice');
  const bob = await connectClient(port, 'Bob');
  const aliceToken = alice.welcome.token;
  const bobToken = bob.welcome.token;

  try {
    // 1. /qr.js served cleanly
    const qrRes = await fetch(`http://127.0.0.1:${port}/qr.js`);
    assert.equal(qrRes.status, 200);
    assert.match(await qrRes.text(), /UnoQR/);

    // 2. WebSocket ping -> pong echo
    alice.send('ping', { ts: 98765 });
    const pong = await alice.waitFor((m) => m.type === 'pong');
    assert.equal(pong.ts, 98765);

    // 3. Bluff Buster + Comeback Kid + First Win badges + 45s bot takeover reclaim
    alice.send('create_room', { settings: { maxPlayers: 2, turnTimeSec: 0, challengeWild4: true } });
    const created = await alice.waitFor((m) => m.type === 'room_state');
    const roomId = created.room.id;

    bob.send('join_room', { roomId });
    await bob.waitFor((m) => m.type === 'room_state' && m.room.seats.length === 2);

    alice.send('start_game');
    await alice.waitFor((m) => m.type === 'room_state' && m.room.status === 'playing');

    const room = srv.roomManager.rooms.get(roomId);
    // Alice bluffs Wild+4 while holding Red 9 -> Bob challenges and unlocks bluff_buster!
    room.game.discardPile = [{ id: 't0', color: 'red', value: '3' }];
    room.game.activeColor = 'red';
    room.game.currentIndex = 0;
    room.game.players[0].hand = [
      { id: 'w4', color: 'wild', value: 'wild4' },
      { id: 'r9', color: 'red', value: '9' },
      { id: 'r8', color: 'red', value: '8' },
    ];
    room.game.players[1].hand = [
      { id: 'b1', color: 'blue', value: '1' },
      { id: 'b2', color: 'blue', value: '2' },
    ];
    alice.send('play_card', { cardId: 'w4', chosenColor: 'blue' });
    await bob.waitFor((m) => m.type === 'room_state' && m.room.game && m.room.game.pendingWild4Challenge);

    bob.send('challenge_wild4');
    await bob.waitFor(
      (m) =>
        m.type === 'room_state' &&
        m.room.game &&
        m.room.game.lastAction &&
        m.room.game.lastAction.type === 'challenge_won'
    );

    const bobStatsAfterBluff = srv.statsStore.getPlayerStats(bobToken);
    assert.ok(bobStatsAfterBluff.badges.includes('bluff_buster'));

    // Disconnect Bob and trigger 45s bot takeover -> Bob reconnects with original token & reclaims seat!
    bob.close();
    await new Promise((r) => setTimeout(r, 40));
    srv.roomManager._evictDisconnectedSeat(roomId, bobToken);
    assert.equal(room.seats[1].isBot, true);
    assert.equal(room.seats[1].formerToken, bobToken);

    const bobReconnected = await new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      const msgs = [];
      ws.addEventListener('message', (ev) => msgs.push(JSON.parse(ev.data)));
      ws.addEventListener('open', () => ws.send(JSON.stringify({ type: 'hello', token: bobToken, name: 'Bob' })));
      ws.addEventListener('error', reject);
      setTimeout(() => resolve({ ws, msgs }), 120);
    });
    try {
      const reclaimedState = bobReconnected.msgs.find((m) => m.type === 'room_state');
      assert.ok(reclaimedState);
      assert.equal(reclaimedState.room.isSpectator, false);
      assert.equal(room.seats[1].isBot, false);
      assert.equal(room.seats[1].token, bobToken);
    } finally {
      bobReconnected.ws.close();
    }

    // Alice reaches maxHandSize >= 10 then wins -> earns comeback_kid & first_win
    room.game.currentIndex = 0;
    room.game.players[0].maxHandSize = 11;
    room.game.players[0].hand = [{ id: 'win_last', color: 'blue', value: '7' }];
    room.game.players[0].saidUno = true;
    room.game.players[0].unoVulnerable = false;
    room.game.activeColor = 'blue';
    alice.send('play_card', { cardId: 'win_last' });
    await alice.waitFor((m) => m.type === 'room_state' && m.room.status === 'finished');

    const aliceStats = srv.statsStore.getPlayerStats(aliceToken);
    assert.ok(aliceStats.badges.includes('first_win'));
    assert.ok(aliceStats.badges.includes('comeback_kid'));
  } finally {
    alice.close();
    bob.close();
    await srv.close();
  }
});

test('Malformed URLs, oversized WS fragments, short tokens, host eviction takeover, and multi-UNO timers behave safely', async () => {
  const net = require('node:net');
  const crypto = require('node:crypto');
  const srv = createUnoServer({ dbPath: ':memory:' });
  await new Promise((r) => srv.httpServer.listen(0, '127.0.0.1', r));
  const { port } = srv.httpServer.address();

  try {
    // 1. Malformed HTTP request URL returns 400 Bad Request instead of crashing server
    const httpResp = await new Promise((resolve, reject) => {
      const sock = net.connect(port, '127.0.0.1', () => {
        sock.write('GET http://[::1/bad HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n');
      });
      let out = '';
      sock.on('data', (d) => { out += d.toString(); });
      sock.on('end', () => resolve(out));
      sock.on('error', reject);
    });
    assert.match(httpResp, /^HTTP\/1\.1 400 /);

    // 2. Malformed WS upgrade URL returns 400 Bad Request cleanly
    const wsUpgradeResp = await new Promise((resolve, reject) => {
      const sock = net.connect(port, '127.0.0.1', () => {
        const key = crypto.randomBytes(16).toString('base64');
        sock.write(
          `GET http://[::1/ws HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`
        );
      });
      let out = '';
      sock.on('data', (d) => { out += d.toString(); });
      sock.on('end', () => resolve(out));
      sock.on('error', reject);
    });
    assert.match(wsUpgradeResp, /^HTTP\/1\.1 400 /);

    // 3. Oversized fragmented WebSocket payload (>1MB) is closed without crashing server
    await new Promise((resolve, reject) => {
      const sock = net.connect(port, '127.0.0.1', () => {
        const key = crypto.randomBytes(16).toString('base64');
        sock.write(
          `GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`
        );
      });
      let upgraded = false;
      sock.on('data', (chunk) => {
        if (!upgraded && chunk.toString().includes('101 Switching Protocols')) {
          upgraded = true;
          const sendMaskedFrag = (fin, opcode, payloadLen) => {
            const mask = crypto.randomBytes(4);
            const hdr = Buffer.alloc(14);
            hdr[0] = (fin ? 0x80 : 0x00) | opcode;
            hdr[1] = 0x80 | 127;
            hdr.writeBigUInt64BE(BigInt(payloadLen), 2);
            mask.copy(hdr, 10);
            const zeros = Buffer.alloc(payloadLen); // already XORed with mask below
            for (let i = 0; i < payloadLen; i++) zeros[i] = mask[i % 4];
            sock.write(Buffer.concat([hdr, zeros]));
          };
          sendMaskedFrag(false, 0x1, 600 * 1024);
          sendMaskedFrag(true, 0x0, 600 * 1024);
        }
      });
      sock.on('close', resolve);
      sock.on('error', () => resolve());
      setTimeout(() => reject(new Error('Expected server to close oversized fragmented WS')), 2000);
    });

    // 4. Short hello token + Host eviction transfers hostId + say_uno keeps peer UNO timer
    const host = await connectClient(port, 'HostUser');
    const guest = await connectClient(port, 'GuestUser');
    const shortWs = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const shortWelcome = await new Promise((resolve, reject) => {
      shortWs.addEventListener('open', () => shortWs.send(JSON.stringify({ type: 'hello', token: 'ab', name: '' })));
      shortWs.addEventListener('message', (ev) => {
        const m = JSON.parse(ev.data);
        if (m.type === 'welcome') resolve(m);
      });
      shortWs.addEventListener('error', reject);
    });
    assert.equal(shortWelcome.token, 'ab');
    assert.equal(shortWelcome.profile.name, 'Player-AB');
    shortWs.close();

    host.send('create_room', { settings: { maxPlayers: 3, turnTimeSec: 0, unoGraceMs: 250 } });
    const created = await host.waitFor((m) => m.type === 'room_state');
    const roomId = created.room.id;
    guest.send('join_room', { roomId });
    await guest.waitFor((m) => m.type === 'room_state' && m.room.seats.length === 2);

    const p3 = await connectClient(port, 'ThirdUser');
    p3.send('join_room', { roomId });
    await p3.waitFor((m) => m.type === 'room_state' && m.room.seats.length === 3);

    host.send('start_game');
    await guest.waitFor((m) => m.type === 'room_state' && m.room.status === 'playing');

    const room = srv.roomManager.rooms.get(roomId);
    // Two players both unoVulnerable: p1 shouts UNO, p3 timer MUST survive
    room.game.players[0].hand = [{ id: 'a1', color: 'red', value: '1' }];
    room.game.players[0].unoVulnerable = true;
    room.game.players[0].unoDeadlineAt = Date.now() + 5000;
    room.game.players[2].hand = [{ id: 'c1', color: 'blue', value: '2' }];
    room.game.players[2].unoVulnerable = true;
    room.game.players[2].unoDeadlineAt = Date.now() + 5000;
    srv.roomManager._syncUnoTimers(room);
    host.send('say_uno');
    await guest.waitFor(
      (m) => m.type === 'room_state' && m.room.game && m.room.game.players[0] && m.room.game.players[0].saidUno === true
    );
    assert.equal(room.unoTimers.has(room.seats[2].id), true);

    // Host disconnects and is evicted -> remaining human becomes host!
    host.close();
    await new Promise((r) => setTimeout(r, 40));
    srv.roomManager._evictDisconnectedSeat(roomId, host.welcome.token);
    const updatedState = await guest.waitFor((m) => m.type === 'room_state' && m.room.hostId === room.seats[1].id);
    assert.equal(updatedState.room.hostId, room.seats[1].id);

    guest.close();
    p3.close();
  } finally {
    await srv.close();
  }
});

test('Supports 6-player bot games, 6-seat custom rooms, and 6-player matchmaking queues', async () => {
  const srv = createUnoServer({ dbPath: ':memory:' });
  await new Promise((r) => srv.httpServer.listen(0, '127.0.0.1', r));
  const { port } = srv.httpServer.address();

  const solo = await connectClient(port, 'SixSolo');
  const host = await connectClient(port, 'SixHost');
  const queueClient = await connectClient(port, 'SixQueue');

  try {
    // 1. Play vs 5 Robots (6 players total)
    solo.send('create_bot_game', { botCount: 5, difficulty: 'smart' });
    const botState = await solo.waitFor(
      (m) => m.type === 'room_state' && m.room.status === 'playing' && m.room.seats.length === 6
    );
    assert.equal(botState.room.settings.maxPlayers, 6);
    assert.equal(botState.room.game.players.length, 6);
    const botNames = botState.room.seats.filter((s) => s.isBot).map((s) => s.name);
    assert.equal(new Set(botNames).size, 5);

    // 2. Friend room up to 6 players
    host.send('create_room', { settings: { maxPlayers: 6, isPublic: false } });
    const created = await host.waitFor((m) => m.type === 'room_state');
    assert.equal(created.room.settings.maxPlayers, 6);
    for (let i = 0; i < 5; i++) {
      host.send('add_bot', { difficulty: 'smart' });
    }
    const fullRoom = await host.waitFor((m) => m.type === 'room_state' && m.room.seats.length === 6);
    assert.equal(fullRoom.room.seats.length, 6);

    // 3. Matchmaking with preferredSize 6 + fill with bots
    queueClient.send('join_matchmaking', { preferredSize: 6 });
    const mm = await queueClient.waitFor((m) => m.type === 'matchmaking_status' && m.inQueue);
    assert.equal(mm.preferredSize, 6);
    queueClient.send('fill_matchmaking_with_bots');
    const filled = await queueClient.waitFor(
      (m) => m.type === 'room_state' && m.room.status === 'playing' && m.room.seats.length === 6
    );
    assert.equal(filled.room.game.players.length, 6);
  } finally {
    solo.close();
    host.close();
    queueClient.close();
    await srv.close();
  }
});
