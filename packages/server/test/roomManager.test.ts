import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WebSocket } from 'ws';
import { IdleRoomCapError, RoomCapError, RoomManager } from '../src/roomManager.js';

describe('RoomManager', () => {
  const manager = new RoomManager();
  const createdCodes: string[] = [];

  // create() starts a real setInterval on the underlying Room; stop every
  // room we made so no leftover timers keep firing across the vitest process
  function create(map = 'testarena') {
    const meta = manager.create(map, false);
    createdCodes.push(meta.code);
    return meta;
  }

  afterEach(() => {
    for (const code of createdCodes) manager.get(code)?.room.stop();
    createdCodes.length = 0;
    vi.restoreAllMocks();
  });

  it('generates unique join codes', () => {
    const codes = new Set<string>();
    for (let i = 0; i < 50; i++) codes.add(create().code);
    expect(codes.size).toBe(50);
  });

  it('get() looks up rooms case-insensitively', () => {
    const meta = create();
    expect(manager.get(meta.code.toLowerCase())?.meta.code).toBe(meta.code);
    expect(manager.get(meta.code.toUpperCase())?.meta.code).toBe(meta.code);
  });

  it('list() excludes rooms with no players', () => {
    const meta = create();
    expect(manager.list().some((r) => r.code === meta.code)).toBe(false);

    const { room } = manager.get(meta.code)!;
    room.addPlayer(null, 'A', 'T');
    expect(manager.list().some((r) => r.code === meta.code)).toBe(true);
  });

  it('reap() leaves a fresh human-less room alone within the grace window', () => {
    const meta = create();
    manager.reap(); // real Date.now(): still inside REAP_GRACE_MS (60s)
    expect(manager.get(meta.code)).toBeDefined();
  });

  it('reap() drops a human-less room once REAP_GRACE_MS has elapsed', () => {
    const meta = create();
    manager.reap(); // real Date.now(), asserted before installing any spy
    expect(manager.get(meta.code)).toBeDefined();

    const realNow = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(realNow + 61_000); // past the 60s grace window
    manager.reap();
    expect(manager.get(meta.code)).toBeUndefined();
  });

  it('never drops a room with a connected human, regardless of age', () => {
    const meta = create();
    const { room } = manager.get(meta.code)!;
    const humanWs = { send: () => {} } as unknown as WebSocket;
    room.addPlayer(humanWs, 'Human', 'T');

    const realNow = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(realNow + 61_000);
    manager.reap();
    expect(manager.get(meta.code)).toBeDefined();
  });

  describe('room cap', () => {
    it('refuses to create rooms past the cap', () => {
      const capped = new RoomManager(2);
      const a = capped.create('testarena', false);
      const b = capped.create('testarena', false);
      expect(() => capped.create('testarena', false)).toThrow(RoomCapError);
      expect(capped.size).toBe(2);
      capped.get(a.code)?.room.stop();
      capped.get(b.code)?.room.stop();
    });

    it('frees a slot once an abandoned room is reaped', () => {
      vi.useFakeTimers();
      const capped = new RoomManager(1);
      capped.create('testarena', false);
      expect(() => capped.create('testarena', false)).toThrow(RoomCapError); // still inside the grace window
      vi.advanceTimersByTime(61000);
      const meta = capped.create('testarena', false); // create() reaps first
      expect(capped.size).toBe(1);
      capped.get(meta.code)?.room.stop();
      vi.useRealTimers();
    });
  });

  it('list() flags full rooms', () => {
    const meta = create();
    const { room } = manager.get(meta.code)!;
    for (let i = 0; i < 9; i++) room.addPlayer(null, `P${i}`);
    expect(manager.list().find((r) => r.code === meta.code)?.full).toBe(false);
    room.addPlayer(null, 'last');
    expect(manager.list().find((r) => r.code === meta.code)).toMatchObject({ players: 10, full: true });
  });

  it('list() reports a room full only of bots as joinable (#129)', () => {
    const meta = create();
    const { room } = manager.get(meta.code)!;
    room.addPlayer(null, 'A');
    room.fillBots(5);
    expect(manager.list().find((r) => r.code === meta.code)).toMatchObject({ players: 10, full: false });
  });

  describe('per-IP idle room cap and short grace', () => {
    const humanWs = () => ({ send: () => {} }) as unknown as WebSocket;
    let t = 1_000_000;
    const managers: RoomManager[] = [];
    const make = (opts: { maxIdleRoomsPerIp?: number; emptyRoomGraceMs?: number } = {}) => {
      const m = new RoomManager(Infinity, undefined, { maxIdleRoomsPerIp: 3, emptyRoomGraceMs: 20_000, now: () => t, ...opts });
      managers.push(m);
      return m;
    };
    afterEach(() => {
      for (const m of managers) for (const code of m.codes()) m.get(code)?.room.stop();
      managers.length = 0;
      t = 1_000_000;
    });

    it('refuses room N+1 from one IP while the first N have never had a human', () => {
      const m = make();
      for (let i = 0; i < 3; i++) m.create('testarena', false, {}, 'normal', '1.1.1.1');
      expect(() => m.create('testarena', false, {}, 'normal', '1.1.1.1')).toThrow(IdleRoomCapError);
      expect(m.size).toBe(3);
    });

    it('does not count rooms made by other IPs', () => {
      const m = make();
      for (let i = 0; i < 3; i++) m.create('testarena', false, {}, 'normal', '1.1.1.1');
      expect(() => m.create('testarena', false, {}, 'normal', '2.2.2.2')).not.toThrow();
    });

    it('stops counting a room once a human has joined it, even after they leave', () => {
      const m = make();
      const first = m.create('testarena', false, {}, 'normal', '1.1.1.1');
      m.create('testarena', false, {}, 'normal', '1.1.1.1');
      m.create('testarena', false, {}, 'normal', '1.1.1.1');
      const { room } = m.get(first.code)!;
      const p = room.addPlayer(humanWs(), 'Human', 'T');
      room.removePlayer(p.id);
      expect(() => m.create('testarena', false, {}, 'normal', '1.1.1.1')).not.toThrow();
    });

    it('does not count a room that only has bots', () => {
      const m = make({ maxIdleRoomsPerIp: 1 });
      const meta = m.create('testarena', false, {}, 'normal', '1.1.1.1');
      m.get(meta.code)!.room.addPlayer(null, 'Bot', 'T');
      expect(() => m.create('testarena', false, {}, 'normal', '1.1.1.1')).toThrow(IdleRoomCapError);
    });

    it('frees the slot once a never-joined room is reaped, and reports when that will be', () => {
      const m = make({ maxIdleRoomsPerIp: 1 });
      m.create('testarena', false, {}, 'normal', '1.1.1.1');
      t += 5_000;
      try {
        m.create('testarena', false, {}, 'normal', '1.1.1.1');
        expect.unreachable();
      } catch (err) {
        expect(err).toBeInstanceOf(IdleRoomCapError);
        expect((err as IdleRoomCapError).retryAfterSec).toBe(15);
      }
      t += 15_001;
      expect(() => m.create('testarena', false, {}, 'normal', '1.1.1.1')).not.toThrow(); // create() reaps first
      expect(m.size).toBe(1);
    });

    it('has no cap at 0', () => {
      const m = make({ maxIdleRoomsPerIp: 0 });
      for (let i = 0; i < 5; i++) m.create('testarena', false, {}, 'normal', '1.1.1.1');
      expect(m.size).toBe(5);
    });

    it('reaps a never-joined room after the short grace, but keeps a joined-then-emptied room for the long one', () => {
      const m = make();
      const idle = m.create('testarena', false);
      const used = m.create('testarena', false);
      const { room } = m.get(used.code)!;
      room.removePlayer(room.addPlayer(humanWs(), 'Human', 'T').id);

      t += 20_001;
      m.reap();
      expect(m.get(idle.code)).toBeUndefined();
      expect(m.get(used.code)).toBeDefined();

      t += 40_000;
      m.reap();
      expect(m.get(used.code)).toBeUndefined();
    });

    it('uses the long grace for every room when the short grace is 0', () => {
      const m = make({ emptyRoomGraceMs: 0 });
      const idle = m.create('testarena', false);
      t += 59_000;
      m.reap();
      expect(m.get(idle.code)).toBeDefined();
      t += 2_000;
      m.reap();
      expect(m.get(idle.code)).toBeUndefined();
    });
  });
});
