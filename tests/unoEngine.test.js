'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const uno = require('../src/unoEngine');

function makePlayers(count = 2) {
  return Array.from({ length: count }, (_, i) => ({
    id: `p${i + 1}`,
    name: `Player ${i + 1}`,
    isBot: false,
    avatar: '🦊',
  }));
}

test('createDeck produces standard 108 UNO cards', () => {
  const deck = uno.createDeck();
  assert.equal(deck.length, 108);
  const wilds = deck.filter((c) => c.value === 'wild');
  const wild4s = deck.filter((c) => c.value === 'wild4');
  const zeros = deck.filter((c) => c.value === '0');
  assert.equal(wilds.length, 4);
  assert.equal(wild4s.length, 4);
  assert.equal(zeros.length, 4);
});

test('createGame deals starting hands and sets activeColor from opening number card', () => {
  const game = uno.createGame(makePlayers(3), { startingHandSize: 7 });
  assert.equal(game.players.length, 3);
  for (const p of game.players) {
    assert.equal(p.hand.length, 7);
  }
  assert.equal(game.discardPile.length, 1);
  assert.ok(/^[0-9]$/.test(game.discardPile[0].value));
  assert.equal(game.activeColor, game.discardPile[0].color);
  assert.equal(game.drawPile.length, 108 - 21 - 1);
});

test('2-player Reverse acts as Skip and keeps turn on current player', () => {
  const game = uno.createGame(makePlayers(2));
  game.discardPile = [{ id: 'top', color: 'red', value: '5' }];
  game.activeColor = 'red';
  game.currentIndex = 0;
  game.players[0].hand = [
    { id: 'rev', color: 'red', value: 'reverse' },
    { id: 'c2', color: 'blue', value: '3' },
    { id: 'c3', color: 'green', value: '8' },
  ];

  const res = uno.playCard(game, 'p1', 'rev');
  assert.equal(res.ok, true);
  assert.equal(uno.getCurrentPlayer(game).id, 'p1');
});

test('3-player Reverse flips direction and advances to previous player', () => {
  const game = uno.createGame(makePlayers(3));
  game.discardPile = [{ id: 'top', color: 'blue', value: '4' }];
  game.activeColor = 'blue';
  game.currentIndex = 0;
  game.direction = 1;
  game.players[0].hand = [
    { id: 'rev', color: 'blue', value: 'reverse' },
    { id: 'c2', color: 'red', value: '2' },
    { id: 'c3', color: 'green', value: '9' },
  ];

  const res = uno.playCard(game, 'p1', 'rev');
  assert.equal(res.ok, true);
  assert.equal(game.direction, -1);
  assert.equal(uno.getCurrentPlayer(game).id, 'p3');
});

test('Stacking +2 allows stacking another +2 or forcing draw when player draws', () => {
  const game = uno.createGame(makePlayers(2), { stacking: true });
  game.discardPile = [{ id: 'top', color: 'green', value: '7' }];
  game.activeColor = 'green';
  game.currentIndex = 0;
  game.players[0].hand = [
    { id: 'd2a', color: 'green', value: 'draw2' },
    { id: 'x1', color: 'red', value: '1' },
    { id: 'x2', color: 'blue', value: '2' },
  ];
  game.players[1].hand = [
    { id: 'd2b', color: 'yellow', value: 'draw2' },
    { id: 'y1', color: 'red', value: '4' },
    { id: 'y2', color: 'red', value: '5' },
  ];

  assert.equal(uno.playCard(game, 'p1', 'd2a').ok, true);
  assert.equal(game.pendingDrawCount, 2);
  assert.equal(uno.getCurrentPlayer(game).id, 'p2');
  assert.deepEqual(uno.getPlayableCardIds(game, 'p2'), ['d2b']);

  assert.equal(uno.playCard(game, 'p2', 'd2b').ok, true);
  assert.equal(game.pendingDrawCount, 4);
  assert.equal(uno.getCurrentPlayer(game).id, 'p1');

  const drawRes = uno.drawCard(game, 'p1');
  assert.equal(drawRes.ok, true);
  assert.equal(drawRes.drawn.length, 4);
  assert.equal(game.pendingDrawCount, 0);
  assert.equal(game.players[0].hand.length, 6);
});

