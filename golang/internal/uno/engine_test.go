package uno

import (
	"testing"
)

func makePlayers(count int) []PlayerInfo {
	players := make([]PlayerInfo, count)
	for i := 0; i < count; i++ {
		players[i] = PlayerInfo{
			ID:     "p" + string(rune('1'+i)),
			Name:   "Player " + string(rune('1'+i)),
			IsBot:  false,
			Avatar: "🦊",
		}
	}
	return players
}

func TestCreateDeckStandard108(t *testing.T) {
	deck := CreateDeck()
	if len(deck) != 108 {
		t.Fatalf("expected 108 cards, got %d", len(deck))
	}
	var wilds, wild4s, zeros int
	for _, c := range deck {
		switch c.Value {
		case "wild":
			wilds++
		case "wild4":
			wild4s++
		case "0":
			zeros++
		}
	}
	if wilds != 4 || wild4s != 4 || zeros != 4 {
		t.Fatalf("unexpected counts: wild=%d wild4=%d zero=%d", wilds, wild4s, zeros)
	}
}

func TestCreateGameDealsStartingHands(t *testing.T) {
	g := CreateGame(makePlayers(3), CreateOptions{StartingHandSize: 7}, 1000)
	if len(g.Players) != 3 {
		t.Fatalf("expected 3 players, got %d", len(g.Players))
	}
	for _, p := range g.Players {
		if len(p.Hand) != 7 {
			t.Fatalf("expected 7 cards for %s, got %d", p.ID, len(p.Hand))
		}
	}
	if len(g.DiscardPile) != 1 {
		t.Fatalf("expected 1 discard card, got %d", len(g.DiscardPile))
	}
	if !isSingleDigit(g.DiscardPile[0].Value) {
		t.Fatalf("expected opening digit card, got %s", g.DiscardPile[0].Value)
	}
	if g.ActiveColor != g.DiscardPile[0].Color {
		t.Fatalf("expected activeColor %s, got %s", g.DiscardPile[0].Color, g.ActiveColor)
	}
	if len(g.DrawPile) != 108-21-1 {
		t.Fatalf("expected %d draw pile cards, got %d", 108-21-1, len(g.DrawPile))
	}
}

func TestTwoPlayerReverseActsAsSkip(t *testing.T) {
	g := CreateGame(makePlayers(2), CreateOptions{}, 1000)
	g.DiscardPile = []Card{{ID: "top", Color: "red", Value: "5"}}
	g.ActiveColor = "red"
	g.CurrentIndex = 0
	g.Players[0].Hand = []Card{
		{ID: "rev", Color: "red", Value: "reverse"},
		{ID: "c2", Color: "blue", Value: "3"},
		{ID: "c3", Color: "green", Value: "8"},
	}

	res := PlayCard(g, "p1", "rev", "", 1000, PlayOptions{})
	if !res.OK {
		t.Fatalf("unexpected error: %s", res.Error)
	}
	if cur := GetCurrentPlayer(g); cur == nil || cur.ID != "p1" {
		t.Fatalf("expected turn to remain on p1, got %+v", cur)
	}
}

func TestThreePlayerReverseFlipsDirection(t *testing.T) {
	g := CreateGame(makePlayers(3), CreateOptions{}, 1000)
	g.DiscardPile = []Card{{ID: "top", Color: "blue", Value: "4"}}
	g.ActiveColor = "blue"
	g.CurrentIndex = 0
	g.Direction = 1
	g.Players[0].Hand = []Card{
		{ID: "rev", Color: "blue", Value: "reverse"},
		{ID: "c2", Color: "red", Value: "2"},
		{ID: "c3", Color: "green", Value: "9"},
	}

	res := PlayCard(g, "p1", "rev", "", 1000, PlayOptions{})
	if !res.OK {
		t.Fatalf("unexpected error: %s", res.Error)
	}
	if g.Direction != -1 {
		t.Fatalf("expected direction -1, got %d", g.Direction)
	}
	if cur := GetCurrentPlayer(g); cur == nil || cur.ID != "p3" {
		t.Fatalf("expected p3 turn, got %+v", cur)
	}
}

