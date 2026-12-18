import { afterEach, describe, expect, it } from 'vitest';
import type { WebSocket } from 'ws';
import { PROTOCOL_VERSION, START_MONEY, TICK_RATE, validateClientMsg } from '@cs2d/shared';
import { Room, type PlayerConn } from '../src/room.js';

// Fast timings (seconds); reconnectGrace = 1 s = 60 ticks.
const FAST = { freeze: 0.05, round: 5, bomb: 1, plant: 0.1, defuse: 0.2, defuseKit: 0.1, roundEnd: 0.1, reconnectGrace: 1 };
const GRACE_TICKS = TICK_RATE;

interface RoomInternals {
  step(): void;
  streaks: { T: number; CT: number };
  bombWasPlanted: boolean;
  botIntel: unknown;
}
const guts = (r: Room): RoomInternals => r as unknown as RoomInternals;
const step = (r: Room, n = 1): void => {
  for (let i = 0; i < n; i++) guts(r).step();
};

function fakeWs(): { msgs: Array<Record<string, unknown>>; ws: WebSocket; closed: number[] } {
  const msgs: Array<Record<string, unknown>> = [];
  const closed: number[] = [];
  const ws = {
    send: (raw: string) => msgs.push(JSON.parse(raw)),
    close: (code: number) => closed.push(code),
  } as unknown as WebSocket;
  return { msgs, ws, closed };
}