test('UNO! button pre-call protects player at 1 card and allows winning cleanly', () => {
  const game = uno.createGame(makePlayers(2));
  game.discardPile = [{ id: 'top', color: 'red', value: '3' }];
  game.activeColor = 'red';
  game.currentIndex = 0;
  game.players[0].hand = [
    { id: 'a1', color: 'red', value: '6' },
    { id: 'a2', color: 'red', value: '9' },
  ];

  const unoRes = uno.sayUno(game, 'p1');
  assert.equal(unoRes.ok, true);

  const play1 = uno.playCard(game, 'p1', 'a1');
  assert.equal(play1.ok, true);
  assert.equal(game.players[0].hand.length, 1);
  assert.equal(game.players[0].saidUno, true);
  assert.equal(game.players[0].unoVulnerable, false);

  // Advance p2 back to p1 by having p2 draw non-playable card
  game.players[1].hand = [{ id: 'b1', color: 'blue', value: '1' }];
  game.drawPile.push({ id: 'np', color: 'yellow', value: '2' });
  uno.drawCard(game, 'p2');

  const play2 = uno.playCard(game, 'p1', 'a2');
  assert.equal(play2.ok, true);
  assert.equal(game.winnerId, 'p1');
});

test('Failing to press UNO! button triggers +2 card penalty after grace window', () => {
  const game = uno.createGame(makePlayers(2), { unoGraceMs: 4000 });
  game.discardPile = [{ id: 'top', color: 'blue', value: '5' }];
  game.activeColor = 'blue';
  game.currentIndex = 0;
  game.players[0].hand = [
    { id: 'a1', color: 'blue', value: '8' },
    { id: 'a2', color: 'blue', value: '2' },
  ];

  const t0 = 10000;
  const playRes = uno.playCard(game, 'p1', 'a1', null, t0);
  assert.equal(playRes.ok, true);
  assert.equal(game.players[0].hand.length, 1);
  assert.equal(game.players[0].unoVulnerable, true);

  // Before deadline: no penalty yet
  assert.equal(uno.checkExpiredUnoPenalties(game, t0 + 2500).length, 0);
  assert.equal(game.players[0].hand.length, 1);

  // After deadline: +2 penalty cards!
  const penalties = uno.checkExpiredUnoPenalties(game, t0 + 4001);
  assert.equal(penalties.length, 1);
  assert.equal(game.players[0].hand.length, 3);
  assert.equal(game.players[0].unoVulnerable, false);
});

test('Pressing UNO! within grace window clears vulnerability, and Catch UNO! penalizes if unpressed', () => {
  const game = uno.createGame(makePlayers(2), { unoGraceMs: 5000 });
  game.discardPile = [{ id: 'top', color: 'yellow', value: '4' }];
  game.activeColor = 'yellow';
  game.currentIndex = 0;
  game.players[0].hand = [
    { id: 'a1', color: 'yellow', value: '7' },
    { id: 'a2', color: 'yellow', value: '9' },
  ];

  const t0 = 20000;
  uno.playCard(game, 'p1', 'a1', null, t0);
  assert.equal(game.players[0].unoVulnerable, true);

  // p1 presses UNO! in time
  const sayRes = uno.sayUno(game, 'p1', t0 + 1500);
  assert.equal(sayRes.ok, true);
  assert.equal(game.players[0].unoVulnerable, false);
  assert.equal(game.players[0].saidUno, true);

  // Catch attempt now fails
  const catchFail = uno.applyUnoPenalty(game, 'p1', 'Player 2', t0 + 1800);
  assert.equal(catchFail.ok, false);

  // Now simulate p2 dropping to 1 card and getting caught
  game.currentIndex = 1;
  game.players[1].hand = [
    { id: 'b1', color: 'yellow', value: '1' },
    { id: 'b2', color: 'green', value: '1' },
  ];
  uno.playCard(game, 'p2', 'b1', null, t0 + 2000);
  assert.equal(game.players[1].unoVulnerable, true);

  const catchOk = uno.applyUnoPenalty(game, 'p2', 'Player 1', t0 + 2200);
  assert.equal(catchOk.ok, true);
  assert.equal(game.players[1].hand.length, 3);
});

