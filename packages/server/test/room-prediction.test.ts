import { describe, expect, it } from 'vitest';
import type { WebSocket } from 'ws';
import { BTN, getWeapon, loadoutFromSelf, type SnapshotMsg } from '@cs2d/shared';
import { Room } from '../src/room.js';
// The client predictor only depends on @cs2d/shared, so the server suite can run it against a real Room.
import { Predictor } from '../../client/src/net/prediction.js';

const FAST = { freeze: 0.05, round: 5, bomb: 1, plant: 0.1, defuse: 0.2, defuseKit: 0.1, roundEnd: 0.1 };

const step = (r: Room): void => (r as unknown as { step(): void }).step();

function fakeWs(): { msgs: Array<Record<string, unknown>>; ws: WebSocket } {
  const msgs: Array<Record<string, unknown>> = [];
  return { msgs, ws: { send: (raw: string) => msgs.push(JSON.parse(raw)) } as unknown as WebSocket };
}

const lastSnapshot = (msgs: Array<Record<string, unknown>>): SnapshotMsg =>
  msgs.filter((m): m is Record<string, unknown> & SnapshotMsg => m.t === 's').at(-1)!;

/** A live room with a T holding an AK (and the default pistol), plus a predictor synced to the server. */
function armedRoom() {
  const room = new Room('testarena', FAST);
  const rec = fakeWs();
  const me = room.addPlayer(rec.ws, 'T1', 'T');
  room.addPlayer(null, 'CT1', 'CT');
  for (let i = 0; i < 800 && room.phase !== 'live'; i++) step(room);
  expect(room.phase).toBe('live');
  const p = room.players.get(me.id)!;
  const ak = getWeapon('ak47');
  p.primary = { id: ak.id, ammo: ak.magazine, reserve: ak.reserve };
  p.activeSlot = 1;
  const predictor = new Predictor(room.map);
  /** Let a snapshot carry the current server state, then sync the predictor to it. */
  const sync = (): SnapshotMsg => {
    step(room);
    step(room);
    const snap = lastSnapshot(rec.msgs);
    predictor.reconcile({ ...p.pos }, p.lastSeq, true, loadoutFromSelf(snap.me!));
    return snap;
  };
  /** Feed the same inputs to the predictor and the room, one per server tick. */
  const run = (inputs: Array<{ b: number; w?: number }>): void => {
    for (const { b, w } of inputs) {
      const input = predictor.buildInput(b, 0, room.tick, w);
      predictor.applyLocal(input, true);
      room.handleInput(p.id, input);
      step(room);
    }
  };
  const expectSamePos = (): void => {
    expect(predictor.pos.x).toBeCloseTo(p.pos.x, 9);
    expect(predictor.pos.y).toBeCloseTo(p.pos.y, 9);
  };
  sync();
  return { room, p, predictor, msgs: rec.msgs, sync, run, expectSamePos };
}

const MOVE = BTN.RIGHT | BTN.DOWN;
const ticks = (n: number, at: (i: number) => { b: number; w?: number }) => Array.from({ length: n }, (_, i) => at(i));

describe('client prediction matches a server Room run of the same inputs (#149)', () => {
  it('across a slot switch, and after reconciling against the latest snapshot', () => {
    const { p, predictor, msgs, run, expectSamePos } = armedRoom();
    expect(lastSnapshot(msgs).me?.pw).toBe('ak47');
    run(ticks(12, (i) => ({ b: MOVE, w: i === 1 ? 3 : undefined }))); // 1 = AK, 2 = knife out, rest knife
    expect(p.activeSlot).toBe(3);
    expectSamePos();

    // lands in the same spot, give or take the snapshot's position rounding
    const latest = lastSnapshot(msgs);
    const self = latest.p.find(([id]) => id === p.id)!;
    predictor.reconcile({ x: self[1], y: self[2] }, latest.a, true, loadoutFromSelf(latest.me!));
    expect(Math.abs(predictor.pos.x - p.pos.x)).toBeLessThanOrEqual(0.05);
    expect(Math.abs(predictor.pos.y - p.pos.y)).toBeLessThanOrEqual(0.05);
  });

  it('across a G drop, pressed and then held', () => {
    const { p, predictor, run, expectSamePos } = armedRoom();
    run(ticks(12, (i) => ({ b: MOVE | (i >= 1 ? BTN.DROP : 0) }))); // 1 = AK, 2 = drop, rest held: no second drop
    expect(p.primary).toBeNull();
    expect(p.activeSlot).toBe(2);
    expect(predictor.loadout).toMatchObject({ slot: 2, secondary: p.secondary!.id });
    expectSamePos();
  });

  it('across throwing the last grenade', () => {
    const { p, predictor, sync, run, expectSamePos } = armedRoom();
    p.nades = ['flash'];
    p.activeSlot = 4;
    sync();
    expect(predictor.loadout).toMatchObject({ slot: 4, nades: 1 });
    run(ticks(12, (i) => ({ b: MOVE | (i === 0 ? BTN.ATTACK : 0) }))); // throw moves at grenade speed, then AK
    expect(p.nades).toEqual([]);
    expect(p.activeSlot).toBe(1);
    expect(predictor.loadout).toMatchObject({ slot: 1, nades: 0 });
    expectSamePos();
  });
});