func TestStackingDraw2AndForcedDraw(t *testing.T) {
	g := CreateGame(makePlayers(2), CreateOptions{Stacking: BoolPtr(true)}, 1000)
	g.DiscardPile = []Card{{ID: "top", Color: "green", Value: "7"}}
	g.ActiveColor = "green"
	g.CurrentIndex = 0
	g.Players[0].Hand = []Card{
		{ID: "d2a", Color: "green", Value: "draw2"},
		{ID: "x1", Color: "red", Value: "1"},
		{ID: "x2", Color: "blue", Value: "2"},
	}
	g.Players[1].Hand = []Card{
		{ID: "d2b", Color: "yellow", Value: "draw2"},
		{ID: "y1", Color: "red", Value: "4"},
		{ID: "y2", Color: "red", Value: "5"},
	}

	if !PlayCard(g, "p1", "d2a", "", 1000, PlayOptions{}).OK {
		t.Fatal("p1 draw2 failed")
	}
	if g.PendingDrawCount != 2 || GetCurrentPlayer(g).ID != "p2" {
		t.Fatalf("unexpected state: pending=%d cur=%s", g.PendingDrawCount, GetCurrentPlayer(g).ID)
	}
	playable := GetPlayableCardIDs(g, "p2")
	if len(playable) != 1 || playable[0] != "d2b" {
		t.Fatalf("expected only d2b playable, got %v", playable)
	}

	if !PlayCard(g, "p2", "d2b", "", 1000, PlayOptions{}).OK {
		t.Fatal("p2 draw2 failed")
	}
	if g.PendingDrawCount != 4 || GetCurrentPlayer(g).ID != "p1" {
		t.Fatalf("unexpected stacked state: pending=%d cur=%s", g.PendingDrawCount, GetCurrentPlayer(g).ID)
	}

	drawRes := DrawCard(g, "p1", 1000)
	if !drawRes.OK || len(drawRes.Drawn) != 4 || g.PendingDrawCount != 0 || len(g.Players[0].Hand) != 6 {
		t.Fatalf("unexpected draw result: %+v, handLen=%d", drawRes, len(g.Players[0].Hand))
	}
}

func TestUnoPreCallProtectsAndAllowsWin(t *testing.T) {
	g := CreateGame(makePlayers(2), CreateOptions{}, 1000)
	g.DiscardPile = []Card{{ID: "top", Color: "red", Value: "3"}}
	g.ActiveColor = "red"
	g.CurrentIndex = 0
	g.Players[0].Hand = []Card{
		{ID: "a1", Color: "red", Value: "6"},
		{ID: "a2", Color: "red", Value: "9"},
	}

	if res := SayUno(g, "p1", 1000); !res.OK {
		t.Fatalf("SayUno failed: %s", res.Error)
	}
	if res := PlayCard(g, "p1", "a1", "", 1000, PlayOptions{}); !res.OK {
		t.Fatalf("PlayCard failed: %s", res.Error)
	}
	if len(g.Players[0].Hand) != 1 || !g.Players[0].SaidUno || g.Players[0].UnoVulnerable {
		t.Fatalf("unexpected UNO state: %+v", g.Players[0])
	}

	g.Players[1].Hand = []Card{{ID: "b1", Color: "blue", Value: "1"}}
	g.DrawPile = append(g.DrawPile, Card{ID: "np", Color: "yellow", Value: "2"})
	DrawCard(g, "p2", 1000)

	if res := PlayCard(g, "p1", "a2", "", 1000, PlayOptions{}); !res.OK {
		t.Fatalf("winning play failed: %s", res.Error)
	}
	if g.WinnerID == nil || *g.WinnerID != "p1" {
		t.Fatalf("expected p1 winner, got %v", g.WinnerID)
	}
}

func TestUnoGraceTimeoutPenalty(t *testing.T) {
	g := CreateGame(makePlayers(2), CreateOptions{UnoGraceMs: 4000}, 1000)
	g.DiscardPile = []Card{{ID: "top", Color: "blue", Value: "5"}}
	g.ActiveColor = "blue"
	g.CurrentIndex = 0
	g.Players[0].Hand = []Card{
		{ID: "a1", Color: "blue", Value: "8"},
		{ID: "a2", Color: "blue", Value: "2"},
	}

	t0 := int64(10000)
	if res := PlayCard(g, "p1", "a1", "", t0, PlayOptions{}); !res.OK {
		t.Fatalf("play failed: %s", res.Error)
	}
	if len(g.Players[0].Hand) != 1 || !g.Players[0].UnoVulnerable {
		t.Fatal("expected p1 vulnerable with 1 card")
	}
	if len(CheckExpiredUnoPenalties(g, t0+2500)) != 0 || len(g.Players[0].Hand) != 1 {
		t.Fatal("expected no penalty before deadline")
	}
	penalties := CheckExpiredUnoPenalties(g, t0+4001)
	if len(penalties) != 1 || len(g.Players[0].Hand) != 3 || g.Players[0].UnoVulnerable {
		t.Fatalf("expected +2 penalty after grace window, hand=%d", len(g.Players[0].Hand))
	}
}