describe('reconnect grace window', () => {
  const rooms: Room[] = [];
  const make = (): Room => {
    const r = new Room('testarena', FAST);
    rooms.push(r);
    return r;
  };
  afterEach(() => {
    for (const r of rooms) r.stop();
    rooms.length = 0;
  });

  /** 1v1 that has played one round: CT won it, both have money and K/D. */
  function midMatch(): { room: Room; t: PlayerConn; ct: PlayerConn; tWs: ReturnType<typeof fakeWs> } {
    const room = make();
    const tWs = fakeWs();
    const t = room.addPlayer(tWs.ws, 'T1', 'T');
    const ct = room.addPlayer(fakeWs().ws, 'CT1', 'CT');
    step(room); // waiting -> freeze (startMatch)
    room.score.CT = 3;
    room.roundNumber = 4;
    t.money = 4200;
    t.kills = 5;
    t.deaths = 2;
    ct.money = 6100;
    return { room, t, ct, tWs };
  }

  it('sends a resume token in welcome', () => {
    const room = make();
    const { ws, msgs } = fakeWs();
    const p = room.addPlayer(ws, 'A');
    const welcome = msgs.find((m) => m.t === 'welcome');
    expect(typeof welcome?.rt).toBe('string');
    expect(welcome?.rt).toBe(p.resumeToken);
  });

  it('sends the protocol version in welcome', () => {
    const room = make();
    const { ws, msgs } = fakeWs();
    room.addPlayer(ws, 'A');
    const pv = msgs.find((m) => m.t === 'welcome')?.pv;
    expect(pv).toBeTypeOf('number');
    expect(pv).toBe(PROTOCOL_VERSION);
  });

  it('a team that empties and refills within the window keeps score, round number and money', () => {
    const { room, t, ct, tWs } = midMatch();
    room.disconnectPlayer(t.id, tWs.ws);
    step(room, GRACE_TICKS - 5);
    expect(room.phase).not.toBe('waiting');
    expect(room.players.has(t.id)).toBe(true);

    const back = room.resumePlayer(fakeWs().ws, t.resumeToken!);
    expect(back?.id).toBe(t.id);
    step(room, GRACE_TICKS * 2); // well past the original window: the slot is live again
    expect(room.phase).not.toBe('waiting');
    expect(room.score.CT).toBeGreaterThanOrEqual(3);
    expect(room.roundNumber).toBeGreaterThanOrEqual(4);
    expect(ct.money).toBeGreaterThan(START_MONEY);
  });

  it('a rejoin with a valid token restores team, money and K/D', () => {
    const { room, t, tWs } = midMatch();
    room.disconnectPlayer(t.id, tWs.ws);
    step(room, 10);
    const next = fakeWs();
    const back = room.resumePlayer(next.ws, t.resumeToken!);
    expect(back).not.toBeNull();
    expect(back!.id).toBe(t.id);
    expect(back!.team).toBe('T');
    expect(back!.money).toBe(4200);
    expect(back!.kills).toBe(5);
    expect(back!.deaths).toBe(2);
    expect(back!.ws).toBe(next.ws);
    expect(next.msgs.find((m) => m.t === 'welcome')).toMatchObject({ id: t.id, rt: t.resumeToken });
  });

  it('rejects an unknown token', () => {
    const { room } = midMatch();
    expect(room.resumePlayer(fakeWs().ws, 'nope')).toBeNull();
  });

  it('a resume while the old socket is still open takes the slot over', () => {
    const { room, t, tWs } = midMatch();
    const next = fakeWs();
    expect(room.resumePlayer(next.ws, t.resumeToken!)?.id).toBe(t.id);
    expect(tWs.closed).toHaveLength(1);
    room.disconnectPlayer(t.id, tWs.ws); // the stale socket's close must not drop the new one
    expect(t.ws).toBe(next.ws);
    expect(t.disconnectedAtTick).toBeUndefined();
  });

  it('after the window the room resets, with K/D cleared', () => {
    const { room, t, ct, tWs } = midMatch();
    ct.kills = 4;
    ct.deaths = 1;
    room.disconnectPlayer(t.id, tWs.ws);
    step(room, GRACE_TICKS + 2);
    expect(room.players.has(t.id)).toBe(false);
    expect(room.phase).toBe('waiting');
    expect(room.score).toEqual({ T: 0, CT: 0 });
    expect(ct.kills).toBe(0);
    expect(ct.deaths).toBe(0);
    expect(ct.money).toBe(START_MONEY);
    expect(room.resumePlayer(fakeWs().ws, t.resumeToken!)).toBeNull();
  });

  it('resetToWarmup clears everything startMatch clears', () => {
    const { room, t, ct, tWs } = midMatch();
    ct.hasKit = true;
    guts(room).streaks = { T: 2, CT: 1 };
    guts(room).bombWasPlanted = true;
    guts(room).botIntel = { site: 'A', tick: 1 };
    room.disconnectPlayer(t.id, tWs.ws);
    step(room, GRACE_TICKS + 2);
    expect(room.phase).toBe('waiting');
    expect(ct.hasKit).toBe(false);
    expect(guts(room).streaks).toEqual({ T: 0, CT: 0 });
    expect(guts(room).bombWasPlanted).toBe(false);
    expect(guts(room).botIntel).toBeNull();
  });

  it('a disconnected player stays dead across rounds and never carries the bomb', () => {
    const { room, t, tWs } = midMatch();
    const t2 = room.addPlayer(fakeWs().ws, 'T2', 'T');
    room.disconnectPlayer(t.id, tWs.ws);
    expect(t.alive).toBe(false);
    for (let i = 0; i < 5; i++) {
      // force several round starts
      (room as unknown as { startRound(): void }).startRound();
      expect(t.alive).toBe(false);
      expect(t.hasBomb).toBe(false);
      expect(t2.hasBomb).toBe(true);
    }
  });

  it('a takeover drops the old socket\'s queued inputs so the new client is not locked out', () => {
    const { room, t } = midMatch();
    room.handleInput(t.id, { t: 'i', s: 5000, b: 0, a: 0 }); // old client, long session
    const next = fakeWs();
    room.resumePlayer(next.ws, t.resumeToken!);
    step(room);
    expect(t.lastSeq).toBe(0);
    room.handleInput(t.id, { t: 'i', s: 1, b: 0, a: 0.5 }); // new client counts from 1
    step(room);
    expect(t.lastSeq).toBe(1);
    expect(t.aim).toBe(0.5);
  });

  it('gives the bomb to a T who returns during freeze when no T held it at round start', () => {
    const { room, t, tWs } = midMatch();
    room.disconnectPlayer(t.id, tWs.ws);
    (room as unknown as { startRound(): void }).startRound(); // no connected T: no carrier
    expect(room.bombInfo.mode).toBe('none');
    room.resumePlayer(fakeWs().ws, t.resumeToken!);
    expect(t.hasBomb).toBe(true);
    expect(room.bombInfo.mode).toBe('carried');
  });

  it('holds freeze time while a team has no connected players', () => {
    const { room, t, tWs } = midMatch();
    room.disconnectPlayer(t.id, tWs.ws);
    step(room, GRACE_TICKS - 5);
    expect(room.phase).toBe('freeze');
    room.resumePlayer(fakeWs().ws, t.resumeToken!);
    expect(t.alive).toBe(true); // back during freeze: plays this round
    step(room, 10);
    expect(room.phase).toBe('live');
  });

  it('drops a warmup player at once (nothing to keep)', () => {
    const room = make();
    const { ws } = fakeWs();
    const p = room.addPlayer(ws, 'A', 'T');
    room.disconnectPlayer(p.id, ws);
    expect(room.players.has(p.id)).toBe(false);
  });

  it('calls onSlotExpired with the team when the window runs out (bot backfill hook)', () => {
    const { room, t, tWs } = midMatch();
    const expired: string[] = [];
    room.onSlotExpired = (team) => {
      expired.push(team);
      room.addBot(team);
    };
    room.disconnectPlayer(t.id, tWs.ws);
    step(room, GRACE_TICKS + 2);
    expect(expired).toEqual(['T']);
    expect(room.phase).not.toBe('waiting'); // the bot kept the team alive
  });
});

describe('join resume token validation', () => {
  it('accepts a string rt and drops bad ones', () => {
    expect(validateClientMsg({ t: 'join', name: 'a', rt: 'abc' })).toEqual({ t: 'join', name: 'a', rt: 'abc' });
    expect(validateClientMsg({ t: 'join', name: 'a', rt: 5 })).toBeNull();
    expect(validateClientMsg({ t: 'join', name: 'a', rt: 'x'.repeat(65) })).toBeNull();
  });
});
