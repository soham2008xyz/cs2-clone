import { describe, expect, it } from 'vitest';
import type { WebSocket } from 'ws';
import type { GameEvent, SnapshotMsg } from '@cs2d/shared';
import { Room } from '../src/room.js';

const FAST = { freeze: 0.05, round: 5, bomb: 1, plant: 0.1, defuse: 0.5, defuseKit: 0.1, roundEnd: 0.1 };

interface RoomInternals {
  step(): void;
  emit(ev: GameEvent, to?: number, src?: number): void;
}
const guts = (r: Room): RoomInternals => r as unknown as RoomInternals;
const step = (r: Room, n: number): void => {
  for (let i = 0; i < n; i++) guts(r).step();
};

/** A socket whose send-queue size the test controls. */
function slowWs() {
  const msgs: Array<Record<string, unknown>> = [];
  const ws = { bufferedAmount: 0, send: (raw: string) => msgs.push(JSON.parse(raw)), terminate: () => {} };
  const snaps = () => msgs.filter((m): m is Record<string, unknown> & SnapshotMsg => m.t === 's');
  return { ws, msgs, snaps, socket: ws as unknown as WebSocket };
}

function slowRoom() {
  const room = new Room('testarena', FAST, undefined, { maxBytes: 100, kickMs: 0 });
  const rec = slowWs();
  room.addPlayer(rec.socket, 'Slow', 'T');
  room.addPlayer(null, 'Bot', 'CT');
  step(room, 30);
  return { room, rec };
}

describe('snapshot backpressure', () => {
  it('sends no snapshots while the send queue is over the limit, and resumes once it drains', () => {
    const { room, rec } = slowRoom();
    expect(rec.snaps().length).toBeGreaterThan(0);
    rec.ws.bufferedAmount = 1000;
    const before = rec.snaps().length;
    step(room, 20);
    expect(rec.snaps()).toHaveLength(before);
    rec.ws.bufferedAmount = 0;
    step(room, 2);
    expect(rec.snaps().length).toBeGreaterThan(before);
  });

  it('delivers events from skipped snapshots once the client catches up', () => {
    const { room, rec } = slowRoom();
    rec.ws.bufferedAmount = 1000;
    guts(room).emit({ e: 'match_end', winner: 'T' });
    step(room, 10);
    rec.ws.bufferedAmount = 0;
    step(room, 2);
    const ev = rec.snaps().flatMap((s) => s.ev ?? []);
    expect(ev).toContainEqual({ e: 'match_end', winner: 'T' });
  });
});