func TestUnoPostCallAndCatchUnoPenalty(t *testing.T) {
	g := CreateGame(makePlayers(2), CreateOptions{UnoGraceMs: 5000}, 1000)
	g.DiscardPile = []Card{{ID: "top", Color: "yellow", Value: "4"}}
	g.ActiveColor = "yellow"
	g.CurrentIndex = 0
	g.Players[0].Hand = []Card{
		{ID: "a1", Color: "yellow", Value: "7"},
		{ID: "a2", Color: "yellow", Value: "9"},
	}

	t0 := int64(20000)
	PlayCard(g, "p1", "a1", "", t0, PlayOptions{})
	if !SayUno(g, "p1", t0+1500).OK {
		t.Fatal("expected timely UNO! call to succeed")
	}
	if g.Players[0].UnoVulnerable || !g.Players[0].SaidUno {
		t.Fatal("expected UNO state cleared after timely shout")
	}
	if ApplyUnoPenalty(g, "p1", "Player 2", t0+1800).OK {
		t.Fatal("expected catch after UNO! shout to fail")
	}

	g.CurrentIndex = 1
	g.Players[1].Hand = []Card{
		{ID: "b1", Color: "yellow", Value: "1"},
		{ID: "b2", Color: "green", Value: "1"},
	}
	PlayCard(g, "p2", "b1", "", t0+2000, PlayOptions{})
	if !ApplyUnoPenalty(g, "p2", "Player 1", t0+2200).OK || len(g.Players[1].Hand) != 3 {
		t.Fatalf("expected p2 catch to add +2 cards, hand=%d", len(g.Players[1].Hand))
	}
}

func TestPlayingFinalCardWithoutUnoGivesPenalty(t *testing.T) {
	g := CreateGame(makePlayers(2), CreateOptions{UnoGraceMs: 5000}, 1000)
	g.DiscardPile = []Card{{ID: "top", Color: "red", Value: "2"}}
	g.ActiveColor = "red"
	g.CurrentIndex = 0
	g.Players[0].Hand = []Card{
		{ID: "rev", Color: "red", Value: "reverse"},
		{ID: "last", Color: "red", Value: "9"},
	}

	PlayCard(g, "p1", "rev", "", 5000, PlayOptions{})
	res := PlayCard(g, "p1", "last", "", 5500, PlayOptions{})
	if !res.OK || !res.PenalizedForNoUno || g.WinnerID != nil || len(g.Players[0].Hand) != 3 {
		t.Fatalf("expected no-UNO penalty on final card, got res=%+v winner=%v hand=%d", res, g.WinnerID, len(g.Players[0].Hand))
	}
}

func TestWild4ChallengeCatchesBluffAndPenalizesFailedChallenge(t *testing.T) {
	g1 := CreateGame(makePlayers(2), CreateOptions{ChallengeWild4: BoolPtr(true), Stacking: BoolPtr(false)}, 1000)
	g1.DiscardPile = []Card{{ID: "top", Color: "red", Value: "3"}}
	g1.ActiveColor = "red"
	g1.CurrentIndex = 0
	g1.Players[0].Hand = []Card{{ID: "w4", Color: "wild", Value: "wild4"}, {ID: "r1", Color: "red", Value: "9"}}
	g1.Players[1].Hand = []Card{{ID: "b1", Color: "blue", Value: "5"}, {ID: "b2", Color: "blue", Value: "6"}}

	PlayCard(g1, "p1", "w4", "blue", 1000, PlayOptions{})
	if g1.PendingWild4Challenge == nil {
		t.Fatal("expected pending Wild +4 challenge")
	}
	chWin := ChallengeWild4(g1, "p2", 1000)
	if !chWin.OK || !chWin.WonChallenge || len(g1.Players[0].Hand) != 5 || GetCurrentPlayer(g1).ID != "p2" {
		t.Fatalf("unexpected bluff catch result: %+v", chWin)
	}

	g2 := CreateGame(makePlayers(2), CreateOptions{ChallengeWild4: BoolPtr(true), Stacking: BoolPtr(false)}, 1000)
	g2.DiscardPile = []Card{{ID: "top", Color: "red", Value: "3"}}
	g2.ActiveColor = "red"
	g2.CurrentIndex = 0
	g2.Players[0].Hand = []Card{{ID: "w4", Color: "wild", Value: "wild4"}, {ID: "g1", Color: "green", Value: "9"}}
	g2.Players[1].Hand = []Card{{ID: "b1", Color: "blue", Value: "5"}, {ID: "b2", Color: "blue", Value: "6"}}

	PlayCard(g2, "p1", "w4", "yellow", 1000, PlayOptions{})
	chLose := ChallengeWild4(g2, "p2", 1000)
	if !chLose.OK || chLose.WonChallenge || len(g2.Players[1].Hand) != 8 || GetCurrentPlayer(g2).ID != "p1" {
		t.Fatalf("unexpected failed challenge result: %+v", chLose)
	}
}

