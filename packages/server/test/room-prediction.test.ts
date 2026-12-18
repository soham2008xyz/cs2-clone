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
  const p = room.players.get(me.id)!;
  const ak = getWeapon('ak47');
  p.primary = { id: ak.id, ammo: ak.magazine, reserve: ak.reserve };
  p.activeSlot = 1;
  step(room);
  step(room);
  const predictor = new Predictor(room.map);
  predictor.reconcile({ ...p.pos }, p.lastSeq, true, loadoutFromSelf(lastSnapshot(rec.msgs).me!));
  return { room, p, predictor };
}

describe('client prediction matches the server across a weapon switch (#149)', () => {
  it('predicts the same position across a G drop, pressed and then held', () => {
    const { room, p, predictor } = armedRoom();
    expect(room.phase).toBe('live');
    expect(predictor.loadout.primary).toBe('ak47');
    // 1 = AK, 2 = G pressed (AK dropped, pistol out), the rest keep G held: no second drop
    for (let i = 0; i < 12; i++) {
      const input = predictor.buildInput(BTN.RIGHT | BTN.DOWN | (i >= 1 ? BTN.DROP : 0), 0, room.tick);
      predictor.applyLocal(input, true);
      room.handleInput(p.id, input);
      step(room);
    }
    expect(p.primary).toBeNull();
    expect(p.activeSlot).toBe(2);
    expect(predictor.loadout).toMatchObject({ slot: 2, secondary: p.secondary!.id });
    expect(predictor.pos.x).toBeCloseTo(p.pos.x, 9);
    expect(predictor.pos.y).toBeCloseTo(p.pos.y, 9);
  });

  it('predicts the same position as a Room run of the same inputs', () => {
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
    step(room);
    step(room); // a snapshot that carries the AK
    const snap = lastSnapshot(rec.msgs);
    expect(snap.me?.pw).toBe('ak47');

    const predictor = new Predictor(room.map);
    predictor.reconcile({ ...p.pos }, p.lastSeq, true, loadoutFromSelf(snap.me!));

    // 1 = AK, 2 = knife switch, the rest keep the knife out; send one input per server tick
    for (let i = 0; i < 12; i++) {
      const input = predictor.buildInput(BTN.RIGHT | BTN.DOWN, 0, room.tick, i === 1 ? 3 : undefined);
      predictor.applyLocal(input, true);
      room.handleInput(me.id, input);
      step(room);
    }
    expect(p.activeSlot).toBe(3);
    expect(predictor.pos.x).toBeCloseTo(p.pos.x, 9);
    expect(predictor.pos.y).toBeCloseTo(p.pos.y, 9);

    // reconciling against the latest snapshot lands in the same spot, give or take the snapshot's position rounding
    const latest = lastSnapshot(rec.msgs);
    const self = latest.p.find(([id]) => id === me.id)!;
    predictor.reconcile({ x: self[1], y: self[2] }, latest.a, true, loadoutFromSelf(latest.me!));
    expect(Math.abs(predictor.pos.x - p.pos.x)).toBeLessThanOrEqual(0.05);
    expect(Math.abs(predictor.pos.y - p.pos.y)).toBeLessThanOrEqual(0.05);
  });
});
