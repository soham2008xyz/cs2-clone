import { describe, expect, it } from 'vitest';
import { BTN, compileMap, DRAW_DELAY_TICKS, getWeapon, MapBuilder, THROW_COOLDOWN_TICKS, stepMovement, TICK_DT, buttonsToMove, type Vec2 } from '@cs2d/shared';
import { Predictor } from '../src/net/prediction.js';

function arena() {
  const b = new MapBuilder(20, 20);
  b.carve(1, 1, 18, 18);
  b.spawn('T', 3, 3);
  b.spawn('CT', 16, 16);
  return compileMap(b.build('arena', 'Arena'));
}

describe('Predictor.applyLocal', () => {
  it('moves using the same shared stepMovement the server runs', () => {
    const map = arena();
    const predictor = new Predictor(map);
    const input = predictor.buildInput(BTN.RIGHT, 0, 0);
    predictor.applyLocal(input, true);

    const expected: Vec2 = stepMovement({ x: 0, y: 0 }, buttonsToMove(BTN.RIGHT), 1, map, TICK_DT);
    expect(predictor.pos).toEqual(expected);
  });

  it('does not move a dead player', () => {
    const map = arena();
    const predictor = new Predictor(map);
    const input = predictor.buildInput(BTN.RIGHT, 0, 0);
    predictor.applyLocal(input, false);
    expect(predictor.pos).toEqual({ x: 0, y: 0 });
  });
});

describe('Predictor.reconcile', () => {
  it('replays only inputs newer than the acked sequence', () => {
    const map = arena();
    const predictor = new Predictor(map);
    for (let i = 0; i < 5; i++) {
      predictor.applyLocal(predictor.buildInput(BTN.RIGHT, 0, 0), true);
    }
    // predictor.seq is now 5; server acked through seq 3, so only inputs 4 and 5 replay
    const serverPos: Vec2 = { x: 1000, y: 1000 };
    predictor.reconcile(serverPos, 3, true);

    let expected = { ...serverPos };
    for (let i = 0; i < 2; i++) {
      expected = stepMovement(expected, buttonsToMove(BTN.RIGHT), 1, map, TICK_DT);
    }
    expect(predictor.pos).toEqual(expected);
  });

  it('clears pending input history when the player is dead, so a later reconcile has nothing to replay', () => {
    const map = arena();
    const predictor = new Predictor(map);
    for (let i = 0; i < 5; i++) {
      predictor.applyLocal(predictor.buildInput(BTN.RIGHT, 0, 0), true);
    }
    predictor.reconcile({ x: 500, y: 500 }, 0, false); // dead: clears pending regardless of ackSeq

    const nextServerPos: Vec2 = { x: 900, y: 900 };
    predictor.reconcile(nextServerPos, 0, true); // no leftover inputs to replay
    expect(predictor.pos).toEqual(nextServerPos);
  });
});

describe('Predictor: weapon switch sets the mobility of that input (#149)', () => {
  const step = (from: Vec2, weapon: string): Vec2 =>
    stepMovement(from, buttonsToMove(BTN.RIGHT), getWeapon(weapon).mobility, arena(), TICK_DT);
  const rifle = { slot: 1, primary: 'ak47', secondary: 'glock', nades: 0 };

  it('an input with w moves at the new weapon\'s speed straight away', () => {
    const predictor = new Predictor(arena());
    const start: Vec2 = { x: 100, y: 100 };
    predictor.reconcile(start, 0, true, rifle);
    predictor.applyLocal(predictor.buildInput(BTN.RIGHT, 0, 0), true); // still the AK
    predictor.applyLocal(predictor.buildInput(BTN.RIGHT, 0, 0, 3), true); // knife out on this input
    predictor.applyLocal(predictor.buildInput(BTN.RIGHT, 0, 0), true); // knife stays out

    expect(predictor.pos).toEqual(step(step(step(start, 'ak47'), 'knife'), 'knife'));
    expect(predictor.loadout.slot).toBe(3);
  });

  it('replays unacked inputs with the switch, starting from the server loadout', () => {
    const predictor = new Predictor(arena());
    predictor.reconcile({ x: 100, y: 100 }, 0, true, rifle);
    predictor.applyLocal(predictor.buildInput(BTN.RIGHT, 0, 0), true); // s=1
    predictor.applyLocal(predictor.buildInput(BTN.RIGHT, 0, 0, 3), true); // s=2 switches to knife
    predictor.applyLocal(predictor.buildInput(BTN.RIGHT, 0, 0), true); // s=3

    // server has processed s=1 only, so it still holds the AK
    const serverPos: Vec2 = { x: 200, y: 200 };
    predictor.reconcile(serverPos, 1, true, rifle);
    expect(predictor.pos).toEqual(step(step(serverPos, 'knife'), 'knife'));
  });

  it('ignores a switch to a slot the player cannot hold, as the server does', () => {
    const predictor = new Predictor(arena());
    const start: Vec2 = { x: 100, y: 100 };
    predictor.reconcile(start, 0, true, rifle);
    predictor.applyLocal(predictor.buildInput(BTN.RIGHT, 0, 0, 4), true); // no grenades
    expect(predictor.pos).toEqual(step(start, 'ak47'));
    expect(predictor.loadout.slot).toBe(1);
  });
});