func TestSevenZeroRotateAndSwap(t *testing.T) {
	g := CreateGame(makePlayers(3), CreateOptions{SevenZero: true}, 1000)
	g.DiscardPile = []Card{{ID: "top", Color: "blue", Value: "2"}}
	g.ActiveColor = "blue"
	g.CurrentIndex = 0
	g.Direction = 1
	g.Players[0].Hand = []Card{{ID: "z", Color: "blue", Value: "0"}, {ID: "p1_card", Color: "red", Value: "1"}}
	g.Players[1].Hand = []Card{{ID: "p2_card", Color: "green", Value: "4"}, {ID: "p2_b", Color: "green", Value: "5"}}
	g.Players[2].Hand = []Card{{ID: "p3_card", Color: "yellow", Value: "8"}, {ID: "p3_b", Color: "yellow", Value: "9"}}

	PlayCard(g, "p1", "z", "", 1000, PlayOptions{})
	if g.Players[0].Hand[0].ID != "p3_card" || g.Players[1].Hand[0].ID != "p1_card" || g.Players[2].Hand[0].ID != "p2_card" {
		t.Fatal("unexpected hands after 0 rotation")
	}

	g.CurrentIndex = 1
	g.Players[1].Hand = []Card{{ID: "sev", Color: "yellow", Value: "7"}, {ID: "keep2", Color: "red", Value: "3"}}
	g.ActiveColor = "yellow"
	PlayCard(g, "p2", "sev", "", 1000, PlayOptions{SwapTargetID: "p1"})
	if g.Players[1].Hand[0].ID != "p3_card" || g.Players[0].Hand[0].ID != "keep2" {
		t.Fatal("unexpected hands after 7 swap")
	}
}

func TestJumpInOutOfTurnDuplicate(t *testing.T) {
	g := CreateGame(makePlayers(3), CreateOptions{JumpIn: true}, 1000)
	g.DiscardPile = []Card{{ID: "top", Color: "green", Value: "6"}}
	g.ActiveColor = "green"
	g.CurrentIndex = 0
	g.Players[2].Hand = []Card{{ID: "dup", Color: "green", Value: "6"}, {ID: "other", Color: "red", Value: "2"}}

	jumpables := GetJumpableCardIDs(g, "p3")
	if len(jumpables) != 1 || jumpables[0] != "dup" {
		t.Fatalf("expected dup jumpable, got %v", jumpables)
	}
	res := JumpInCard(g, "p3", "dup", 1000, PlayOptions{})
	if !res.OK || len(g.Players[2].Hand) != 1 || GetCurrentPlayer(g).ID != "p1" {
		t.Fatalf("unexpected Jump-In result: %+v cur=%v", res, GetCurrentPlayer(g))
	}
}


func TestDrawUntilPlayableAndHistory(t *testing.T) {
	g := CreateGame(makePlayers(2), CreateOptions{DrawUntilPlayable: true}, 1000)
	g.DiscardPile = []Card{{ID: "top", Color: "red", Value: "5"}}
	g.ActiveColor = "red"
	g.CurrentIndex = 0
	g.Players[0].Hand = []Card{{ID: "h1", Color: "blue", Value: "9"}}
	g.DrawPile = []Card{
		{ID: "d_match", Color: "red", Value: "1"},
		{ID: "d_miss2", Color: "yellow", Value: "3"},
		{ID: "d_miss1", Color: "green", Value: "8"},
	}

	res := DrawCard(g, "p1", 1100)
	if !res.OK || !res.CanPlayDrawn || len(res.Drawn) != 3 {
		t.Fatalf("expected 3 drawn cards with playable match, got %+v", res)
	}
	if g.DrawnCardID == nil || *g.DrawnCardID != "d_match" || len(g.Players[0].Hand) != 4 {
		t.Fatalf("unexpected hand/drawnCardId state: hand=%d drawn=%v", len(g.Players[0].Hand), g.DrawnCardID)
	}
	view := SerializeForPlayer(g, "p1")
	if len(view.History) < 2 {
		t.Fatalf("expected history entries >= 2, got %d", len(view.History))
	}
}


