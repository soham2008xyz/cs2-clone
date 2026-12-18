import { describe, expect, it } from 'vitest';
import { BTN, PICKUP_RADIUS } from '@cs2d/shared';
import { Room } from '../src/room.js';
import { FAST, feeder, guts, liveRoom, plantBomb, step, stepUntil } from './roomHelpers.js';

describe('reload interruption', () => {
  it('is cancelled by switching weapon slots', () => {
    const { room, send } = liveRoom();
    const t = room.addPlayer(null, 'T1', 'T');
    room.addPlayer(null, 'CT1', 'CT');
    stepUntil(room, () => room.phase === 'live');

    t.primary = { id: 'ak47', ammo: 0, reserve: 90 };
    t.activeSlot = 1;
    t.reloadEndTick = room.tick + 500;

    send(t.id, 0, { w: 3 }); // switch to knife
    step(room, 1);
    expect(t.activeSlot).toBe(3);
    expect(t.reloadEndTick).toBe(0);
  });

  it('is cancelled by dropping the active weapon', () => {
    const { room, send } = liveRoom();
    const t = room.addPlayer(null, 'T1', 'T');
    room.addPlayer(null, 'CT1', 'CT');
    stepUntil(room, () => room.phase === 'live');

    t.primary = { id: 'ak47', ammo: 0, reserve: 90 };
    t.activeSlot = 1;
    t.reloadEndTick = room.tick + 500;

    send(t.id, BTN.DROP);
    step(room, 1);
    expect(t.primary).toBeNull();
    expect(t.reloadEndTick).toBe(0);
  });

  it('is cancelled by buying a replacement weapon', () => {
    const { room } = liveRoom();
    const t = room.addPlayer(null, 'T1', 'T');
    room.addPlayer(null, 'CT1', 'CT');
    stepUntil(room, () => room.phase === 'freeze'); // buy window: freeze + in buyzone (spawn)

    t.primary = { id: 'ak47', ammo: 0, reserve: 90 };
    t.activeSlot = 1;
    t.reloadEndTick = room.tick + 500;
    t.money = 3000;

    room.handleBuy(t.id, 'galil'); // T-exclusive rifle
    expect(t.primary?.id).toBe('galil');
    expect(t.reloadEndTick).toBe(0);
  });
});

describe('plant/defuse interruption', () => {
  it('releasing USE mid-plant resets progress to zero', () => {
    const { room, send } = liveRoom();
    const t = room.addPlayer(null, 'T1', 'T');
    room.addPlayer(null, 'CT1', 'CT');
    stepUntil(room, () => room.phase === 'live');

    t.pos = { ...room.map.siteCenters.A! };
    send(t.id, BTN.USE);
    step(room, 1);
    expect(t.actionStartTick).toBeGreaterThan(0);

    send(t.id, 0); // release USE
    step(room, 1);
    expect(t.actionStartTick).toBe(0);
  });

  it('moving mid-defuse resets progress to zero', () => {
    const { room, send } = liveRoom();
    const t = room.addPlayer(null, 'T1', 'T');
    const ct = room.addPlayer(null, 'CT1', 'CT');
    stepUntil(room, () => room.phase === 'live');
    plantBomb(room, send, t);

    ct.pos = { ...guts(room).bomb.pos };
    send(ct.id, BTN.USE);
    step(room, 1);
    expect(ct.actionStartTick).toBeGreaterThan(0);

    send(ct.id, BTN.USE | BTN.RIGHT); // moving while still holding USE
    step(room, 1);
    expect(ct.actionStartTick).toBe(0);
  });

  it('plants while holding a direction into a wall (pinned in place, not moving)', () => {
    const room = new Room('dust2', FAST);
    const send = feeder(room);
    const t = room.addPlayer(null, 'T1', 'T');
    room.addPlayer(null, 'CT1', 'CT');
    stepUntil(room, () => room.phase === 'live');

    // a site tile whose northern neighbour is solid, so holding UP pins the player there
    const { map } = room;
    let tile: { x: number; y: number } | null = null;
    for (let ty = 0; ty < map.height && !tile; ty++) {
      for (let tx = 0; tx < map.width && !tile; tx++) {
        const cx = (tx + 0.5) * 32;
        const cy = (ty + 0.5) * 32;
        if (map.siteAt(cx, cy) !== null && map.isSolid(tx, ty - 1)) tile = { x: cx, y: cy };
      }
    }
    expect(tile).not.toBeNull();
    t.pos = { ...tile! };

    stepUntil(
      room,
      () => {
        send(t.id, BTN.USE | BTN.UP);
        return room.phase === 'planted';
      },
      120,
    );
    expect(room.phase).toBe('planted');
  });

  it('rejects planting off-site regardless of how long USE is held', () => {
    const { room, send } = liveRoom();
    const t = room.addPlayer(null, 'T1', 'T');
    room.addPlayer(null, 'CT1', 'CT');
    stepUntil(room, () => room.phase === 'live');

    t.pos = { x: 3.5 * 32, y: 3.5 * 32 }; // T spawn area, not site A
    for (let i = 0; i < 20; i++) {
      send(t.id, BTN.USE);
      step(room, 1);
    }
    expect(room.phase).toBe('live'); // never transitions to planted
    expect(t.actionStartTick).toBe(0);
  });
});

describe('bomb carrier lifecycle', () => {
  it('drops where the carrier died', () => {
    const { room } = liveRoom();
    const t = room.addPlayer(null, 'T1', 'T');
    const owner = room.addPlayer(null, 'CT1', 'CT');
    stepUntil(room, () => room.phase === 'live');

    expect(t.hasBomb).toBe(true); // sole T carries
    t.pos = { x: 222, y: 111 };
    t.hp = 0.4; // one fire tick kills
    guts(room).fires.set(301, {
      id: 301, kind: 'molotov', pos: { ...t.pos }, untilTick: room.tick + 600,
      ownerId: owner.id, ownerTeam: 'CT',
    });
    step(room, 1);

    expect(t.alive).toBe(false);
    expect(t.hasBomb).toBe(false);
    expect(guts(room).bomb.mode).toBe('dropped');
    expect(guts(room).bomb.pos).toEqual({ x: 222, y: 111 });
  });

  it('is only picked up by a nearby, alive T player', () => {
    const { room } = liveRoom();
    const otherT = room.addPlayer(null, 'T2', 'T');
    const ct = room.addPlayer(null, 'CT1', 'CT');
    stepUntil(room, () => room.phase === 'live');

    otherT.hasBomb = false;
    guts(room).bomb = { mode: 'dropped', pos: { x: 500, y: 200 }, carrierId: 0, explodeTick: 0 };

    ct.pos = { ...guts(room).bomb.pos }; // wrong team, right on top
    step(room, 1);
    expect(guts(room).bomb.mode).toBe('dropped');

    otherT.pos = { x: guts(room).bomb.pos.x + PICKUP_RADIUS + 10, y: guts(room).bomb.pos.y }; // right team, out of range
    step(room, 1);
    expect(guts(room).bomb.mode).toBe('dropped');

    otherT.pos = { x: guts(room).bomb.pos.x + PICKUP_RADIUS - 1, y: guts(room).bomb.pos.y }; // right team, in range
    step(room, 1);
    expect(guts(room).bomb.mode).toBe('carried');
    expect(otherT.hasBomb).toBe(true);
  });
});
