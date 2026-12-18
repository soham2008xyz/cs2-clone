import { describe, expect, it } from 'vitest';
import { BTN, OT_MONEY, type SnapshotMsg, type TeamId } from '@cs2d/shared';
import { fakeWs, guts, liveRoom, plantBomb, step, stepUntil } from './roomHelpers.js';

describe('round flow', () => {
  it('post-plant: killing all Ts does not end the round; the bomb resolves it', () => {
    const { room, send } = liveRoom();
    const t = room.addPlayer(null, 'T1', 'T');
    room.addPlayer(null, 'CT1', 'CT');
    stepUntil(room, () => room.phase === 'live');

    expect(t.hasBomb).toBe(true); // sole T carries
    plantBomb(room, send, t);

    t.hp = 0;
    t.alive = false;
    step(room, 5);
    expect(room.phase).toBe('planted'); // Ts dead, round still running

    stepUntil(room, () => room.phase === 'round_end');
    expect(room.score.T).toBe(1); // detonation = T win
  });

  it('bomb explosion damages a nearby survivor through armor and ends the round as bomb_exploded', () => {
    const { room, send } = liveRoom();
    const wsRec = fakeWs();
    const t = room.addPlayer(null, 'T1', 'T');
    const ct = room.addPlayer(wsRec.ws, 'CT1', 'CT');
    stepUntil(room, () => room.phase === 'live');

    plantBomb(room, send, t);
    t.hp = 0;
    t.alive = false; // no T left; CT alone can only defuse or ride out the blast

    ct.pos = { ...guts(room).bomb.pos }; // stand right on top of the bomb
    ct.armor = 100;

    stepUntil(room, () => room.phase === 'round_end');
    step(room, 2); // flush the snapshot so the emitted events reach the client

    expect(room.score.T).toBe(1);
    const events = wsRec.msgs.filter((m): m is Record<string, unknown> & SnapshotMsg => m.t === 's').flatMap((m) => m.ev ?? []);
    expect(events).toContainEqual(expect.objectContaining({ e: 'round_end', winner: 'T', reason: 'bomb_exploded' }));
    expect(events.some((ev) => ev.e === 'exploded')).toBe(true);
    expect(events).toContainEqual({ e: 'kill', k: 0, v: ct.id, w: 'c4' });
    expect(ct.alive).toBe(false); // full-radius blast at zero distance kills
    expect(ct.armor).toBeLessThan(100); // BOMB_ARMOR_PEN mitigated part of it, not all
  });

  it('CT wiped out during planted resolves as elimination_t, without waiting for the bomb timer', () => {
    const { room, send } = liveRoom();
    const wsRec = fakeWs();
    const t = room.addPlayer(wsRec.ws, 'T1', 'T');
    const ct = room.addPlayer(null, 'CT1', 'CT');
    stepUntil(room, () => room.phase === 'live');

    plantBomb(room, send, t);
    ct.hp = 0;
    ct.alive = false;
    stepUntil(room, () => room.phase === 'round_end', 10); // resolves fast — well before the bomb timer
    step(room, 2); // flush the snapshot so the emitted events reach the client

    expect(room.score.T).toBe(1);
    const events = wsRec.msgs.filter((m): m is Record<string, unknown> & SnapshotMsg => m.t === 's').flatMap((m) => m.ev ?? []);
    expect(events).toContainEqual(expect.objectContaining({ e: 'round_end', winner: 'T', reason: 'elimination_t' }));
  });

  it('defuse ends the round for CT and clears the bomb', () => {
    const { room, send } = liveRoom();
    const t = room.addPlayer(null, 'T1', 'T');
    const ct = room.addPlayer(null, 'CT1', 'CT');
    stepUntil(room, () => room.phase === 'live');
    plantBomb(room, send, t);

    ct.pos = { ...guts(room).bomb.pos };
    stepUntil(
      room,
      () => {
        send(ct.id, BTN.USE);
        return room.phase === 'round_end';
      },
      60,
    );
    expect(room.score.CT).toBe(1);
    expect(guts(room).bomb.mode).toBe('none'); // no lingering planted bomb on screen
  });

  it('losers still alive when time expires receive no loss bonus', () => {
    const { room } = liveRoom();
    const tAlive = room.addPlayer(null, 'T1', 'T');
    const tDead = room.addPlayer(null, 'T2', 'T');
    room.addPlayer(null, 'CT1', 'CT');
    stepUntil(room, () => room.phase === 'live');

    tDead.hp = 0;
    tDead.alive = false;
    const aliveMoney = tAlive.money;
    const deadMoney = tDead.money;

    guts(room).phaseEndTick = room.tick + 1; // expire the round timer now
    stepUntil(room, () => room.phase === 'round_end', 10);

    expect(tAlive.money).toBe(aliveMoney); // saved = $0
    expect(tDead.money).toBe(deadMoney + 1400); // first-loss bonus
  });

  it('defuse kit is lost on death; loss streaks reset and sides swap on the halftime pistol round', () => {
    const { room } = liveRoom();
    const t = room.addPlayer(null, 'T1', 'T');
    const ct = room.addPlayer(null, 'CT1', 'CT');
    stepUntil(room, () => room.phase === 'live');

    ct.hasKit = true;
    ct.hp = 0;
    ct.alive = false; // CT eliminated -> round ends, next round starts
    stepUntil(room, () => room.phase === 'freeze' && guts(room).roundNumber === 2);
    expect(ct.hasKit).toBe(false);

    guts(room).roundNumber = 12;
    guts(room).streaks = { T: 4, CT: 1 };
    room.score = { T: 9, CT: 3 };
    guts(room).startRound(); // halftime pistol (round 13)
    expect(guts(room).streaks).toEqual({ T: 0, CT: 0 });
    expect(t.team).toBe('CT'); // players swap sides...
    expect(ct.team).toBe('T');
    expect(room.score).toEqual({ T: 3, CT: 9 }); // ...and scores follow the side, not the player
  });
});