test('Playing final card without pressing UNO! gives +2 penalty instead of winning', () => {
  const game = uno.createGame(makePlayers(2), { unoGraceMs: 5000 });
  game.discardPile = [{ id: 'top', color: 'red', value: '2' }];
  game.activeColor = 'red';
  game.currentIndex = 0;
  game.players[0].hand = [
    { id: 'rev', color: 'red', value: 'reverse' },
    { id: 'last', color: 'red', value: '9' },
  ];

  // Play reverse without pressing UNO -> still p1's turn, 1 card, unoVulnerable = true
  uno.playCard(game, 'p1', 'rev', null, 5000);
  assert.equal(uno.getCurrentPlayer(game).id, 'p1');
  assert.equal(game.players[0].unoVulnerable, true);

  // Try to play final card without pressing UNO!
  const res = uno.playCard(game, 'p1', 'last', null, 5500);
  assert.equal(res.ok, true);
  assert.equal(res.penalizedForNoUno, true);
  assert.equal(game.winnerId, null);
  assert.equal(game.players[0].hand.length, 3);
});

test('Wild +4 Challenge catches bluffs (+4 to offender) and penalizes failed challenges (+6 to victim)', () => {
  // Case 1: Bluff caught
  const game1 = uno.createGame(makePlayers(2), { challengeWild4: true, stacking: false });
  game1.discardPile = [{ id: 'top', color: 'red', value: '3' }];
  game1.activeColor = 'red';
  game1.currentIndex = 0;
  game1.players[0].hand = [
    { id: 'w4', color: 'wild', value: 'wild4' },
    { id: 'r1', color: 'red', value: '9' },
  ];
  game1.players[1].hand = [{ id: 'b1', color: 'blue', value: '5' }, { id: 'b2', color: 'blue', value: '6' }];

  uno.playCard(game1, 'p1', 'w4', 'blue');
  assert.ok(game1.pendingWild4Challenge);
  const serialized = uno.serializeGameForPlayer(game1, 'p2');
  assert.equal(serialized.pendingWild4Challenge.hadMatchingColor, undefined);

  const chWin = uno.challengeWild4(game1, 'p2');
  assert.equal(chWin.ok, true);
  assert.equal(chWin.wonChallenge, true);
  assert.equal(game1.players[0].hand.length, 5); // 1 left + 4 drawn
  assert.equal(uno.getCurrentPlayer(game1).id, 'p2');

  // Case 2: Legal Wild +4 (no matching red card) -> challenger draws 6
  const game2 = uno.createGame(makePlayers(2), { challengeWild4: true, stacking: false });
  game2.discardPile = [{ id: 'top', color: 'red', value: '3' }];
  game2.activeColor = 'red';
  game2.currentIndex = 0;
  game2.players[0].hand = [
    { id: 'w4', color: 'wild', value: 'wild4' },
    { id: 'g1', color: 'green', value: '9' },
  ];
  game2.players[1].hand = [{ id: 'b1', color: 'blue', value: '5' }, { id: 'b2', color: 'blue', value: '6' }];

  uno.playCard(game2, 'p1', 'w4', 'yellow');
  const chLose = uno.challengeWild4(game2, 'p2');
  assert.equal(chLose.ok, true);
  assert.equal(chLose.wonChallenge, false);
  assert.equal(game2.players[1].hand.length, 8); // 2 + 6 drawn
  assert.equal(uno.getCurrentPlayer(game2).id, 'p1');
});