describe('Predictor: dropping the held gun sets the mobility of that input', () => {
  const step = (from: Vec2, weapon: string, b: number = BTN.RIGHT): Vec2 =>
    stepMovement(from, buttonsToMove(b), getWeapon(weapon).mobility, arena(), TICK_DT);
  const rifle = { slot: 1, primary: 'ak47', secondary: 'glock', nades: 0 };
  const HELD = BTN.RIGHT | BTN.DROP;

  it('drops on the press, not on every tick the key is held', () => {
    const predictor = new Predictor(arena());
    const start: Vec2 = { x: 100, y: 100 };
    predictor.reconcile(start, 0, true, rifle);
    predictor.applyLocal(predictor.buildInput(HELD, 0, 0), true); // AK dropped, pistol out
    predictor.applyLocal(predictor.buildInput(HELD, 0, 0), true); // still held: keeps the pistol

    expect(predictor.pos).toEqual(step(step(start, 'glock', HELD), 'glock', HELD));
    expect(predictor.loadout).toMatchObject({ slot: 2, secondary: 'glock', nades: 0 });
  });

  it('replays from the server loadout without dropping again on a held key', () => {
    const predictor = new Predictor(arena());
    predictor.reconcile({ x: 100, y: 100 }, 0, true, rifle);
    predictor.applyLocal(predictor.buildInput(HELD, 0, 0), true); // s=1 drops the AK
    predictor.applyLocal(predictor.buildInput(HELD, 0, 0), true); // s=2 held

    // server processed s=1: AK gone, pistol out; s=2 must not drop the pistol
    const serverPos: Vec2 = { x: 200, y: 200 };
    predictor.reconcile(serverPos, 1, true, { slot: 2, secondary: 'glock', nades: 0 });
    expect(predictor.pos).toEqual(step(serverPos, 'glock', HELD));
    expect(predictor.loadout.slot).toBe(2);
  });

  it('replays a drop the server has not processed yet', () => {
    const predictor = new Predictor(arena());
    predictor.reconcile({ x: 100, y: 100 }, 0, true, rifle);
    predictor.applyLocal(predictor.buildInput(BTN.RIGHT, 0, 0), true); // s=1
    predictor.applyLocal(predictor.buildInput(HELD, 0, 0), true); // s=2 drops

    const serverPos: Vec2 = { x: 200, y: 200 };
    predictor.reconcile(serverPos, 1, true, rifle);
    expect(predictor.pos).toEqual(step(serverPos, 'glock', HELD));
  });
});