func TestBotArchetypesBlufferAndHoarder(t *testing.T) {
	players := []PlayerInfo{
		{ID: "b1", Name: "BluffBot", IsBot: true, Difficulty: "bluffer", Avatar: "🤖"},
		{ID: "h1", Name: "HoardBot", IsBot: true, Difficulty: "hoarder", Avatar: "🦾"},
	}
	g1 := CreateGame(players, CreateOptions{}, 1000)
	g1.DiscardPile = []Card{{ID: "top", Color: "red", Value: "5"}}
	g1.ActiveColor = "red"
	g1.CurrentIndex = 0
	g1.Players[0].Hand = []Card{
		{ID: "r2", Color: "red", Value: "2"},
		{ID: "w4", Color: "wild", Value: "wild4"},
	}
	if mv := ChooseBotMove(g1, "b1"); mv == nil || mv.CardID != "w4" {
		t.Fatalf("expected bluffer to prioritize wild4, got %+v", mv)
	}

	g2 := CreateGame(players, CreateOptions{}, 1000)
	g2.DiscardPile = []Card{{ID: "top", Color: "red", Value: "5"}}
	g2.ActiveColor = "red"
	g2.CurrentIndex = 1
	g2.Players[1].Hand = []Card{
		{ID: "r_d2", Color: "red", Value: "draw2"},
		{ID: "r_9", Color: "red", Value: "9"},
	}
	if mv := ChooseBotMove(g2, "h1"); mv == nil || mv.CardID != "r_9" {
		t.Fatalf("expected hoarder to save draw2 when opponent has 7 cards, got %+v", mv)
	}

	g2.Players[0].Hand = []Card{{ID: "x1", Color: "blue", Value: "1"}, {ID: "x2", Color: "green", Value: "2"}}
	if mv := ChooseBotMove(g2, "h1"); mv == nil || mv.CardID != "r_d2" {
		t.Fatalf("expected hoarder to play draw2 on threat, got %+v", mv)
	}
}

func TestJumpInUnoPenaltyPreservesTurnOrder(t *testing.T) {
	g := CreateGame(makePlayers(3), CreateOptions{JumpIn: true}, 1000)
	g.DiscardPile = []Card{{ID: "top", Color: "green", Value: "6"}}
	g.ActiveColor = "green"
	g.CurrentIndex = 0
	g.Players[2].Hand = []Card{{ID: "dup_last", Color: "green", Value: "6"}}
	g.Players[2].UnoVulnerable = true
	g.DrawPile = []Card{
		{ID: "d1", Color: "red", Value: "1"},
		{ID: "d2", Color: "blue", Value: "2"},
		{ID: "d3", Color: "yellow", Value: "3"},
	}

	res := JumpInCard(g, "p3", "dup_last", 1100, PlayOptions{})
	if !res.OK || !res.PenalizedForNoUno || g.WinnerID != nil {
		t.Fatalf("expected penalized jump-in without win, got %+v winner=%v", res, g.WinnerID)
	}
	if len(g.Players[2].Hand) != 3 {
		t.Fatalf("expected 3 cards (1 kept + 2 penalty) on jumper, got %d", len(g.Players[2].Hand))
	}
	if GetCurrentPlayer(g).ID != "p1" {
		t.Fatalf("expected turn to remain on p1, got %s", GetCurrentPlayer(g).ID)
	}
}