test('7-0 house rules rotate all hands on 0 and swap chosen hands on 7', () => {
  const game = uno.createGame(makePlayers(3), { sevenZero: true });
  game.discardPile = [{ id: 'top', color: 'blue', value: '2' }];
  game.activeColor = 'blue';
  game.currentIndex = 0;
  game.direction = 1;
  game.players[0].hand = [{ id: 'z', color: 'blue', value: '0' }, { id: 'p1_card', color: 'red', value: '1' }];
  game.players[1].hand = [{ id: 'p2_card', color: 'green', value: '4' }, { id: 'p2_b', color: 'green', value: '5' }];
  game.players[2].hand = [{ id: 'p3_card', color: 'yellow', value: '8' }, { id: 'p3_b', color: 'yellow', value: '9' }];

  uno.playCard(game, 'p1', 'z');
  // Rotated clockwise: p1 gets p3's hand, p2 gets p1's remaining, p3 gets p2's
  assert.equal(game.players[0].hand[0].id, 'p3_card');
  assert.equal(game.players[1].hand[0].id, 'p1_card');
  assert.equal(game.players[2].hand[0].id, 'p2_card');

  // Now p2 plays a 7 and swaps with p1
  game.currentIndex = 1;
  game.players[1].hand = [{ id: 'sev', color: 'yellow', value: '7' }, { id: 'keep2', color: 'red', value: '3' }];
  game.activeColor = 'yellow';
  uno.playCard(game, 'p2', 'sev', null, Date.now(), { swapTargetId: 'p1' });
  assert.equal(game.players[1].hand[0].id, 'p3_card');
  assert.equal(game.players[0].hand[0].id, 'keep2');
});

test('Jump-In rule allows out-of-turn exact duplicate play', () => {
  const game = uno.createGame(makePlayers(3), { jumpIn: true });
  game.discardPile = [{ id: 'top', color: 'green', value: '6' }];
  game.activeColor = 'green';
  game.currentIndex = 0;
  game.players[2].hand = [
    { id: 'dup', color: 'green', value: '6' },
    { id: 'other', color: 'red', value: '2' },
  ];

  assert.deepEqual(uno.getJumpableCardIds(game, 'p3'), ['dup']);
  const res = uno.jumpInCard(game, 'p3', 'dup');
  assert.equal(res.ok, true);
  assert.equal(game.players[2].hand.length, 1);
  assert.equal(uno.getCurrentPlayer(game).id, 'p1');
});


test('Draw-Until-Playable keeps drawing until finding a playable card and records history', () => {
  const game = uno.createGame(makePlayers(2), { drawUntilPlayable: true });
  game.discardPile = [{ id: 'top', color: 'red', value: '5' }];
  game.activeColor = 'red';
  game.currentIndex = 0;
  game.players[0].hand = [{ id: 'h1', color: 'blue', value: '9' }];
  // drawPile pops from the end, so put 2 unplayable blue cards last and 1 red card underneath
  game.drawPile = [
    { id: 'd_match', color: 'red', value: '1' },
    { id: 'd_miss2', color: 'yellow', value: '3' },
    { id: 'd_miss1', color: 'green', value: '8' },
  ];

  const res = uno.drawCard(game, 'p1');
  assert.equal(res.ok, true);
  assert.equal(res.canPlayDrawn, true);
  assert.equal(res.drawn.length, 3);
  assert.equal(game.drawnCardId, 'd_match');
  assert.equal(game.players[0].hand.length, 4);
  assert.ok(Array.isArray(game.history) && game.history.length >= 2);
});