describe('match arc', () => {
  it('overtime half start resets everyone to OT money', () => {
    const { room } = liveRoom();
    const t = room.addPlayer(null, 'T1', 'T');
    const ct = room.addPlayer(null, 'CT1', 'CT');
    stepUntil(room, () => room.phase === 'live');

    t.money = 500;
    ct.money = 16000;
    guts(room).roundNumber = 24;
    guts(room).startRound(); // OT1 half start (round 25)

    expect(t.money).toBe(OT_MONEY);
    expect(ct.money).toBe(OT_MONEY);
  });

  it('match_end fires and the phase locks once a team reaches the win target', () => {
    const { room } = liveRoom();
    const wsRec = fakeWs();
    room.addPlayer(wsRec.ws, 'T1', 'T');
    room.addPlayer(null, 'CT1', 'CT');
    stepUntil(room, () => room.phase === 'live');

    room.score = { T: 13, CT: 5 }; // T already at ROUNDS_TO_WIN
    guts(room).afterRoundEnd();
    step(room, 2); // flush the snapshot so the emitted event reaches the client

    expect(room.phase).toBe('match_end');
    const matchEndEvents = wsRec.msgs
      .filter((m): m is Record<string, unknown> & SnapshotMsg => m.t === 's')
      .flatMap((m) => m.ev ?? []);
    expect(matchEndEvents).toContainEqual({ e: 'match_end', winner: 'T' });
  });

  it('emptying one team resets the match to warmup', () => {
    const { room } = liveRoom();
    const t = room.addPlayer(null, 'T1', 'T');
    const ct = room.addPlayer(null, 'CT1', 'CT');
    stepUntil(room, () => room.phase === 'live');

    room.score = { T: 5, CT: 3 };
    t.nades = ['smoke'];
    room.removePlayer(ct.id);
    step(room, 1); // the abandoned-match guard runs at the top of the next step()

    expect(room.phase).toBe('waiting');
    expect(room.score).toEqual({ T: 0, CT: 0 });
    expect(t.nades).toEqual([]);
    expect(t.alive).toBe(true);
  });

  it('resetToWarmup bumps fireVersion so bots repath around cleared fires', () => {
    const { room } = liveRoom();
    const t = room.addPlayer(null, 'T1', 'T');
    const ct = room.addPlayer(null, 'CT1', 'CT');
    stepUntil(room, () => room.phase === 'live');

    guts(room).fires.set(1, { id: 1, kind: 'fire', pos: { x: 0, y: 0 }, untilTick: room.tick + 1000, ownerId: t.id, ownerTeam: 'T' });
    const versionBefore = room.fireInfo.version;

    room.removePlayer(ct.id);
    step(room, 1); // the abandoned-match guard runs at the top of the next step()

    expect(room.phase).toBe('waiting');
    expect(room.fireInfo.zones).toEqual([]);
    expect(room.fireInfo.version).toBeGreaterThan(versionBefore);
  });
});

describe('warmup respawn', () => {
  it('resets per-life fields (blind/armor/reload/action/fire-cooldown), not just hp/pos/loadout', () => {
    const { room } = liveRoom();
    const p = room.addPlayer(null, 'T1', 'T'); // no CT joins -> room stays in warmup ('waiting')
    expect(room.phase).toBe('waiting');

    p.alive = false;
    p.blindUntilTick = 99999;
    p.armor = 50;
    p.reloadEndTick = 99999;
    p.actionStartTick = 99999;
    p.nextShotTick = 99999;
    p.respawnTick = room.tick + 1;

    stepUntil(room, () => p.alive === true);

    expect(p.blindUntilTick).toBe(0);
    expect(p.armor).toBe(0);
    expect(p.reloadEndTick).toBe(0);
    expect(p.actionStartTick).toBe(0);
    expect(p.nextShotTick).toBe(0);
  });
});

describe('team balance', () => {
  it('pickTeam assigns unrequested players to the smaller team, ties favoring T', () => {
    const { room } = liveRoom();
    room.addPlayer(null, 'A', 'T');
    room.addPlayer(null, 'B', 'T');
    const c = room.addPlayer(null, 'C'); // no requested team: T=2, CT=0 -> CT
    expect(c.team).toBe('CT');

    const d = room.addPlayer(null, 'D'); // T=2, CT=1 -> still CT
    expect(d.team).toBe('CT');

    const e = room.addPlayer(null, 'E'); // T=2, CT=2 -> tie goes to T
    expect(e.team).toBe('T');
  });

  it('addPlayer ignores an invalid requested team and falls back to balance instead of crashing', () => {
    const { room } = liveRoom();
    room.addPlayer(null, 'A', 'T');
    const bogus = room.addPlayer(null, 'B', 'X' as TeamId);
    expect(bogus.team).toBe('CT');
  });

  it('setTeam ignores an invalid team, leaving the player unchanged', () => {
    const { room } = liveRoom();
    const p = room.addPlayer(null, 'A', 'T');
    room.setTeam(p.id, 'X' as TeamId);
    expect(p.team).toBe('T');
  });
});