describe('Predictor: review follow-ups', () => {
  const step = (from: Vec2, weapon: string, b: number = BTN.RIGHT): Vec2 =>
    stepMovement(from, buttonsToMove(b), getWeapon(weapon).mobility, arena(), TICK_DT);
  const rifle = { slot: 1, primary: 'ak47', secondary: 'glock', nades: 0 };
  const HELD = BTN.RIGHT | BTN.DROP;

  it('keeps the G press history when a freeze snapshot clears pending inputs', () => {
    const predictor = new Predictor(arena());
    predictor.reconcile({ x: 100, y: 100 }, 0, true, rifle);
    predictor.applyLocal(predictor.buildInput(BTN.RIGHT, 0, 0), false); // s=1
    predictor.applyLocal(predictor.buildInput(HELD, 0, 0), false); // s=2 presses G
    predictor.reconcile({ x: 100, y: 100 }, 1, false, rifle); // freeze: pending cleared before s=2 is acked
    predictor.applyLocal(predictor.buildInput(HELD, 0, 0), true); // s=3 holds G, round now live

    // server dropped the AK on s=2; s=3 must not drop the pistol too
    predictor.reconcile({ x: 100, y: 100 }, 2, true, { slot: 2, secondary: 'glock', nades: 0 });
    expect(predictor.loadout.slot).toBe(2);
  });

  it('replays inputs sent before the client saw the round go live, as the server moves them', () => {
    const predictor = new Predictor(arena());
    const start: Vec2 = { x: 100, y: 100 };
    predictor.reconcile(start, 0, true, rifle);
    predictor.applyLocal(predictor.buildInput(BTN.RIGHT, 0, 0), false); // client still thinks freeze
    expect(predictor.pos).toEqual(start);
    predictor.reconcile(start, 0, true, rifle); // live snapshot, input not acked yet
    expect(predictor.pos).toEqual(step(start, 'ak47'));
  });

  it('moves at grenade (knife) speed on the throw, then at the gun\'s speed after the last grenade', () => {
    const predictor = new Predictor(arena());
    const start: Vec2 = { x: 100, y: 100 };
    const THROW = BTN.RIGHT | BTN.ATTACK;
    predictor.reconcile(start, 0, true, { slot: 4, primary: 'ak47', nades: 1 });
    predictor.applyLocal(predictor.buildInput(THROW, 0, 0), true); // throws the last nade after moving
    predictor.applyLocal(predictor.buildInput(BTN.RIGHT, 0, 0), true); // AK back out

    expect(predictor.pos).toEqual(step(step(start, 'knife', THROW), 'ak47'));
    expect(predictor.loadout).toMatchObject({ slot: 1, primary: 'ak47', nades: 0 });
  });

  it('throws once per press, and not while frozen', () => {
    const predictor = new Predictor(arena());
    const THROW = BTN.RIGHT | BTN.ATTACK;
    predictor.reconcile({ x: 100, y: 100 }, 0, true, { slot: 4, primary: 'ak47', nades: 2 });
    predictor.applyLocal(predictor.buildInput(THROW, 0, 0), false); // frozen: no throw
    expect(predictor.loadout.nades).toBe(2);
    predictor.applyLocal(predictor.buildInput(0, 0, 0), true);
    predictor.applyLocal(predictor.buildInput(THROW, 0, 0), true); // throw
    predictor.applyLocal(predictor.buildInput(THROW, 0, 0), true); // held: no second throw
    expect(predictor.loadout).toMatchObject({ slot: 4, primary: 'ak47', nades: 1 });
  });
});

describe('Predictor: throw timing follows the server', () => {
  const THROW = BTN.ATTACK;

  it('holds a throw through the draw delay after switching to a grenade', () => {
    const predictor = new Predictor(arena());
    predictor.reconcile({ x: 100, y: 100 }, 0, true, { slot: 1, primary: 'ak47', nades: 1 });
    predictor.applyLocal(predictor.buildInput(0, 0, 0, 4), true); // draw starts
    predictor.applyLocal(predictor.buildInput(THROW, 0, 0), true); // too soon
    expect(predictor.loadout.nades).toBe(1);
    for (let i = 0; i < DRAW_DELAY_TICKS; i++) predictor.applyLocal(predictor.buildInput(0, 0, 0), true);
    predictor.applyLocal(predictor.buildInput(THROW, 0, 0), true); // drawn: throws, AK back out
    expect(predictor.loadout).toMatchObject({ slot: 1, nades: 0 });
  });

  it('takes the remaining wait from the server loadout on reconcile', () => {
    const predictor = new Predictor(arena());
    predictor.reconcile({ x: 100, y: 100 }, 0, true, { slot: 4, nades: 2, cd: 2 });
    predictor.applyLocal(predictor.buildInput(THROW, 0, 0), true); // cd 2: no
    predictor.applyLocal(predictor.buildInput(0, 0, 0), true); // cd 1
    predictor.applyLocal(predictor.buildInput(THROW, 0, 0), true); // cd 0: throws
    expect(predictor.loadout).toMatchObject({ slot: 4, nades: 1, cd: THROW_COOLDOWN_TICKS - 1 });
  });
});