test('Bot archetypes (bluffer and hoarder) follow distinct card strategies', () => {
  const players = [
    { id: 'b1', name: 'BluffBot', isBot: true, difficulty: 'bluffer', avatar: '🤖' },
    { id: 'h1', name: 'HoardBot', isBot: true, difficulty: 'hoarder', avatar: '🦾' },
  ];
  const g1 = uno.createGame(players);
  g1.discardPile = [{ id: 'top', color: 'red', value: '5' }];
  g1.activeColor = 'red';
  g1.currentIndex = 0;
  g1.players[0].hand = [
    { id: 'r2', color: 'red', value: '2' },
    { id: 'w4', color: 'wild', value: 'wild4' },
  ];
  const bluffMove = uno.chooseBotMove(g1, 'b1');
  assert.equal(bluffMove.cardId, 'w4');

  const g2 = uno.createGame(players);
  g2.discardPile = [{ id: 'top', color: 'red', value: '5' }];
  g2.activeColor = 'red';
  g2.currentIndex = 1;
  g2.players[1].hand = [
    { id: 'r_d2', color: 'red', value: 'draw2' },
    { id: 'r_9', color: 'red', value: '9' },
  ];
  // With opponent at 7 cards, hoarder saves draw2 and sheds high number 9
  const calmMove = uno.chooseBotMove(g2, 'h1');
  assert.equal(calmMove.cardId, 'r_9');

  // With opponent down to 2 cards, hoarder unleashes draw2
  g2.players[0].hand = [
    { id: 'x1', color: 'blue', value: '1' },
    { id: 'x2', color: 'green', value: '2' },
  ];
  const urgentMove = uno.chooseBotMove(g2, 'h1');
  assert.equal(urgentMove.cardId, 'r_d2');
});