func TestFinalCardPenaltyAndStackedWild4Bluff(t *testing.T) {
	trueVal := true
	g1 := CreateGame(makePlayers(2), CreateOptions{Stacking: &trueVal}, 1000)
	g1.DiscardPile = []Card{{ID: "top_d2", Color: "red", Value: "draw2"}}
	g1.ActiveColor = "red"
	g1.CurrentIndex = 0
	g1.PendingDrawCount = 2
	g1.Players[0].Hand = []Card{{ID: "last_d2", Color: "red", Value: "draw2"}}
	g1.Players[0].UnoVulnerable = true
	g1.Players[1].Hand = []Card{{ID: "p2_1", Color: "blue", Value: "4"}}
	g1.DrawPile = []Card{
		{ID: "d1", Color: "blue", Value: "1"},
		{ID: "d2", Color: "green", Value: "2"},
		{ID: "d3", Color: "yellow", Value: "3"},
		{ID: "d4", Color: "red", Value: "4"},
		{ID: "d5", Color: "blue", Value: "5"},
		{ID: "d6", Color: "green", Value: "6"},
	}
	r1 := PlayCard(g1, "p1", "last_d2", "", 1100, PlayOptions{})
	if !r1.OK || !r1.PenalizedForNoUno || g1.PendingDrawCount != 0 || g1.PendingWild4Challenge != nil || len(g1.Players[0].Hand) != 5 {
		t.Fatalf("unexpected final-card draw stack penalty state: res=%+v pending=%d hand=%d", r1, g1.PendingDrawCount, len(g1.Players[0].Hand))
	}

	g2 := CreateGame(makePlayers(2), CreateOptions{Stacking: &trueVal, ChallengeWild4: &trueVal}, 1000)
	g2.DiscardPile = []Card{{ID: "top_w4", Color: "wild", Value: "wild4"}}
	g2.ActiveColor = "red"
	g2.CurrentIndex = 0
	g2.PendingDrawCount = 4
	g2.Players[0].Hand = []Card{
		{ID: "my_w4", Color: "wild", Value: "wild4"},
		{ID: "my_r2", Color: "red", Value: "2"},
	}
	g2.Players[1].Hand = []Card{{ID: "p2_a", Color: "blue", Value: "7"}}
	r2 := PlayCard(g2, "p1", "my_w4", "blue", 1100, PlayOptions{})
	if !r2.OK || g2.PendingWild4Challenge == nil || g2.PendingWild4Challenge.HadMatchingColor {
		t.Fatalf("stacked Wild+4 should not set HadMatchingColor=true: res=%+v challenge=%+v", r2, g2.PendingWild4Challenge)
	}
	ch := ChallengeWild4(g2, "p2", 1200)
	if !ch.OK || ch.WonChallenge {
		t.Fatalf("challenging stacked Wild+4 should fail: %+v", ch)
	}
}

func TestSixPlayerDealReverseAndSevenZero(t *testing.T) {
	g := CreateGame(makePlayers(6), CreateOptions{StartingHandSize: 10, SevenZero: true}, 1000)
	if len(g.Players) != 6 {
		t.Fatalf("expected 6 players, got %d", len(g.Players))
	}
	total := len(g.DrawPile) + len(g.DiscardPile)
	for _, p := range g.Players {
		if len(p.Hand) != 10 {
			t.Fatalf("expected 10 starting cards, got %d for %s", len(p.Hand), p.ID)
		}
		total += len(p.Hand)
	}
	if total != 108 {
		t.Fatalf("expected 108 total cards, got %d", total)
	}

	g.DiscardPile = []Card{{ID: "top", Color: "blue", Value: "3"}}
	g.ActiveColor = "blue"
	g.CurrentIndex = 0
	g.Players[0].Hand = []Card{
		{ID: "rev6", Color: "blue", Value: "reverse"},
		{ID: "z6", Color: "blue", Value: "0"},
		{ID: "extra_1", Color: "green", Value: "9"},
	}
	for i := 1; i < 6; i++ {
		g.Players[i].Hand = []Card{{ID: "keep_" + string(rune('1'+i)), Color: "red", Value: string(rune('0' + i))}}
	}
	if res := PlayCard(g, "p1", "rev6", "", 1100, PlayOptions{}); !res.OK || g.Direction != -1 || GetCurrentPlayer(g).ID != "p6" {
		t.Fatalf("expected 6-player reverse to advance to p6, got dir=%d cur=%v", g.Direction, GetCurrentPlayer(g))
	}
	g.CurrentIndex = 0
	if res := PlayCard(g, "p1", "z6", "", 1200, PlayOptions{}); !res.OK || g.Players[0].Hand[0].ID != "keep_2" || g.Players[5].Hand[0].ID != "extra_1" {
		t.Fatalf("expected 6-player 0 rotation, got p1 hand=%+v p6 hand=%+v", g.Players[0].Hand, g.Players[5].Hand)
	}
}
