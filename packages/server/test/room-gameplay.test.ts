import { describe, expect, it } from 'vitest';
import { BTN, PICKUP_RADIUS, TICK_RATE } from '@cs2d/shared';
import type { PlayerConn } from '../src/room.js';
import { DRAW_TICKS, guts, liveRoom, step, stepUntil } from './roomHelpers.js';

describe('gameplay features', () => {
  it('helmet strengthens armor against the same blast', () => {
    const { room } = liveRoom();
    const t = room.addPlayer(null, 'T1', 'T');
    const bare = room.addPlayer(null, 'CT1', 'CT');
    const helmeted = room.addPlayer(null, 'CT2', 'CT');
    stepUntil(room, () => room.phase === 'live');

    bare.armor = 100;
    helmeted.armor = 100;
    helmeted.hasHelmet = true;
    bare.pos = { x: 300, y: 150 };
    helmeted.pos = { x: 300, y: 200 }; // both 25px from the blast center

    guts(room).activeNades.set(999, {
      id: 999, kind: 'he', pos: { x: 300, y: 175 }, vel: { x: 0, y: 0 },
      fuseTick: room.tick + 1, bornTick: room.tick, ownerId: t.id, ownerTeam: 'T',
    });
    step(room, 2);

    expect(bare.hp).toBeLessThan(100);
    expect(helmeted.hp).toBeGreaterThan(bare.hp);
  });

  it('G drops the held gun; a teammate standing there picks up primaries and pistols', () => {
    const { room, send } = liveRoom();
    const a = room.addPlayer(null, 'A', 'T');
    const b = room.addPlayer(null, 'B', 'T');
    room.addPlayer(null, 'CT1', 'CT');
    stepUntil(room, () => room.phase === 'live');

    a.primary = { id: 'ak47', ammo: 30, reserve: 90 };
    a.activeSlot = 1;
    b.pos = { ...a.pos };

    send(a.id, BTN.DROP);
    step(room, 1);
    expect(a.primary).toBeNull();
    expect(a.activeSlot).toBe(2); // falls back to the pistol
    expect(b.primary?.id).toBe('ak47'); // walk-over pickup, no USE needed

    send(a.id, 0); // release G so the next press is a fresh edge
    step(room, 1);
    b.secondary = null;
    send(a.id, BTN.DROP); // now drop the pistol — knife remains
    step(room, 1);
    expect(a.secondary).toBeNull();
    expect(a.activeSlot).toBe(3);
    expect((b as PlayerConn).secondary?.id).toBe('glock'); // pistols are picked up too
  });

  it('walking over a dropped gun picks it up without USE', () => {
    const { room, send } = liveRoom();
    const a = room.addPlayer(null, 'A', 'T');
    const b = room.addPlayer(null, 'B', 'T');
    room.addPlayer(null, 'CT1', 'CT');
    stepUntil(room, () => room.phase === 'live');

    a.primary = { id: 'ak47', ammo: 30, reserve: 90 };
    a.activeSlot = 1;
    send(a.id, BTN.DROP);
    step(room, 1);
    expect(guts(room).groundItems.size).toBe(1);

    b.pos = { x: a.pos.x + PICKUP_RADIUS + 5, y: a.pos.y };
    step(room, 1);
    expect(b.primary).toBeNull(); // out of reach

    b.pos = { ...a.pos };
    step(room, 1);
    expect(b.primary?.id).toBe('ak47');
    expect(b.activeSlot).toBe(1);
    expect(guts(room).groundItems.size).toBe(0);
  });

  it('walk-over pickup skips a gun whose slot is already filled', () => {
    const { room } = liveRoom();
    const b = room.addPlayer(null, 'B', 'T');
    room.addPlayer(null, 'CT1', 'CT');
    stepUntil(room, () => room.phase === 'live');

    b.primary = { id: 'm4a1', ammo: 30, reserve: 90 };
    guts(room).groundItems.set(500, { weaponId: 'ak47', pos: { ...b.pos }, ammo: 30, reserve: 90, blockedFor: 0 });
    step(room, 1);
    expect(b.primary?.id).toBe('m4a1');
    expect(guts(room).groundItems.size).toBe(1);
  });

  it('picking up a gun mid-reload cancels the reload instead of filling the new gun (#137)', () => {
    const { room, send } = liveRoom();
    const b = room.addPlayer(null, 'B', 'T');
    room.addPlayer(null, 'CT1', 'CT');
    stepUntil(room, () => room.phase === 'live');

    b.secondary = { id: 'glock', ammo: 1, reserve: 120 };
    b.activeSlot = 2;
    send(b.id, BTN.RELOAD);
    step(room, 1);
    expect(b.reloadEndTick).toBeGreaterThan(0);
    const pistolReloadEnd = b.reloadEndTick;

    step(room, 100);
    guts(room).groundItems.set(500, { weaponId: 'ak47', pos: { ...b.pos }, ammo: 0, reserve: 60, blockedFor: 0 });
    step(room, 1);
    expect(b.activeSlot).toBe(1);
    expect(b.reloadEndTick).toBe(0);
    expect(b.nextShotTick).toBeGreaterThan(room.tick); // draw delay applies, as with a manual switch

    stepUntil(room, () => room.tick > pistolReloadEnd + 5);
    expect(b.primary).toEqual({ id: 'ak47', ammo: 0, reserve: 60 });
    expect(b.secondary?.ammo).toBe(1);
  });

  it('picking up a pistol while holding a rifle keeps the rifle out (#137)', () => {
    const { room } = liveRoom();
    const b = room.addPlayer(null, 'B', 'T');
    room.addPlayer(null, 'CT1', 'CT');
    stepUntil(room, () => room.phase === 'live');

    b.primary = { id: 'ak47', ammo: 30, reserve: 90 };
    b.secondary = null;
    b.activeSlot = 1;
    guts(room).groundItems.set(500, { weaponId: 'usp', pos: { ...b.pos }, ammo: 12, reserve: 24, blockedFor: 0 });
    step(room, 1);
    expect((b as PlayerConn).secondary?.id).toBe('usp'); // cast undoes the narrowing from the null assignment above
    expect(b.activeSlot).toBe(1);
  });

  it('the dropper does not auto-regrab their own drop until they step away', () => {
    const { room, send } = liveRoom();
    const a = room.addPlayer(null, 'A', 'T');
    room.addPlayer(null, 'CT1', 'CT');
    stepUntil(room, () => room.phase === 'live');

    a.primary = { id: 'ak47', ammo: 30, reserve: 90 };
    a.activeSlot = 1;
    send(a.id, BTN.DROP);
    step(room, 5);
    expect(a.primary).toBeNull(); // standing on it doesn't re-pick

    const dropPos = { ...a.pos };
    a.pos = { x: dropPos.x + PICKUP_RADIUS + 5, y: dropPos.y };
    step(room, 1);
    a.pos = dropPos; // walk back over it
    step(room, 1);
    expect(a.primary?.id).toBe('ak47');
  });

  it('the dropper can still grab their own drop immediately with USE', () => {
    const { room, send } = liveRoom();
    const a = room.addPlayer(null, 'A', 'T');
    room.addPlayer(null, 'CT1', 'CT');
    stepUntil(room, () => room.phase === 'live');

    a.primary = { id: 'ak47', ammo: 30, reserve: 90 };
    a.activeSlot = 1;
    send(a.id, BTN.DROP);
    step(room, 1);
    send(a.id, BTN.USE);
    step(room, 1);
    expect(a.primary?.id).toBe('ak47');
  });

  it('pressing 4 while holding a grenade cycles the carried nades', () => {
    const { room, send } = liveRoom();
    const t = room.addPlayer(null, 'T1', 'T');
    room.addPlayer(null, 'CT1', 'CT');
    stepUntil(room, () => room.phase === 'live');

    t.nades = ['smoke', 'flash', 'he'];
    send(t.id, 0, { w: 4 }); // draw the grenade slot (no rotation)
    step(room, DRAW_TICKS); // the room makes a fresh grenade draw wait
    expect(t.nades).toEqual(['smoke', 'flash', 'he']);

    send(t.id, 0, { w: 4 }); // already on slot 4: cycle
    step(room, 1);
    expect(t.nades).toEqual(['flash', 'he', 'smoke']);

    send(t.id, BTN.ATTACK); // throws the cycled-to front nade
    step(room, 1);
    expect([...guts(room).activeNades.values()][0]?.kind).toBe('flash');
    expect(t.nades).toEqual(['he', 'smoke']);
  });

  it('a burst of queued inputs throws at most one grenade per tick (#138)', () => {
    const { room, send } = liveRoom();
    const t = room.addPlayer(null, 'T1', 'T');
    room.addPlayer(null, 'CT1', 'CT');
    stepUntil(room, () => room.phase === 'live');

    t.nades = ['he', 'flash', 'flash', 'smoke'];
    send(t.id, 0, { w: 4 });
    step(room, TICK_RATE); // grenade fully drawn
    for (let i = 0; i < 4; i++) {
      send(t.id, 0, { w: 4 });
      send(t.id, BTN.ATTACK);
    }
    step(room, 1);

    expect(guts(room).activeNades.size).toBe(1);
    expect(t.nades).toHaveLength(3);
  });

  it('a fresh grenade draw delays the throw, and throws are spaced by a cooldown', () => {
    const { room, send } = liveRoom();
    const t = room.addPlayer(null, 'T1', 'T');
    room.addPlayer(null, 'CT1', 'CT');
    stepUntil(room, () => room.phase === 'live');

    t.nades = ['flash', 'flash'];
    send(t.id, BTN.ATTACK, { w: 4 }); // switch and throw in one input
    step(room, 1);
    expect(guts(room).activeNades.size).toBe(0);

    step(room, TICK_RATE);
    send(t.id, 0);
    send(t.id, BTN.ATTACK);
    step(room, 1);
    expect(guts(room).activeNades.size).toBe(1);

    send(t.id, 0); // next tick: fresh press, but still on cooldown
    step(room, 1);
    send(t.id, BTN.ATTACK);
    step(room, 1);
    expect(t.nades).toEqual(['flash']);
  });

  it('a survivor with no pistol keeps their primary and gets a fresh pistol next round', () => {
    const { room } = liveRoom();
    const a = room.addPlayer(null, 'A', 'T');
    const ct = room.addPlayer(null, 'CT1', 'CT');
    stepUntil(room, () => room.phase === 'live');

    a.primary = { id: 'ak47', ammo: 30, reserve: 90 };
    a.activeSlot = 1;
    a.secondary = null; // dropped the pistol earlier in the round

    ct.hp = 0;
    ct.alive = false; // T wins by elimination; A survives into round 2
    stepUntil(room, () => room.phase === 'freeze' && guts(room).roundNumber === 2);

    expect(a.primary?.id).toBe('ak47'); // rifle survives the round
    expect((a as PlayerConn).secondary?.id).toBe('glock'); // missing pistol restocked
    expect(a.activeSlot).toBe(1);
  });

  it('death drops both carried guns, not just the primary', () => {
    const { room } = liveRoom();
    const victim = room.addPlayer(null, 'V', 'T');
    room.addPlayer(null, 'T2', 'T');
    const owner = room.addPlayer(null, 'CT1', 'CT');
    stepUntil(room, () => room.phase === 'live');

    victim.primary = { id: 'ak47', ammo: 30, reserve: 90 };
    victim.secondary = { id: 'deagle', ammo: 7, reserve: 35 };
    victim.hp = 0.4; // one fire tick kills
    guts(room).fires.set(201, {
      id: 201, kind: 'molotov', pos: { ...victim.pos }, untilTick: room.tick + 600,
      ownerId: owner.id, ownerTeam: 'CT',
    });
    step(room, 1);

    expect(victim.alive).toBe(false);
    const dropped = [...guts(room).groundItems.values()].map((g) => g.weaponId).sort();
    expect(dropped).toEqual(['ak47', 'deagle']);
  });

  it('smoke blooms where it rests instead of on a mid-flight timer', () => {
    const { room, send } = liveRoom();
    const t = room.addPlayer(null, 'T1', 'T');
    room.addPlayer(null, 'CT1', 'CT');
    stepUntil(room, () => room.phase === 'live');

    t.pos = { x: 150, y: 150 };
    t.nades = ['smoke'];
    send(t.id, 0, { w: 4 });
    step(room, DRAW_TICKS); // the room makes a fresh grenade draw wait
    send(t.id, BTN.ATTACK); // thrown rightward across open ground
    step(room, 1);

    step(room, 135); // 2.25s: the old 2s fuse would already have popped
    expect(guts(room).smokes.size).toBe(0); // still sliding
    step(room, 90); // past rest / hard cap
    expect(guts(room).smokes.size).toBe(1);
  });

  it('molotov ignites on wall impact, long before any fuse', () => {
    const { room, send } = liveRoom();
    const t = room.addPlayer(null, 'T1', 'T');
    room.addPlayer(null, 'CT1', 'CT');
    stepUntil(room, () => room.phase === 'live');

    t.pos = { x: 64, y: 150 }; // one tile from the west wall
    t.nades = ['molotov'];
    send(t.id, 0, { w: 4 });
    step(room, DRAW_TICKS); // the room makes a fresh grenade draw wait
    send(t.id, BTN.ATTACK, { a: Math.PI }); // hurl it straight at the wall
    step(room, 1);

    step(room, 15); // impact after ~4 ticks; old fuse was 96 ticks
    expect(guts(room).fires.size).toBe(1);
  });
});
