import { afterEach, describe, expect, it, vi } from 'vitest';
import { MAX_PLAYERS_PER_ROOM } from '@cs2d/shared';
import { Room, RoomFullError } from '../src/room.js';

describe('room capacity', () => {
  const rooms: Room[] = [];
  const make = (): Room => {
    const r = new Room('testarena');
    rooms.push(r);
    return r;
  };
  afterEach(() => {
    for (const r of rooms) r.stop();
    rooms.length = 0;
  });

  it('refuses joins past MAX_PLAYERS_PER_ROOM', () => {
    const room = make();
    for (let i = 0; i < MAX_PLAYERS_PER_ROOM; i++) room.addPlayer(null, `P${i}`);
    expect(room.isFull).toBe(true);
    expect(() => room.addPlayer(null, 'extra')).toThrow(RoomFullError);
    expect(room.players.size).toBe(MAX_PLAYERS_PER_ROOM);
  });

  it('counts bots toward the cap', () => {
    const room = make();
    room.fillBots(5);
    expect(room.players.size).toBe(MAX_PLAYERS_PER_ROOM);
    expect(room.isFull).toBe(true);
    expect(() => room.addPlayer(null, 'human')).toThrow(RoomFullError);
  });

  it('fillBots stops at the cap when the teams are lopsided', () => {
    const room = make();
    for (let i = 0; i < 6; i++) room.addPlayer(null, `H${i}`, 'T'); // 6 humans on T: more than perTeam
    room.fillBots(5);
    expect(room.players.size).toBe(MAX_PLAYERS_PER_ROOM);
  });

  it('frees a slot when a player leaves', () => {
    const room = make();
    const first = room.addPlayer(null, 'first');
    for (let i = 1; i < MAX_PLAYERS_PER_ROOM; i++) room.addPlayer(null, `P${i}`);
    room.removePlayer(first.id);
    expect(room.isFull).toBe(false);
    expect(() => room.addPlayer(null, 'again')).not.toThrow();
  });

  describe('humans displace bots (#129)', () => {
    it('a 1-human + 9-bot room seats a second human in a bot slot', () => {
      const room = make();
      room.addPlayer(null, 'A', 'T');
      room.fillBots(5);
      expect(room.isFull).toBe(true);
      expect(room.hasHumanSlot).toBe(true);
      const b = room.addHuman(null, 'B');
      expect(room.players.size).toBe(MAX_PLAYERS_PER_ROOM);
      expect(room.players.get(b.id)?.name).toBe('B');
      expect(room.botCount).toBe(8);
    });

    it('takes a bot from the requested team when it has one', () => {
      const room = make();
      room.addPlayer(null, 'A', 'T');
      room.fillBots(5);
      const b = room.addHuman(null, 'B', 'CT');
      expect(b.team).toBe('CT');
      const teams = [...room.players.values()].map((p) => p.team);
      expect(teams.filter((t) => t === 'T')).toHaveLength(5);
      expect(teams.filter((t) => t === 'CT')).toHaveLength(5);
    });

    it('with no team asked, inherits the evicted bot\'s team from the larger side', () => {
      const room = make();
      for (let i = 0; i < 4; i++) room.addPlayer(null, `H${i}`, 'T');
      for (let i = 0; i < 6; i++) room.addBot('CT');
      const b = room.addHuman(null, 'B');
      expect(b.team).toBe('CT');
    });

    it('prefers a dead bot mid-round', () => {
      const room = make();
      room.addPlayer(null, 'A', 'T');
      room.fillBots(5);
      const bots = [...room.players.values()].filter((p) => p.name.startsWith('Bot_') && p.team === 'CT');
      const dead = bots[2];
      dead.alive = false;
      room.addHuman(null, 'B', 'CT');
      expect(room.players.has(dead.id)).toBe(false);
      for (const b of bots) if (b !== dead) expect(room.players.has(b.id)).toBe(true);
    });

    it('mid-round, never replaces a team\'s last living player', () => {
      const room = make();
      for (let i = 0; i < 5; i++) room.addPlayer(null, `T${i}`, 'T');
      for (let i = 0; i < 4; i++) room.addPlayer(null, `C${i}`, 'CT');
      const lastCt = room.addBot('CT');
      for (const p of room.players.values()) if (p.team === 'CT' && p !== lastCt) p.alive = false;
      vi.spyOn(room, 'phase', 'get').mockReturnValue('live');
      expect(room.hasHumanSlot).toBe(false);
      expect(() => room.addHuman(null, 'B', 'CT')).toThrow(RoomFullError);
      expect(room.players.has(lastCt.id)).toBe(true);
    });

    it('mid-round, replaces a living bot that still has a living teammate', () => {
      const room = make();
      room.addPlayer(null, 'A', 'T');
      room.fillBots(5);
      vi.spyOn(room, 'phase', 'get').mockReturnValue('live');
      const b = room.addHuman(null, 'B', 'CT');
      expect(b.alive).toBe(false); // late joiners wait dead
      expect([...room.players.values()].filter((p) => p.team === 'CT' && p.alive)).toHaveLength(4);
    });

    it('passes the bomb on when the evicted bot carries it', () => {
      const room = make();
      for (let i = 0; i < MAX_PLAYERS_PER_ROOM - 1; i++) room.addPlayer(null, `H${i}`, i % 2 ? 'T' : 'CT');
      const carrier = room.addBot('T');
      carrier.hasBomb = true;
      room.addHuman(null, 'B');
      expect(room.players.has(carrier.id)).toBe(false);
      expect([...room.players.values()].some((p) => p.hasBomb)).toBe(false);
      expect(room.bombInfo.mode).toBe('dropped');
    });

    it('still refuses when every slot holds a human', () => {
      const room = make();
      for (let i = 0; i < MAX_PLAYERS_PER_ROOM; i++) room.addPlayer(null, `P${i}`);
      expect(room.hasHumanSlot).toBe(false);
      expect(() => room.addHuman(null, 'extra')).toThrow(RoomFullError);
    });

    it('a human who left a full backfill room rejoins in place of the backfill bot', () => {
      const room = make();
      const a = room.addPlayer(null, 'A', 'T');
      room.fillBots(5);
      const team = room.removePlayer(a.id)!;
      room.addBot(team); // what app.ts does on close with backfill on
      expect(room.isFull).toBe(true);
      const back = room.addHuman(null, 'A', 'T');
      expect(back.team).toBe('T');
      expect(room.players.size).toBe(MAX_PLAYERS_PER_ROOM);
      expect(room.botCount).toBe(9);
    });
  });
});
