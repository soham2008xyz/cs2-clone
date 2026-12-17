import { describe, expect, it } from 'vitest';
import type { WebSocket } from 'ws';
import { BTN } from '@cs2d/shared';
import { Room, type PlayerConn } from '../src/room.js';

// Short rounds that end on time, so a duel of two idle humans needs no kills.
const FAST = { freeze: 0.05, round: 0.5, bomb: 1, plant: 0.1, defuse: 0.5, defuseKit: 0.1, roundEnd: 0.1 };

const step = (r: Room): void => (r as unknown as { step(): void }).step();
const stepUntil = (r: Room, cond: () => boolean, cap = 2000): void => {
  for (let i = 0; i < cap && !cond(); i++) step(r);
  if (!cond()) throw new Error('stepUntil: condition not reached');
};

/** A socket that records close() calls instead of closing. */
function fakeWs() {
  const closes: Array<{ code?: number; reason?: string }> = [];
  const ws = { send: () => {}, close: (code?: number, reason?: string) => closes.push({ code, reason }) };
  return { closes, ws: ws as unknown as WebSocket };
}

/** Sends one input per tick, like the client does; `b`/`a` pick what the input holds. */
function feeder(room: Room) {
  const seqs = new Map<number, number>();
  return (p: PlayerConn, b = 0, a = 0): void => {
    const s = (seqs.get(p.id) ?? 0) + 1;
    seqs.set(p.id, s);
    room.handleInput(p.id, { t: 'i', s, b, a });
  };
}

/** Runs `n` full rounds (freeze → live → round_end → next freeze), calling `tick` before every step. */
function playRounds(room: Room, n: number, tick: () => void = () => {}): void {
  for (let i = 0; i < n; i++) {
    const rn = room.roundNumber;
    stepUntil(room, () => {
      tick();
      return room.roundNumber > rn;
    });
  }
}

function duel(afkRounds: number) {
  const room = new Room('testarena', FAST, undefined, undefined, afkRounds);
  const t = fakeWs();
  const ct = fakeWs();
  const tp = room.addPlayer(t.ws, 'T1', 'T');
  const ctp = room.addPlayer(ct.ws, 'CT1', 'CT');
  stepUntil(room, () => room.phase === 'freeze');
  return { room, t, ct, tp, ctp, send: feeder(room) };
}

const AFK = [{ code: 4009, reason: 'afk' }];

describe('AFK kick', () => {
  it('closes an idle human with 4009 after N live rounds, sending identical inputs every tick', () => {
    const { room, t, ct, tp, ctp, send } = duel(2);
    playRounds(room, 1, () => {
      send(tp);
      send(ctp);
    });
    expect(t.closes).toEqual([]);
    playRounds(room, 1, () => {
      send(tp);
      send(ctp);
    });
    expect(t.closes).toEqual(AFK);
    expect(ct.closes).toEqual(AFK);
  });

  it('does not kick a human whose buttons or aim change', () => {
    const { room, t, ct, tp, ctp, send } = duel(1);
    let i = 0;
    playRounds(room, 3, () => {
      i++;
      send(tp, i % 10 === 0 ? BTN.LEFT : 0); // a key tap now and then
      send(ctp, 0, Math.floor(i / 10) * 0.5); // the mouse moves now and then
    });
    expect(t.closes).toEqual([]);
    expect(ct.closes).toEqual([]);
  });

  it('resets the count on activity', () => {
    const { room, t, tp, send } = duel(2);
    playRounds(room, 1);
    send(tp, BTN.UP); // one change between rounds
    step(room);
    playRounds(room, 1);
    expect(t.closes).toEqual([]);
    playRounds(room, 1);
    expect(t.closes).toEqual(AFK);
  });

  it('does not count rounds the player spent dead', () => {
    const { room, t, ct, tp } = duel(1);
    for (let i = 0; i < 3; i++) {
      tp.alive = false; // dead before the round goes live (spectating)
      playRounds(room, 1);
    }
    expect(t.closes).toEqual([]);
    expect(ct.closes[0]).toEqual(AFK[0]); // a fake socket stays, so it is closed again each round
  });

  it('ignores aim changes while dead or outside live play (the client camera moves them)', () => {
    const { room, t, tp, ctp, send } = duel(1);
    let i = 0;
    playRounds(room, 1, () => {
      i++;
      if (room.phase === 'live' && tp.alive) tp.alive = false; // killed early; the camera now follows a teammate
      const drifting = !tp.alive || room.phase === 'round_end'; // spectating, or the camera moving to the next spawn
      send(tp, 0, drifting ? i * 0.1 : 0);
      send(ctp);
    });
    expect(t.closes).toEqual(AFK);
  });

  it('frees a kicked player\'s slot on close, with no reconnect window or resume', () => {
    const { room, t, tp } = duel(1);
    const token = tp.resumeToken!;
    const expired: string[] = [];
    room.onSlotExpired = (team) => expired.push(team);
    playRounds(room, 1);
    expect(t.closes).toEqual(AFK);
    room.disconnectPlayer(tp.id, t.ws); // what app.ts does when the socket closes
    expect(room.players.has(tp.id)).toBe(false);
    expect(expired).toEqual(['T']); // the backfill hook runs now, not after the grace window
    expect(room.resumePlayer(fakeWs().ws, token)).toBeNull();
  });

  it('never kicks bots', () => {
    const room = new Room('testarena', FAST, undefined, undefined, 1);
    const ws = fakeWs();
    room.addPlayer(ws.ws, 'Human', 'T');
    room.addBot('T');
    room.addBot('CT');
    const before = [...room.players.keys()];
    stepUntil(room, () => room.phase === 'freeze');
    playRounds(room, 3);
    expect([...room.players.keys()]).toEqual(before);
    expect(ws.closes.length).toBeGreaterThan(0);
  });

  it('is off at 0', () => {
    const { room, t, ct } = duel(0);
    playRounds(room, 3);
    expect(t.closes).toEqual([]);
    expect(ct.closes).toEqual([]);
  });

  it('is off by default', () => {
    const room = new Room('testarena', FAST);
    const t = fakeWs();
    room.addPlayer(t.ws, 'T1', 'T');
    room.addPlayer(null, 'CT1', 'CT');
    stepUntil(room, () => room.phase === 'freeze');
    playRounds(room, 3);
    expect(t.closes).toEqual([]);
  });
});
