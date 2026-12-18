import { afterEach, describe, expect, it, vi } from 'vitest';
import { START_MONEY, type TeamId } from '@cs2d/shared';
import { Room } from '../src/room.js';
import { RoomManager } from '../src/roomManager.js';

const count = (room: Room, team: TeamId): number => [...room.players.values()].filter((p) => p.team === team).length;

describe('team balance and caps (#152)', () => {
  const rooms: Room[] = [];
  const make = (): Room => {
    const r = new Room('testarena');
    rooms.push(r);
    return r;
  };
  afterEach(() => {
    for (const r of rooms) r.stop();
    rooms.length = 0;
    vi.restoreAllMocks();
  });

  it('seats the sixth T request in an empty room on CT', () => {
    const room = make();
    const seated = Array.from({ length: 6 }, (_, i) => room.addHuman(null, `H${i}`, 'T').team);
    expect(seated[5]).toBe('CT');
    expect(seated).toEqual(['T', 'CT', 'T', 'CT', 'T', 'CT']); // humans never more than one apart
  });

  it('caps a side at half the room even without the human balance rule', () => {
    const room = make();
    for (let i = 0; i < 6; i++) room.addPlayer(null, `P${i}`, 'T');
    expect(count(room, 'T')).toBe(5);
    expect(count(room, 'CT')).toBe(1);
  });

  it('auto-join counts humans before bots', () => {
    const room = make();
    for (let i = 0; i < 3; i++) room.addBot('T');
    room.addHuman(null, 'CT1', 'CT');
    expect(room.addHuman(null, 'auto').team).toBe('T'); // T has more players, but no human
  });

  it('refuses setTeam when it would put the humans more than one apart', () => {
    const room = make();
    room.addHuman(null, 'T1', 'T');
    const ct = room.addHuman(null, 'CT1', 'CT');
    room.setTeam(ct.id, 'T');
    expect(ct.team).toBe('CT');
  });

  it('allows setTeam that keeps the humans within one', () => {
    const room = make();
    room.addPlayer(null, 'CT1', 'CT');
    const ct2 = room.addPlayer(null, 'CT2', 'CT');
    room.setTeam(ct2.id, 'T');
    expect(ct2.team).toBe('T');
  });

  it('refuses setTeam into a full side', () => {
    const room = make();
    for (let i = 0; i < 5; i++) room.addBot('T');
    const ct = room.addHuman(null, 'CT1', 'CT');
    room.setTeam(ct.id, 'T');
    expect(ct.team).toBe('CT');
  });

  it('gives late joiners the team average money', () => {
    const room = make();
    const t1 = room.addPlayer(null, 'T1', 'T');
    const t2 = room.addPlayer(null, 'T2', 'T');
    room.addPlayer(null, 'CT1', 'CT');
    room.addPlayer(null, 'CT2', 'CT');
    t1.money = 4000;
    t2.money = 6000;
    vi.spyOn(room, 'phase', 'get').mockReturnValue('live');
    expect(room.addHuman(null, 'late', 'T').money).toBe(5000);
  });

  it('never gives a late joiner less than START_MONEY', () => {
    const room = make();
    const t1 = room.addPlayer(null, 'T1', 'T');
    room.addPlayer(null, 'CT1', 'CT');
    t1.money = 0;
    vi.spyOn(room, 'phase', 'get').mockReturnValue('live');
    expect(room.addHuman(null, 'late', 'T').money).toBe(START_MONEY);
  });

  it('starts warmup joiners on START_MONEY', () => {
    const room = make();
    const t1 = room.addPlayer(null, 'T1', 'T');
    t1.money = 9000;
    expect(room.addHuman(null, 'T2', 'CT').money).toBe(START_MONEY);
  });
});

describe('bot backfill (#152)', () => {
  it('adds the bot to the smaller side, not the leaver’s', () => {
    const manager = new RoomManager();
    const { code } = manager.create('testarena', true);
    const { room } = manager.get(code)!;
    try {
      room.addPlayer(null, 'T1', 'T');
      room.addPlayer(null, 'T2', 'T');
      room.addPlayer(null, 'CT1', 'CT');
      vi.spyOn(room, 'phase', 'get').mockReturnValue('live');
      room.onSlotExpired?.('T'); // a T left, but T still has more players
      expect(count(room, 'CT')).toBe(2);
      expect(count(room, 'T')).toBe(2);
    } finally {
      room.stop();
      vi.restoreAllMocks();
    }
  });
});
