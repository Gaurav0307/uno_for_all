(function (root, factory) {
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = factory();
  } else {
    root.UnoEngine = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const COLORS = ['red', 'blue', 'green', 'yellow'];
  const VALUES = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9', 'skip', 'reverse', 'draw2'];
  const DEFAULT_UNO_GRACE_MS = 5000;

  function shuffle(array) {
    const arr = array.slice();
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
  }

  function createDeck() {
    const deck = [];
    let seq = 1;
    for (const color of COLORS) {
      deck.push({ id: `c_${seq++}`, color, value: '0' });
      for (let i = 1; i < VALUES.length; i++) {
        const value = VALUES[i];
        deck.push({ id: `c_${seq++}`, color, value });
        deck.push({ id: `c_${seq++}`, color, value });
      }
    }
    for (let i = 0; i < 4; i++) {
      deck.push({ id: `c_${seq++}`, color: 'wild', value: 'wild' });
      deck.push({ id: `c_${seq++}`, color: 'wild', value: 'wild4' });
    }
    return shuffle(deck);
  }

  function drawFromPile(game, count) {
    const drawn = [];
    for (let i = 0; i < count; i++) {
      if (game.drawPile.length === 0) {
        if (game.discardPile.length <= 1) break;
        const topCard = game.discardPile.pop();
        const recycled = shuffle(game.discardPile);
        game.discardPile = [topCard];
        game.drawPile = recycled;
      }
      if (game.drawPile.length > 0) {
        drawn.push(game.drawPile.pop());
      }
    }
    return drawn;
  }

  function cardPoints(card) {
    if (card.color === 'wild') return 50;
    if (card.value === 'skip' || card.value === 'reverse' || card.value === 'draw2') return 20;
    return Number(card.value) || 0;
  }

  function computeHandPoints(hand) {
    return hand.reduce((sum, card) => sum + cardPoints(card), 0);
  }

  function formatCardName(card) {
    const labels = {
      skip: 'Skip',
      reverse: 'Reverse',
      draw2: '+2',
      wild: 'Wild',
      wild4: 'Wild +4',
    };
    const val = labels[card.value] || card.value;
    if (card.color === 'wild') return val;
    return `${card.color.charAt(0).toUpperCase() + card.color.slice(1)} ${val}`;
  }

  function createGame(playerInfos, options = {}) {
    const rules = {
      startingHandSize: Math.min(10, Math.max(5, Number(options.startingHandSize) || 7)),
      stacking: options.stacking !== undefined ? Boolean(options.stacking) : true,
      challengeWild4: options.challengeWild4 !== undefined ? Boolean(options.challengeWild4) : true,
      sevenZero: Boolean(options.sevenZero),
      jumpIn: Boolean(options.jumpIn),
      drawUntilPlayable: Boolean(options.drawUntilPlayable),
      unoGraceMs: Number(options.unoGraceMs) || DEFAULT_UNO_GRACE_MS,
    };

    const deck = createDeck();
    const players = playerInfos.map((p) => ({
      id: p.id,
      name: p.name,
      isBot: Boolean(p.isBot),
      difficulty: p.difficulty || 'smart',
      avatar: p.avatar || '🎴',
      hand: [],
      saidUno: false,
      unoVulnerable: false,
      unoDeadlineAt: null,
      maxStack: 0,
      maxHandSize: rules.startingHandSize,
    }));

    for (let r = 0; r < rules.startingHandSize; r++) {
      for (const player of players) {
        player.hand.push(deck.pop());
      }
    }

    let startIndex = deck.findIndex((c) => c.color !== 'wild' && /^[0-9]$/.test(c.value));
    if (startIndex === -1) startIndex = deck.length - 1;
    const [firstCard] = deck.splice(startIndex, 1);
    const activeColor = firstCard.color === 'wild' ? COLORS[0] : firstCard.color;
    const now = Date.now();
    const startText = `Game started! Opening card is ${formatCardName(firstCard)}.`;

    return {
      players,
      drawPile: deck,
      discardPile: [firstCard],
      activeColor,
      currentIndex: 0,
      direction: 1,
      pendingDrawCount: 0,
      pendingWild4Challenge: null,
      drawnCardId: null,
      winnerId: null,
      roundScores: null,
      turnNumber: 1,
      rules,
      lastAction: {
        type: 'start',
        text: startText,
        at: now,
      },
      history: [{ type: 'start', text: startText, color: activeColor, at: now }],
    };
  }

  function pushHistory(game, type, text, color = null, at = Date.now()) {
    if (!game.history) game.history = [];
    game.history.push({
      type,
      text,
      color: color || game.activeColor || null,
      at,
    });
    if (game.history.length > 5) {
      game.history.splice(0, game.history.length - 5);
    }
  }

  function getCurrentPlayer(game) {
    return game.players[game.currentIndex];
  }

  function nextIndex(game, steps = 1) {
    const len = game.players.length;
    return (((game.currentIndex + game.direction * steps) % len) + len) % len;
  }

  function canPlayCard(card, game) {
    const topCard = game.discardPile[game.discardPile.length - 1];
    if (!topCard) return false;

    if (game.pendingDrawCount > 0) {
      if (!game.rules.stacking) return false;
      if (topCard.value === 'draw2') {
        return card.value === 'draw2' || card.value === 'wild4';
      }
      if (topCard.value === 'wild4') {
        return card.value === 'wild4';
      }
      return false;
    }

    if (card.color === 'wild') return true;
    if (card.color === game.activeColor) return true;
    if (card.value === topCard.value) return true;
    return false;
  }

  function getPlayableCardIds(game, playerId) {
    if (game.winnerId) return [];
    const current = getCurrentPlayer(game);
    if (!current || current.id !== playerId) return [];

    if (game.drawnCardId) {
      const drawnCard = current.hand.find((c) => c.id === game.drawnCardId);
      return drawnCard && canPlayCard(drawnCard, game) ? [drawnCard.id] : [];
    }

    return current.hand.filter((c) => canPlayCard(c, game)).map((c) => c.id);
  }

  function getJumpableCardIds(game, playerId) {
    if (!game.rules.jumpIn || game.winnerId) return [];
    if (game.pendingDrawCount > 0 || game.pendingWild4Challenge || game.drawnCardId) return [];
    const current = getCurrentPlayer(game);
    if (current && current.id === playerId) return [];
    const topCard = game.discardPile[game.discardPile.length - 1];
    if (!topCard || topCard.color === 'wild') return [];
    const player = game.players.find((p) => p.id === playerId);
    if (!player) return [];
    return player.hand
      .filter((c) => c.color !== 'wild' && c.color === topCard.color && c.value === topCard.value)
      .map((c) => c.id);
  }

  function resetUnoFlags(player) {
    if (player.hand.length !== 1) {
      player.saidUno = false;
      player.unoVulnerable = false;
      player.unoDeadlineAt = null;
    }
  }

  function syncSwappedUnoFlags(player) {
    if (player.hand.length === 1) {
      player.saidUno = true;
      player.unoVulnerable = false;
      player.unoDeadlineAt = null;
    } else {
      resetUnoFlags(player);
    }
  }

  function playCard(game, playerId, cardId, chosenColor = null, now = Date.now(), opts = {}) {
    if (game.winnerId) return { ok: false, error: 'Game has already ended.' };

    const current = getCurrentPlayer(game);
    if (!current || current.id !== playerId) {
      return { ok: false, error: 'It is not your turn.' };
    }

    if (game.drawnCardId && game.drawnCardId !== cardId) {
      return { ok: false, error: 'You may only play the card you just drew or pass.' };
    }

    const cardIdx = current.hand.findIndex((c) => c.id === cardId);
    if (cardIdx === -1) {
      return { ok: false, error: 'Card not found in your hand.' };
    }

    const card = current.hand[cardIdx];
    if (!canPlayCard(card, game)) {
      return { ok: false, error: 'That card cannot be played right now.' };
    }

    if (card.color === 'wild' && !COLORS.includes(chosenColor)) {
      return { ok: false, error: 'Please choose a valid color (red, blue, green, yellow).' };
    }

    // If player has 1 card left and never pressed UNO!, playing the final card triggers the +2 penalty!
    if (current.hand.length === 1 && current.unoVulnerable && !current.saidUno) {
      const penaltyRes = applyUnoPenalty(game, current.id, null, now);
      let extraStackCount = 0;
      if (game.pendingDrawCount > 0) {
        const stackDrawn = drawFromPile(game, game.pendingDrawCount);
        current.hand.push(...stackDrawn);
        current.maxHandSize = Math.max(current.maxHandSize || 0, current.hand.length);
        extraStackCount = stackDrawn.length;
      }
      game.pendingDrawCount = 0;
      game.pendingWild4Challenge = null;
      game.drawnCardId = null;
      if (!opts.jumpedIn) {
        game.currentIndex = nextIndex(game, 1);
        game.turnNumber += 1;
      }
      const msgText = extraStackCount > 0
        ? `${penaltyRes.text} (+${extraStackCount} unresolved stack)`
        : penaltyRes.text;
      return {
        ok: true,
        penalizedForNoUno: true,
        events: [{ type: 'uno_penalty', playerId: current.id, playerName: current.name, text: msgText }],
      };
    }

    const wasStacked = game.pendingDrawCount > 0;
    const prevActiveColor = game.activeColor;
    const hadMatchingColor = !wasStacked && current.hand.some((c) => c.id !== card.id && c.color === prevActiveColor);

    current.hand.splice(cardIdx, 1);
    game.discardPile.push(card);
    game.activeColor = card.color === 'wild' ? chosenColor : card.color;
    game.drawnCardId = null;

    const events = [];
    const cardLabel = formatCardName(card);
    const colorNotice = card.color === 'wild' ? ` → ${chosenColor.toUpperCase()}` : '';

    if (current.hand.length === 1) {
      if (current.saidUno) {
        current.unoVulnerable = false;
        current.unoDeadlineAt = null;
        events.push({ type: 'uno_safe', playerId: current.id, playerName: current.name });
      } else {
        current.unoVulnerable = true;
        current.unoDeadlineAt = now + game.rules.unoGraceMs;
        events.push({
          type: 'uno_vulnerable',
          playerId: current.id,
          playerName: current.name,
          deadlineAt: current.unoDeadlineAt,
        });
      }
    } else {
      resetUnoFlags(current);
    }

    if (current.hand.length === 0) {
      game.pendingWild4Challenge = null;
      game.pendingDrawCount = 0;
      game.winnerId = current.id;
      const totalWon = game.players.reduce(
        (sum, p) => (p.id === current.id ? sum : sum + computeHandPoints(p.hand)),
        0
      );
      game.roundScores = game.players.map((p) => ({
        id: p.id,
        name: p.name,
        avatar: p.avatar,
        isBot: p.isBot,
        cardsLeft: p.hand.length,
        handPoints: p.id === current.id ? totalWon : computeHandPoints(p.hand),
        isWinner: p.id === current.id,
        maxStack: p.maxStack || 0,
        maxHandSize: p.maxHandSize || p.hand.length,
      }));
      const winText = `${current.name} played ${cardLabel}${colorNotice} and won the game!`;
      game.lastAction = {
        type: 'win',
        playerId: current.id,
        card,
        text: winText,
        at: now,
      };
      pushHistory(game, 'win', winText, game.activeColor, now);
      events.push({ type: 'win', winnerId: current.id, winnerName: current.name });
      return { ok: true, card, events };
    }

    let advanceSteps = 1;
    let extraText = '';

    if (card.value === 'reverse') {
      game.pendingWild4Challenge = null;
      if (game.players.length === 2) {
        advanceSteps = 2;
        extraText = ' (Skip!)';
      } else {
        game.direction *= -1;
        advanceSteps = 1;
      }
    } else if (card.value === 'skip') {
      game.pendingWild4Challenge = null;
      const skipped = game.players[nextIndex(game, 1)];
      advanceSteps = 2;
      extraText = ` (${skipped.name} skipped!)`;
    } else if (card.value === 'draw2') {
      game.pendingWild4Challenge = null;
      if (game.rules.stacking) {
        game.pendingDrawCount += 2;
        current.maxStack = Math.max(current.maxStack || 0, game.pendingDrawCount);
        advanceSteps = 1;
        extraText = ` (Stack at +${game.pendingDrawCount}!)`;
      } else {
        const victim = game.players[nextIndex(game, 1)];
        const drawn = drawFromPile(game, 2);
        victim.hand.push(...drawn);
        victim.maxHandSize = Math.max(victim.maxHandSize || 0, victim.hand.length);
        resetUnoFlags(victim);
        advanceSteps = 2;
        extraText = ` (${victim.name} draws 2!)`;
      }
    } else if (card.value === 'wild') {
      game.pendingWild4Challenge = null;
      advanceSteps = 1;
    } else if (card.value === 'wild4') {
      const victim = game.players[nextIndex(game, 1)];
      if (game.rules.stacking || game.rules.challengeWild4) {
        game.pendingDrawCount += 4;
        current.maxStack = Math.max(current.maxStack || 0, game.pendingDrawCount);
        advanceSteps = 1;
        if (game.rules.challengeWild4) {
          game.pendingWild4Challenge = {
            offenderId: current.id,
            offenderName: current.name,
            victimId: victim.id,
            hadMatchingColor,
            prevActiveColor,
          };
          extraText = ` (${victim.name} may Accept +${game.pendingDrawCount} or Challenge!)`;
        } else {
          game.pendingWild4Challenge = null;
          extraText = ` (Stack at +${game.pendingDrawCount}!)`;
        }
      } else {
        const drawn = drawFromPile(game, 4);
        victim.hand.push(...drawn);
        victim.maxHandSize = Math.max(victim.maxHandSize || 0, victim.hand.length);
        resetUnoFlags(victim);
        game.pendingWild4Challenge = null;
        advanceSteps = 2;
        extraText = ` (${victim.name} draws 4!)`;
      }
    } else {
      game.pendingWild4Challenge = null;
      if (game.rules.sevenZero && card.value === '0') {
        const handsCopy = game.players.map((p) => p.hand);
        const len = game.players.length;
        for (let i = 0; i < len; i++) {
          const fromIdx = (((i - game.direction) % len) + len) % len;
          game.players[i].hand = handsCopy[fromIdx];
          syncSwappedUnoFlags(game.players[i]);
        }
        extraText = ' (0: All hands rotated!)';
        events.push({ type: 'hands_rotated' });
      } else if (game.rules.sevenZero && card.value === '7') {
        let target = null;
        if (opts.swapTargetId) {
          target = game.players.find((p) => p.id === opts.swapTargetId && p.id !== current.id);
        }
        if (!target) {
          target = game.players.find((p) => p.id !== current.id);
        }
        if (target) {
          const tmp = current.hand;
          current.hand = target.hand;
          target.hand = tmp;
          syncSwappedUnoFlags(current);
          syncSwappedUnoFlags(target);
          extraText = ` (7: Swapped hands with ${target.name}!)`;
          events.push({ type: 'hands_swapped', actorId: current.id, targetId: target.id, targetName: target.name });
        }
      }
    }

    game.currentIndex = nextIndex(game, advanceSteps);
    game.turnNumber += 1;
    const playText = `${current.name} ${opts.jumpedIn ? 'jumped in with' : 'played'} ${cardLabel}${colorNotice}${extraText}.`;
    game.lastAction = {
      type: opts.jumpedIn ? 'jump_in' : 'play',
      playerId: current.id,
      card,
      chosenColor: card.color === 'wild' ? chosenColor : null,
      text: playText,
      at: now,
    };
    pushHistory(game, opts.jumpedIn ? 'jump_in' : 'play', playText, game.activeColor, now);

    return { ok: true, card, events };
  }

  function jumpInCard(game, playerId, cardId, now = Date.now(), opts = {}) {
    if (!game.rules.jumpIn) return { ok: false, error: 'Jump-In rule is not enabled.' };
    const jumpables = getJumpableCardIds(game, playerId);
    if (!jumpables.includes(cardId)) {
      return { ok: false, error: 'You cannot jump in with that card right now.' };
    }
    const idx = game.players.findIndex((p) => p.id === playerId);
    if (idx === -1) return { ok: false, error: 'Player not found.' };
    const prevIndex = game.currentIndex;
    game.currentIndex = idx;
    const res = playCard(game, playerId, cardId, null, now, { ...opts, jumpedIn: true });
    if (res.penalizedForNoUno) {
      game.currentIndex = prevIndex;
    }
    return res;
  }

  function challengeWild4(game, playerId, now = Date.now()) {
    if (game.winnerId) return { ok: false, error: 'Game has already ended.' };
    const ch = game.pendingWild4Challenge;
    if (!ch) return { ok: false, error: 'No Wild +4 challenge is active.' };
    const current = getCurrentPlayer(game);
    if (!current || current.id !== playerId || ch.victimId !== playerId) {
      return { ok: false, error: 'Only the targeted player can challenge Wild +4.' };
    }

    const offender = game.players.find((p) => p.id === ch.offenderId);
    const drawAmt = game.pendingDrawCount || 4;
    game.pendingDrawCount = 0;
    game.pendingWild4Challenge = null;

    if (ch.hadMatchingColor && offender) {
      const drawn = drawFromPile(game, drawAmt);
      offender.hand.push(...drawn);
      offender.maxHandSize = Math.max(offender.maxHandSize || 0, offender.hand.length);
      resetUnoFlags(offender);
      game.turnNumber += 1;
      const text = `${current.name} challenged ${offender.name}'s Wild +4 and WON! ${offender.name} draws ${drawn.length} cards!`;
      game.lastAction = {
        type: 'challenge_won',
        playerId: current.id,
        offenderId: offender.id,
        text,
        at: now,
      };
      pushHistory(game, 'challenge_won', text, game.activeColor, now);
      return { ok: true, wonChallenge: true, drawn, text };
    }

    const penaltyTotal = drawAmt + 2;
    const drawn = drawFromPile(game, penaltyTotal);
    current.hand.push(...drawn);
    current.maxHandSize = Math.max(current.maxHandSize || 0, current.hand.length);
    resetUnoFlags(current);
    game.currentIndex = nextIndex(game, 1);
    game.turnNumber += 1;
    const text = `${ch.offenderName}'s Wild +4 was legal! ${current.name} loses challenge and draws ${drawn.length} cards!`;
    game.lastAction = {
      type: 'challenge_lost',
      playerId: current.id,
      text,
      at: now,
    };
    pushHistory(game, 'challenge_lost', text, game.activeColor, now);
    return { ok: true, wonChallenge: false, drawn, text };
  }

  function drawCard(game, playerId, now = Date.now()) {
    if (game.winnerId) return { ok: false, error: 'Game has already ended.' };

    const current = getCurrentPlayer(game);
    if (!current || current.id !== playerId) {
      return { ok: false, error: 'It is not your turn.' };
    }

    if (game.drawnCardId) {
      return { ok: false, error: 'You already drew a playable card this turn. Play it or pass.' };
    }

    if (game.pendingDrawCount > 0) {
      const count = game.pendingDrawCount;
      const drawn = drawFromPile(game, count);
      current.hand.push(...drawn);
      current.maxHandSize = Math.max(current.maxHandSize || 0, current.hand.length);
      resetUnoFlags(current);
      game.pendingDrawCount = 0;
      game.pendingWild4Challenge = null;
      game.currentIndex = nextIndex(game, 1);
      game.turnNumber += 1;
      const stackText = `${current.name} drew ${drawn.length} stacked card${drawn.length === 1 ? '' : 's'}.`;
      game.lastAction = {
        type: 'draw_penalty_stack',
        playerId: current.id,
        count: drawn.length,
        text: stackText,
        at: now,
      };
      pushHistory(game, 'draw_penalty_stack', stackText, game.activeColor, now);
      return { ok: true, drawn, canPlayDrawn: false };
    }

    if (game.rules.drawUntilPlayable) {
      const drawn = [];
      let playableCard = null;
      while (drawn.length < 24) {
        const next = drawFromPile(game, 1);
        if (next.length === 0) break;
        const c = next[0];
        drawn.push(c);
        current.hand.push(c);
        current.maxHandSize = Math.max(current.maxHandSize || 0, current.hand.length);
        resetUnoFlags(current);
        if (canPlayCard(c, game)) {
          playableCard = c;
          break;
        }
      }
      if (drawn.length === 0) {
        game.currentIndex = nextIndex(game, 1);
        game.turnNumber += 1;
        const emptyText = `${current.name} passed (deck empty).`;
        game.lastAction = { type: 'pass', playerId: current.id, text: emptyText, at: now };
        pushHistory(game, 'pass', emptyText, game.activeColor, now);
        return { ok: true, drawn: [], canPlayDrawn: false };
      }
      const plural = drawn.length === 1 ? '' : 's';
      if (playableCard) {
        game.drawnCardId = playableCard.id;
        const drawText = `${current.name} drew ${drawn.length} card${plural}.`;
        game.lastAction = { type: 'draw_playable', playerId: current.id, text: drawText, at: now };
        pushHistory(game, 'draw_playable', drawText, game.activeColor, now);
        return { ok: true, drawn, canPlayDrawn: true };
      }
      game.currentIndex = nextIndex(game, 1);
      game.turnNumber += 1;
      const passText = `${current.name} drew ${drawn.length} card${plural} and passed.`;
      game.lastAction = { type: 'draw', playerId: current.id, text: passText, at: now };
      pushHistory(game, 'draw', passText, game.activeColor, now);
      return { ok: true, drawn, canPlayDrawn: false };
    }

    const drawn = drawFromPile(game, 1);
    if (drawn.length === 0) {
      game.currentIndex = nextIndex(game, 1);
      game.turnNumber += 1;
      const emptyText = `${current.name} passed (deck empty).`;
      game.lastAction = {
        type: 'pass',
        playerId: current.id,
        text: emptyText,
        at: now,
      };
      pushHistory(game, 'pass', emptyText, game.activeColor, now);
      return { ok: true, drawn: [], canPlayDrawn: false };
    }

    const card = drawn[0];
    current.hand.push(card);
    current.maxHandSize = Math.max(current.maxHandSize || 0, current.hand.length);
    resetUnoFlags(current);

    if (canPlayCard(card, game)) {
      game.drawnCardId = card.id;
      const drawText = `${current.name} drew 1 card.`;
      game.lastAction = {
        type: 'draw_playable',
        playerId: current.id,
        text: drawText,
        at: now,
      };
      pushHistory(game, 'draw_playable', drawText, game.activeColor, now);
      return { ok: true, drawn, canPlayDrawn: true };
    }

    game.currentIndex = nextIndex(game, 1);
    game.turnNumber += 1;
    const drawPassText = `${current.name} drew 1 card and passed.`;
    game.lastAction = {
      type: 'draw',
      playerId: current.id,
      text: drawPassText,
      at: now,
    };
    pushHistory(game, 'draw', drawPassText, game.activeColor, now);
    return { ok: true, drawn, canPlayDrawn: false };
  }

  function passTurn(game, playerId, now = Date.now()) {
    if (game.winnerId) return { ok: false, error: 'Game has already ended.' };
    const current = getCurrentPlayer(game);
    if (!current || current.id !== playerId) {
      return { ok: false, error: 'It is not your turn.' };
    }
    if (!game.drawnCardId) {
      return { ok: false, error: 'Draw a card before passing.' };
    }

    game.drawnCardId = null;
    game.currentIndex = nextIndex(game, 1);
    game.turnNumber += 1;
    const passText = `${current.name} kept the drawn card and ended their turn.`;
    game.lastAction = {
      type: 'pass',
      playerId: current.id,
      text: passText,
      at: now,
    };
    pushHistory(game, 'pass', passText, game.activeColor, now);
    return { ok: true };
  }

  function sayUno(game, playerId, now = Date.now()) {
    if (game.winnerId) return { ok: false, error: 'Game has already ended.' };
    const player = game.players.find((p) => p.id === playerId);
    if (!player) return { ok: false, error: 'Player not found.' };

    const isCurrent = getCurrentPlayer(game) && getCurrentPlayer(game).id === playerId;
    const canPreCall = player.hand.length === 2 && isCurrent;
    const canPostCall = player.hand.length === 1 && player.unoVulnerable;

    if (!canPreCall && !canPostCall) {
      if (player.hand.length === 1 && player.saidUno) {
        return { ok: false, error: 'You already called UNO!' };
      }
      return { ok: false, error: 'You can only call UNO! when you have 1 or 2 cards left.' };
    }

    player.saidUno = true;
    player.unoVulnerable = false;
    player.unoDeadlineAt = null;
    const unoText = `${player.name} shouted UNO!`;
    game.lastAction = {
      type: 'uno',
      playerId: player.id,
      text: unoText,
      at: now,
    };
    pushHistory(game, 'uno', unoText, game.activeColor, now);
    return { ok: true, player };
  }

  function applyUnoPenalty(game, targetPlayerId, catcherName = null, now = Date.now()) {
    if (game.winnerId) return { ok: false, error: 'Game has already ended.' };
    const target = game.players.find((p) => p.id === targetPlayerId);
    if (!target) return { ok: false, error: 'Target player not found.' };

    if (!target.unoVulnerable || target.hand.length !== 1 || target.saidUno) {
      return { ok: false, error: 'That player is not vulnerable to an UNO penalty.' };
    }

    const penaltyCards = drawFromPile(game, 2);
    target.hand.push(...penaltyCards);
    target.maxHandSize = Math.max(target.maxHandSize || 0, target.hand.length);
    target.unoVulnerable = false;
    target.saidUno = false;
    target.unoDeadlineAt = null;

    const reason = catcherName
      ? `${catcherName} caught ${target.name} not saying UNO! +${penaltyCards.length} penalty cards!`
      : `${target.name} forgot to press UNO! +${penaltyCards.length} penalty cards!`;

    game.lastAction = {
      type: 'uno_penalty',
      playerId: target.id,
      count: penaltyCards.length,
      text: reason,
      at: now,
    };
    pushHistory(game, 'uno_penalty', reason, game.activeColor, now);
    return { ok: true, target, penaltyCards, text: reason };
  }

  function checkExpiredUnoPenalties(game, now = Date.now()) {
    if (game.winnerId) return [];
    const penalties = [];
    for (const player of game.players) {
      if (player.unoVulnerable && player.unoDeadlineAt && now >= player.unoDeadlineAt) {
        const res = applyUnoPenalty(game, player.id, null, now);
        if (res.ok) penalties.push(res);
      }
    }
    return penalties;
  }

  function chooseBestWildColor(hand) {
    const counts = { red: 0, blue: 0, green: 0, yellow: 0 };
    for (const card of hand) {
      if (counts[card.color] !== undefined) {
        counts[card.color] += 1;
      }
    }
    let best = COLORS[Math.floor(Math.random() * COLORS.length)];
    let max = -1;
    for (const color of COLORS) {
      if (counts[color] > max) {
        max = counts[color];
        best = color;
      }
    }
    return best;
  }

  function chooseBotMove(game, botId) {
    const bot = game.players.find((p) => p.id === botId);
    if (!bot) return null;

    if (game.pendingWild4Challenge && game.pendingWild4Challenge.victimId === botId) {
      const playableIds = getPlayableCardIds(game, botId);
      if (playableIds.length > 0 && Math.random() < 0.7) {
        return {
          action: 'play',
          cardId: playableIds[0],
          chosenColor: chooseBestWildColor(bot.hand),
          shouldSayUno: bot.hand.length === 2,
        };
      }
      const chalChance = bot.difficulty === 'bluffer' ? 0.55 : bot.difficulty === 'smart' ? 0.3 : 0.2;
      if (Math.random() < chalChance) {
        return { action: 'challenge_wild4' };
      }
      return { action: 'draw' };
    }

    const playableIds = getPlayableCardIds(game, botId);
    if (playableIds.length === 0) {
      if (game.drawnCardId) return { action: 'pass' };
      return { action: 'draw' };
    }

    const playableCards = bot.hand.filter((c) => playableIds.includes(c.id));
    const nextPlayer = game.players[nextIndex(game, 1)];
    const opponentCloseToWinning = nextPlayer && nextPlayer.hand.length <= 2;
    const hoarderThreat = nextPlayer && nextPlayer.hand.length <= 3;

    let chosen = playableCards[0];
    if (bot.difficulty === 'casual') {
      chosen = playableCards[Math.floor(Math.random() * playableCards.length)];
    } else {
      const scored = playableCards.map((card) => {
        const isAction =
          card.value === 'draw2' || card.value === 'wild4' || card.value === 'skip' || card.value === 'reverse';
        const sameColorCount = bot.hand.filter((c) => c.color === card.color).length;
        let score = cardPoints(card);
        if (bot.difficulty === 'bluffer') {
          if (card.value === 'wild4') score += 85;
          else if (card.value === 'wild') score += 35;
          if (opponentCloseToWinning && isAction) score += 45;
          score += sameColorCount * 2;
        } else if (bot.difficulty === 'hoarder') {
          if (isAction) score += hoarderThreat ? 85 : -45;
          else if (card.color === 'wild') score -= 40;
          else score = cardPoints(card) * 2 + sameColorCount * 3;
        } else {
          if (card.color === 'wild') score -= 35;
          if (opponentCloseToWinning && isAction) score += 60;
          score += sameColorCount * 4;
        }
        return { card, score };
      });
      scored.sort((a, b) => b.score - a.score);
      chosen = scored[0].card;
    }

    const remainingAfterPlay = bot.hand.filter((c) => c.id !== chosen.id);
    const chosenColor = chosen.color === 'wild' ? chooseBestWildColor(remainingAfterPlay) : null;

    let swapTargetId = null;
    if (game.rules.sevenZero && chosen.value === '7') {
      const opponents = game.players
        .filter((p) => p.id !== botId)
        .sort((a, b) => a.hand.length - b.hand.length);
      if (opponents.length > 0) swapTargetId = opponents[0].id;
    }

    const unoChance = bot.difficulty === 'casual' ? 0.65 : bot.difficulty === 'smart' ? 0.85 : 0.9;
    const shouldSayUno = bot.hand.length === 2 && Math.random() < unoChance;

    return {
      action: 'play',
      cardId: chosen.id,
      chosenColor,
      swapTargetId,
      shouldSayUno,
    };
  }

  function serializeGameForPlayer(game, viewerId) {
    const current = getCurrentPlayer(game);
    const playableIds = getPlayableCardIds(game, viewerId);
    const jumpableIds = getJumpableCardIds(game, viewerId);
    const viewer = game.players.find((p) => p.id === viewerId);

    return {
      activeColor: game.activeColor,
      topCard: game.discardPile[game.discardPile.length - 1],
      discardCount: game.discardPile.length,
      drawPileCount: game.drawPile.length,
      currentPlayerId: current ? current.id : null,
      direction: game.direction,
      pendingDrawCount: game.pendingDrawCount,
      pendingWild4Challenge: game.pendingWild4Challenge
        ? {
            offenderId: game.pendingWild4Challenge.offenderId,
            offenderName: game.pendingWild4Challenge.offenderName,
            victimId: game.pendingWild4Challenge.victimId,
            prevActiveColor: game.pendingWild4Challenge.prevActiveColor,
          }
        : null,
      drawnCardId: current && current.id === viewerId ? game.drawnCardId : null,
      winnerId: game.winnerId,
      roundScores: game.roundScores,
      turnNumber: game.turnNumber,
      rules: game.rules,
      lastAction: game.lastAction,
      history: (game.history || []).slice(-5),
      playableCardIds: playableIds,
      jumpableCardIds: jumpableIds,
      canPass: Boolean(current && current.id === viewerId && game.drawnCardId),
      canSayUno: Boolean(
        viewer &&
          !game.winnerId &&
          ((viewer.hand.length === 2 && current && current.id === viewerId && !viewer.saidUno) ||
            (viewer.hand.length === 1 && viewer.unoVulnerable))
      ),
      players: game.players.map((p) => ({
        id: p.id,
        name: p.name,
        isBot: p.isBot,
        difficulty: p.difficulty,
        avatar: p.avatar,
        cardCount: p.hand.length,
        saidUno: p.saidUno,
        unoVulnerable: p.unoVulnerable,
        unoDeadlineAt: p.unoDeadlineAt,
        hand: p.id === viewerId || game.winnerId ? p.hand : undefined,
      })),
    };
  }

  return {
    COLORS,
    DEFAULT_UNO_GRACE_MS,
    createDeck,
    createGame,
    canPlayCard,
    getPlayableCardIds,
    getJumpableCardIds,
    playCard,
    jumpInCard,
    challengeWild4,
    drawCard,
    passTurn,
    sayUno,
    applyUnoPenalty,
    checkExpiredUnoPenalties,
    chooseBotMove,
    serializeGameForPlayer,
    getCurrentPlayer,
  };
});
