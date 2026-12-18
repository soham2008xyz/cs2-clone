import { describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { MAX_PLAYERS_PER_ROOM, PROTOCOL_VERSION, type ServerMsg } from '@cs2d/shared';
import { connect, createRoom, server, useServer } from './appHarness.js';

useServer();

describe('WebSocket', () => {
  it('closes 4004 for an unknown room', async () => {
    const c = connect('ZZZZ');
    expect((await c.closed).code).toBe(4004);
  });

  it('closes 4003 when the room is full', async () => {
    const code = await createRoom();
    const { room } = server.manager.get(code)!;
    for (let i = 0; i < MAX_PLAYERS_PER_ROOM; i++) room.addPlayer(null, `B${i}`);
    const c = connect(code);
    await c.opened;
    c.send({ t: 'join', name: 'late' });
    expect((await c.closed).code).toBe(4003);
  });

  it('closes 4010 for a join with another protocol version and admits nothing (#193)', async () => {
    const code = await createRoom();
    const { room } = server.manager.get(code)!;
    room.addPlayer(null, 'A', 'T');
    room.fillBots(5);
    const before = [...room.players.values()].map((p) => [p.id, p.name, p.team, p.ws === null]);
    const c = connect(code);
    await c.opened;
    c.send({ t: 'join', name: 'Old', pv: PROTOCOL_VERSION + 1 });
    expect((await c.closed).code).toBe(4010);
    expect([...room.players.values()].map((p) => [p.id, p.name, p.team, p.ws === null])).toEqual(before);
    expect(c.msgs).toEqual([]);
  });

  it('admits a join with the current protocol version, or none at all as version 1 (#193)', async () => {
    const code = await createRoom();
    const { room } = server.manager.get(code)!;
    const current = connect(code);
    const legacy = connect(code);
    await Promise.all([current.opened, legacy.opened]);
    current.send({ t: 'join', name: 'New', pv: PROTOCOL_VERSION });
    legacy.send({ t: 'join', name: 'Legacy' });
    await Promise.all([current.next('welcome'), legacy.next('welcome')]);
    expect([...room.players.values()].map((p) => p.name).sort()).toEqual(['Legacy', 'New']);
  });

  it('seats a joining human in place of a bot when bots fill the room (#129)', async () => {
    const code = await createRoom();
    const { room } = server.manager.get(code)!;
    room.addPlayer(null, 'A', 'T');
    room.fillBots(5);
    const c = connect(code);
    await c.opened;
    c.send({ t: 'join', name: 'B' });
    await c.next('welcome');
    expect(room.players.size).toBe(MAX_PLAYERS_PER_ROOM);
    expect([...room.players.values()].some((p) => p.ws !== null && p.name === 'B')).toBe(true);
  });

  it('lets a dropped human back into a full backfill room (#129)', async () => {
    const code = await createRoom({ map: 'testarena', backfillBots: true });
    const { room } = server.manager.get(code)!;
    const first = connect(code);
    await first.opened;
    first.send({ t: 'join', name: 'Ann', team: 'T' });
    await first.next('welcome');
    room.fillBots(5);
    vi.spyOn(room, 'phase', 'get').mockReturnValue('live');
    first.ws.close();
    await first.closed;
    await vi.waitFor(() => expect(room.players.size).toBe(MAX_PLAYERS_PER_ROOM)); // backfill took the slot
    const again = connect(code);
    await again.opened;
    again.send({ t: 'join', name: 'Ann', team: 'T' });
    await again.next('welcome');
    expect(room.players.size).toBe(MAX_PLAYERS_PER_ROOM);
    expect([...room.players.values()].find((p) => p.ws !== null)?.team).toBe('T');
  });

  it('ignores everything but join until the client has joined', async () => {
    const code = await createRoom();
    const c = connect(code);
    await c.opened;
    c.send({ t: 'ping', t0: 1 });
    c.send({ t: 'chat', text: 'hi' });
    c.send({ t: 'join', name: 'Ann' });
    await c.next('welcome');
    expect(c.msgs.some((m) => m.t === 'pong')).toBe(false);
    expect(c.msgs.some((m) => m.t === 'chat')).toBe(false);
  });

  it('handles join, ping, chat, team, buy, input and bots messages', async () => {
    const code = await createRoom();
    const { room } = server.manager.get(code)!;
    const c = connect(code);
    await c.opened;
    c.send({ t: 'join', name: 'Ann', team: 'T' });
    await c.next('welcome');
    expect(room.players.size).toBe(1);
    const id = [...room.players.keys()][0];

    c.send({ t: 'ping', t0: 42 });
    await vi.waitFor(() => expect(c.msgs).toContainEqual({ t: 'pong', t0: 42 }));

    c.send({ t: 'chat', text: 'gl hf' });
    await vi.waitFor(() => expect(c.msgs).toContainEqual(expect.objectContaining({ t: 'chat', from: 'Ann', text: 'gl hf' })));

    c.send({ t: 'team', team: 'CT' });
    await vi.waitFor(() => expect(room.players.get(id)!.team).toBe('CT'));

    const buy = vi.spyOn(room, 'handleBuy');
    c.send({ t: 'buy', item: 'ak47' });
    await vi.waitFor(() => expect(buy).toHaveBeenCalledWith(id, 'ak47'));

    const input = vi.spyOn(room, 'handleInput');
    c.send({ t: 'i', s: 1, b: 0, a: 0 });
    await vi.waitFor(() => expect(input).toHaveBeenCalled());

    c.send({ t: 'bots', perTeam: 2, difficulty: 'bogus' });
    // the wire validator rejects an unknown difficulty, so nothing is added
    c.send({ t: 'bots', perTeam: 2 });
    await vi.waitFor(() => expect(room.players.size).toBe(4)); // 2 per side, Ann counts toward CT
  });

  it('adds bots only while the room is still waiting', async () => {
    const code = await createRoom();
    const { room } = server.manager.get(code)!;
    const c = connect(code);
    await c.opened;
    c.send({ t: 'join', name: 'Ann' });
    await c.next('welcome');
    const fill = vi.spyOn(room, 'fillBots');
    vi.spyOn(room, 'phase', 'get').mockReturnValue('live');
    c.send({ t: 'bots', perTeam: 3 });
    c.send({ t: 'ping', t0: 1 });
    await vi.waitFor(() => expect(c.msgs.some((m) => m.t === 'pong')).toBe(true)); // the bots message was processed before this
    expect(fill).not.toHaveBeenCalled();
  });

  it('clamps the requested bots per team to 1..5', async () => {
    const code = await createRoom();
    const { room } = server.manager.get(code)!;
    const c = connect(code);
    await c.opened;
    c.send({ t: 'join', name: 'Ann' });
    await c.next('welcome');
    const fill = vi.spyOn(room, 'fillBots').mockImplementation(() => {});
    c.send({ t: 'bots', perTeam: 99 });
    c.send({ t: 'bots', perTeam: 0 });
    c.send({ t: 'bots' });
    await vi.waitFor(() => expect(fill).toHaveBeenCalledTimes(3));
    expect(fill.mock.calls.map((a) => a[0])).toEqual([5, 1, 5]);
  });

  it('drops malformed frames without closing the socket', async () => {
    const code = await createRoom();
    const c = connect(code);
    await c.opened;
    c.send('not json');
    c.send({ t: 'nope' });
    c.send({ t: 'join', name: 'Ann' });
    await c.next('welcome');
    expect(c.ws.readyState).toBe(WebSocket.OPEN);
  });

  it('closes 1008 when a client floods past its rate limit', async () => {
    const code = await createRoom();
    const c = connect(code);
    await c.opened;
    c.send({ t: 'join', name: 'Ann' });
    await c.next('welcome');
    for (let i = 0; i < 2000 && c.ws.readyState === WebSocket.OPEN; i++) c.send({ t: 'ping', t0: i });
    expect((await c.closed).code).toBe(1008);
  });

  it('keeps serving when a message handler throws', async () => {
    const code = await createRoom();
    const { room } = server.manager.get(code)!;
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const c = connect(code);
    await c.opened;
    c.send({ t: 'join', name: 'Ann' });
    await c.next('welcome');
    vi.spyOn(room, 'handleBuy').mockImplementation(() => {
      throw new Error('boom');
    });
    c.send({ t: 'buy', item: 'ak47' });
    c.send({ t: 'ping', t0: 7 });
    await vi.waitFor(() => expect(c.msgs).toContainEqual({ t: 'pong', t0: 7 }));
    expect(err).toHaveBeenCalled();
  });

  it('terminates a socket that errors (e.g. oversized payload) instead of crashing', async () => {
    const code = await createRoom();
    const c = connect(code);
    await c.opened;
    c.send({ t: 'join', name: 'Ann' });
    await c.next('welcome');
    c.send({ t: 'chat', text: 'x'.repeat(20 * 1024) });
    await c.closed;
    expect(console.warn).toHaveBeenCalled();
  });

  it('holds a dropped slot mid-match, then backfills a bot when the grace window runs out', async () => {
    const code = await createRoom({ map: 'testarena', backfillBots: true });
    const { room } = server.manager.get(code)!;
    const c = connect(code);
    await c.opened;
    c.send({ t: 'join', name: 'Ann', team: 'T' });
    await c.next('welcome');
    vi.spyOn(room, 'phase', 'get').mockReturnValue('live');
    c.ws.close();
    await c.closed;
    await vi.waitFor(() => expect([...room.players.values()].some((p) => p.disconnectedAtTick !== undefined)).toBe(true));
    expect([...room.players.values()].some((p) => p.name.startsWith('Bot_'))).toBe(false); // slot held, no bot yet
    // CS2D_FAST grace is 1 s
    await vi.waitFor(() => expect([...room.players.values()].filter((p) => p.ws === null && p.name.startsWith('Bot_'))).toHaveLength(1), {
      timeout: 4000,
    });
    expect([...room.players.values()].some((p) => p.name === 'Ann')).toBe(false);
  });

  it('a join with the welcome resume token reclaims the slot after a drop', async () => {
    const code = await createRoom();
    const { room } = server.manager.get(code)!;
    const a = connect(code);
    const b = connect(code);
    await Promise.all([a.opened, b.opened]);
    a.send({ t: 'join', name: 'Ann', team: 'T' });
    b.send({ t: 'join', name: 'Bob', team: 'CT' });
    await Promise.all([a.next('welcome'), b.next('welcome')]);
    const welcome = a.msgs.find((m) => m.t === 'welcome') as Extract<ServerMsg, { t: 'welcome' }>;
    expect(typeof welcome.rt).toBe('string');
    await vi.waitFor(() => expect(room.phase).not.toBe('waiting'));
    room.players.get(welcome.id)!.money = 3456;
    a.ws.close();
    await a.closed;
    await vi.waitFor(() => expect(room.players.get(welcome.id)?.disconnectedAtTick).toBeDefined());

    const again = connect(code);
    await again.opened;
    again.send({ t: 'join', name: 'Ann', rt: welcome.rt });
    await again.next('welcome');
    const back = again.msgs.find((m) => m.t === 'welcome') as Extract<ServerMsg, { t: 'welcome' }>;
    expect(back.id).toBe(welcome.id);
    const p = room.players.get(welcome.id)!;
    expect(p.team).toBe('T');
    expect(p.money).toBe(3456);
    expect(room.phase).not.toBe('waiting');
  });

  it('does not backfill when the room is still waiting', async () => {
    const code = await createRoom({ map: 'testarena', backfillBots: true });
    const { room } = server.manager.get(code)!;
    const c = connect(code);
    await c.opened;
    c.send({ t: 'join', name: 'Ann' });
    await c.next('welcome');
    c.ws.close();
    await c.closed;
    await vi.waitFor(() => expect(room.players.size).toBe(0));
  });
});