test('UnoQR generates valid QR matrix with finder patterns and SVG markup', () => {
  const qr = require('../public/qr');
  const mat = qr.generateMatrix('http://localhost:3000/?room=ABC123');
  assert.ok(mat.length >= 25 && mat.length % 2 === 1);
  // Top-left 7x7 finder corners & center 3x3 solid
  assert.equal(mat[0][0], 1);
  assert.equal(mat[0][6], 1);
  assert.equal(mat[6][0], 1);
  assert.equal(mat[3][3], 1);
  assert.equal(mat[1][1], 0);
  // Dark module at (size - 8, 8)
  assert.equal(mat[mat.length - 8][8], 1);

  const svg = qr.toSVG('http://localhost:3000/?room=ABC123', 132);
  assert.match(svg, /^<svg[^>]+viewBox=/);
  assert.match(svg, /<path d="M/);
});

test('Jump-In UNO penalty preserves turn order without hijacking turn', () => {
  const game = uno.createGame(makePlayers(3), { jumpIn: true });
  game.discardPile = [{ id: 'top', color: 'green', value: '6' }];
  game.activeColor = 'green';
  game.currentIndex = 0; // P1's turn
  game.players[2].hand = [{ id: 'dup_last', color: 'green', value: '6' }]; // P3 has 1 card, didn't say UNO
  game.players[2].unoVulnerable = true;
  game.drawPile = [
    { id: 'd1', color: 'red', value: '1' },
    { id: 'd2', color: 'blue', value: '2' },
    { id: 'd3', color: 'yellow', value: '3' },
  ];

  const res = uno.jumpInCard(game, 'p3', 'dup_last');
  assert.equal(res.ok, true);
  assert.equal(res.penalizedForNoUno, true);
  assert.equal(game.winnerId, null);
  assert.equal(game.players[2].hand.length, 3); // 1 unplayed final card + 2 UNO penalty
  // Turn must remain on P1, not jump to P3/P1 relative shift
  assert.equal(uno.getCurrentPlayer(game).id, 'p1');
});

test('Final-card UNO penalty resolves pending draw stack and Wild+4 stack is not flagged as bluff', () => {
  // 1) Final-card +2 with unpressed UNO resolves pendingDrawCount onto offender instead of leaving it stranded
  const g1 = uno.createGame(makePlayers(2), { stacking: true });
  g1.discardPile = [{ id: 'top_d2', color: 'red', value: 'draw2' }];
  g1.activeColor = 'red';
  g1.currentIndex = 0;
  g1.pendingDrawCount = 2;
  g1.players[0].hand = [{ id: 'last_d2', color: 'red', value: 'draw2' }];
  g1.players[0].unoVulnerable = true;
  g1.players[1].hand = [{ id: 'p2_1', color: 'blue', value: '4' }];
  g1.drawPile = [
    { id: 'd1', color: 'blue', value: '1' },
    { id: 'd2', color: 'green', value: '2' },
    { id: 'd3', color: 'yellow', value: '3' },
    { id: 'd4', color: 'red', value: '4' },
    { id: 'd5', color: 'blue', value: '5' },
    { id: 'd6', color: 'green', value: '6' },
  ];
  const r1 = uno.playCard(g1, 'p1', 'last_d2');
  assert.equal(r1.ok, true);
  assert.equal(r1.penalizedForNoUno, true);
  assert.equal(g1.pendingDrawCount, 0);
  assert.equal(g1.pendingWild4Challenge, null);
  assert.equal(g1.players[0].hand.length, 5); // 1 kept + 2 UNO penalty + 2 unresolved stack

  // 2) Stacking Wild+4 onto an active +4 stack while holding activeColor is legal (not a bluff)
  const g2 = uno.createGame(makePlayers(2), { stacking: true, challengeWild4: true });
  g2.discardPile = [{ id: 'top_w4', color: 'wild', value: 'wild4' }];
  g2.activeColor = 'red';
  g2.currentIndex = 0;
  g2.pendingDrawCount = 4;
  g2.players[0].hand = [
    { id: 'my_w4', color: 'wild', value: 'wild4' },
    { id: 'my_r2', color: 'red', value: '2' },
  ];
  g2.players[1].hand = [{ id: 'p2_a', color: 'blue', value: '7' }];
  const r2 = uno.playCard(g2, 'p1', 'my_w4', 'blue');
  assert.equal(r2.ok, true);
  assert.ok(g2.pendingWild4Challenge);
  assert.equal(g2.pendingWild4Challenge.hadMatchingColor, false);

  const ch = uno.challengeWild4(g2, 'p2');
  assert.equal(ch.ok, true);
  assert.equal(ch.wonChallenge, false);
});

test('6-player game deals hands cleanly, reverses clockwise to p6, and rotates all 6 hands on 0', () => {
  const game = uno.createGame(makePlayers(6), { startingHandSize: 10, sevenZero: true });
  assert.equal(game.players.length, 6);
  for (const p of game.players) {
    assert.equal(p.hand.length, 10);
  }
  const totalCards =
    game.drawPile.length +
    game.discardPile.length +
    game.players.reduce((s, p) => s + p.hand.length, 0);
  assert.equal(totalCards, 108);

  game.discardPile = [{ id: 'top', color: 'blue', value: '3' }];
  game.activeColor = 'blue';
  game.currentIndex = 0;
  game.players[0].hand = [
    { id: 'rev6', color: 'blue', value: 'reverse' },
    { id: 'z6', color: 'blue', value: '0' },
    { id: 'extra_1', color: 'green', value: '9' },
  ];
  for (let i = 1; i < 6; i++) {
    game.players[i].hand = [{ id: `keep_${i + 1}`, color: 'red', value: String(i) }];
  }
  const revRes = uno.playCard(game, 'p1', 'rev6');
  assert.equal(revRes.ok, true);
  assert.equal(game.direction, -1);
  assert.equal(uno.getCurrentPlayer(game).id, 'p6');

  // Jump turn back to p1 to play 0 and rotate all 6 hands in reverse direction (-1)
  game.currentIndex = 0;
  const zeroRes = uno.playCard(game, 'p1', 'z6');
  assert.equal(zeroRes.ok, true);
  assert.equal(game.players[0].hand[0].id, 'keep_2');
  assert.equal(game.players[5].hand[0].id, 'extra_1');
});
