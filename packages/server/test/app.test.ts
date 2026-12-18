import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { MAX_PLAYERS_PER_ROOM, PROTOCOL_VERSION, type ServerMsg } from '@cs2d/shared';
import { startServer, type ServerHandle } from '../src/app.js';

let server: ServerHandle;
let clientDist: string;
const sockets: WebSocket[] = [];

beforeEach(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  clientDist = mkdtempSync(join(tmpdir(), 'cs2d-dist-'));
  server = await startServer({ port: 0, env: { CS2D_FAST: '1' }, clientDist });
});

afterEach(async () => {
  for (const s of sockets) s.terminate();
  sockets.length = 0;
  await server.close();
  rmSync(clientDist, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const base = () => `http://127.0.0.1:${server.port}`;

async function createRoom(body: unknown = { map: 'testarena' }): Promise<string> {
  const res = await fetch(`${base()}/rooms`, { method: 'POST', body: JSON.stringify(body) });
  return ((await res.json()) as { code: string }).code;
}

/** A client that records every JSON message and the close event. */
function connect(code: string) {
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}/?room=${code}`);
  sockets.push(ws);
  const msgs: ServerMsg[] = [];
  const closed = new Promise<{ code: number; reason: string }>((resolve) => ws.on('close', (c, r) => resolve({ code: c, reason: r.toString() })));
  ws.on('message', (d) => msgs.push(JSON.parse(d.toString()) as ServerMsg));
  const opened = new Promise<void>((resolve) => ws.on('open', () => resolve()));
  const send = (m: unknown) => ws.send(typeof m === 'string' ? m : JSON.stringify(m));
  const next = (t: ServerMsg['t']) => vi.waitFor(() => expect(msgs.some((m) => m.t === t)).toBe(true));
  return { ws, msgs, closed, opened, send, next };
}

describe('HTTP', () => {
  it('answers CORS preflight with 204', async () => {
    const res = await fetch(`${base()}/rooms`, { method: 'OPTIONS' });
    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
  });

  it('lists maps and joinable rooms on GET /rooms', async () => {
    const res = await fetch(`${base()}/rooms`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { maps: unknown[]; rooms: unknown[] };
    expect(body.maps.length).toBeGreaterThan(0);
    expect(body.rooms).toEqual([]);
  });

  it('creates a room on POST /rooms, using short timings under CS2D_FAST', async () => {
    const res = await fetch(`${base()}/rooms`, { method: 'POST', body: JSON.stringify({ map: 'testarena' }) });
    expect(res.status).toBe(200);
    const { code, map } = (await res.json()) as { code: string; map: string };
    expect(map).toBe('testarena');
    expect(server.manager.get(code)).toBeDefined();
  });

  it('accepts an empty POST body (defaults apply)', async () => {
    const res = await fetch(`${base()}/rooms`, { method: 'POST' });
    expect(res.status).toBe(200);
  });

  it('rejects malformed JSON and oversized bodies with 400', async () => {
    const bad = await fetch(`${base()}/rooms`, { method: 'POST', body: '{nope' });
    expect(bad.status).toBe(400);
    const big = await fetch(`${base()}/rooms`, { method: 'POST', body: JSON.stringify({ pad: 'x'.repeat(20 * 1024) }) }).catch(() => null);
    // the server destroys the request once it exceeds the cap, so the client may see a reset instead of a response
    if (big) expect(big.status).toBe(400);
  });

  it('answers 500 when a request handler throws, logs it, and keeps serving', async () => {
    const warn = vi.mocked(console.warn);
    vi.spyOn(server.manager, 'list').mockImplementationOnce(() => {
      throw new Error('boom');
    });
    const failed = await fetch(`${base()}/rooms`);
    expect(failed.status).toBe(500);
    expect(failed.headers.get('access-control-allow-origin')).toBe('*');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('[http] request failed: boom'));
    const next = await fetch(`${base()}/rooms`);
    expect(next.status).toBe(200);
  });

  it('cuts the connection when a handler throws after writing its headers, and keeps serving', async () => {
    const warn = vi.mocked(console.warn);
    // a BigInt code makes JSON.stringify throw after POST /rooms has written its 200 headers
    vi.spyOn(server.manager, 'create').mockReturnValueOnce({ code: 1n, map: 'testarena' } as unknown as ReturnType<typeof server.manager.create>);
    await expect(fetch(`${base()}/rooms`, { method: 'POST', body: JSON.stringify({ map: 'testarena' }) })).rejects.toThrow();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('[http] request failed:'));
    const next = await fetch(`${base()}/rooms`);
    expect(next.status).toBe(200);
  });

  it('rate-limits room creation per IP', async () => {
    const limited = await startServer({ port: 0, env: { CS2D_CREATE_BURST: '1', CS2D_CREATE_PER_MIN: '1' }, clientDist });
    try {
      const url = `http://127.0.0.1:${limited.port}/rooms`;
      expect((await fetch(url, { method: 'POST' })).status).toBe(200);
      expect((await fetch(url, { method: 'POST' })).status).toBe(429);
    } finally {
      await limited.close();
    }
  });

  it('answers 503 once the room cap is reached', async () => {
    const capped = await startServer({ port: 0, env: { CS2D_MAX_ROOMS: '1' }, clientDist });
    try {
      const url = `http://127.0.0.1:${capped.port}/rooms`;
      expect((await fetch(url, { method: 'POST' })).status).toBe(200);
      expect((await fetch(url, { method: 'POST' })).status).toBe(503);
    } finally {
      await capped.close();
    }
  });

  it('answers 429 once one address holds its cap of never-joined rooms, and stops counting a room once a human joins', async () => {
    const capped = await startServer({ port: 0, env: { CS2D_MAX_IDLE_ROOMS_PER_IP: '1' }, clientDist });
    try {
      const url = `http://127.0.0.1:${capped.port}/rooms`;
      const first = await fetch(url, { method: 'POST', body: '{"map":"testarena"}' });
      const { code } = (await first.json()) as { code: string };
      const refused = await fetch(url, { method: 'POST' });
      expect(refused.status).toBe(429);
      expect(((await refused.json()) as { error: string }).error).toMatch(/empty rooms/);

      const ws = new WebSocket(`ws://127.0.0.1:${capped.port}/?room=${code}`);
      sockets.push(ws);
      await new Promise<void>((resolve) => ws.on('open', () => resolve()));
      ws.send(JSON.stringify({ t: 'join', name: 'A' }));
      await vi.waitFor(() => expect(capped.manager.get(code)!.room.players.size).toBe(1));
      expect((await fetch(url, { method: 'POST' })).status).toBe(200);
    } finally {
      await capped.close();
    }
  });
});

describe('static client', () => {
  it('reports "client not built" when the dist directory is missing', async () => {
    const missing = await startServer({ port: 0, env: {}, clientDist: join(clientDist, 'nope') });
    try {
      const res = await fetch(`http://127.0.0.1:${missing.port}/`);
      expect(((await res.json()) as { note: string }).note).toMatch(/client not built/);
    } finally {
      await missing.close();
    }
  });

  it('serves files with their MIME type and falls back to index.html for extensionless paths', async () => {
    writeFileSync(join(clientDist, 'index.html'), '<h1>home</h1>');
    mkdirSync(join(clientDist, 'assets'));
    writeFileSync(join(clientDist, 'assets', 'app.js'), 'console.log(1)');
    writeFileSync(join(clientDist, 'blob.xyz'), 'data');
    writeFileSync(join(clientDist, 'font.woff2'), 'f');

    const js = await fetch(`${base()}/assets/app.js`);
    expect(js.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
    expect(await js.text()).toBe('console.log(1)');

    expect((await fetch(`${base()}/blob.xyz`)).headers.get('content-type')).toBe('application/octet-stream');
    expect((await fetch(`${base()}/font.woff2`)).headers.get('content-type')).toBe('font/woff2');
    const home = await fetch(`${base()}/`);
    expect(home.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(await home.text()).toBe('<h1>home</h1>');
    expect(await (await fetch(`${base()}/some/spa/route`)).text()).toBe('<h1>home</h1>');
    expect(await (await fetch(`${base()}/assets`)).text()).toBe('<h1>home</h1>'); // a directory is not a file
  });

  it('answers 404, not the SPA shell, for a missing path with a file extension', async () => {
    writeFileSync(join(clientDist, 'index.html'), '<h1>home</h1>');
    const res = await fetch(`${base()}/assets/missing.js`);
    expect(res.status).toBe(404);
    expect(res.headers.get('content-type')).not.toMatch(/html/);
    expect((await fetch(`${base()}/assets/nope.png`)).status).toBe(404);
  });

  it('answers 405 with Allow for methods other than GET and HEAD', async () => {
    writeFileSync(join(clientDist, 'index.html'), '<h1>home</h1>');
    for (const method of ['DELETE', 'POST', 'PUT']) {
      const res = await fetch(`${base()}/x`, { method });
      expect(res.status).toBe(405);
      expect(res.headers.get('allow')).toBe('GET, HEAD');
    }
  });

  it('answers HEAD with headers and no body', async () => {
    writeFileSync(join(clientDist, 'index.html'), '<h1>home</h1>');
    const res = await fetch(`${base()}/`, { method: 'HEAD' });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-length')).toBe('13');
    expect(await res.text()).toBe('');
  });

  it('does not crash when index.html is missing, and still serves later requests', async () => {
    const shell = await fetch(`${base()}/`);
    expect(shell.status).toBe(503);
    expect((await fetch(`${base()}/some/route`)).status).toBe(503);
    expect((await fetch(`${base()}/rooms`)).status).toBe(200); // the process is still up
  });

  it('caches hashed assets for a year and makes the shell revalidate', async () => {
    writeFileSync(join(clientDist, 'index.html'), '<h1>home</h1>');
    mkdirSync(join(clientDist, 'assets'));
    writeFileSync(join(clientDist, 'assets', 'index-AbC12_-9.js'), 'x');
    writeFileSync(join(clientDist, 'assets', 'smoke.png'), 'p');

    const hashed = await fetch(`${base()}/assets/index-AbC12_-9.js`);
    expect(hashed.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(hashed.headers.get('etag')).toBeTruthy();
    expect(hashed.headers.get('last-modified')).toBeTruthy();
    // unhashed public/ sprites can change between deploys under the same name
    expect((await fetch(`${base()}/assets/smoke.png`)).headers.get('cache-control')).toBe('no-cache');

    const home = await fetch(`${base()}/`);
    expect(home.headers.get('cache-control')).toBe('no-cache');
    const etag = home.headers.get('etag')!;
    const again = await fetch(`${base()}/`, { headers: { 'if-none-match': etag } });
    expect(again.status).toBe(304);
    expect(await again.text()).toBe('');
  });

  it('sends security headers with a CSP that allows the game, its websocket and Google Analytics', async () => {
    writeFileSync(join(clientDist, 'index.html'), '<h1>home</h1>');
    const res = await fetch(`${base()}/`);
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    expect(res.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin');
    expect(res.headers.get('strict-transport-security')).toMatch(/max-age=\d+/);
    const csp = res.headers.get('content-security-policy') ?? '';
    expect(csp).toMatch(/default-src 'self'/);
    expect(csp).toMatch(/frame-ancestors 'none'/);
    expect(csp).toMatch(/script-src 'self' https:\/\/www\.googletagmanager\.com/);
    expect(csp).toMatch(/connect-src 'self' ws: wss: [^;]*https:\/\/\*\.google-analytics\.com/);
  });

  it('answers a ../ request line with 404 rather than a file outside dist', async () => {
    writeFileSync(join(clientDist, 'index.html'), '<h1>home</h1>');
    writeFileSync(join(clientDist, '..', 'cs2d-secret.txt'), 'secret');
    try {
      // fetch normalises ../, so send the traversal as a raw request line
      const net = await import('node:net');
      const body = await new Promise<string>((resolve) => {
        const sock = net.connect(server.port, '127.0.0.1', () => sock.write('GET /../cs2d-secret.txt HTTP/1.0\r\n\r\n'));
        let data = '';
        sock.on('data', (d) => (data += d.toString()));
        sock.on('close', () => resolve(data));
      });
      expect(body).not.toContain('secret');
      expect(body).toMatch(/^HTTP\/1\.\d 404/);
    } finally {
      rmSync(join(clientDist, '..', 'cs2d-secret.txt'), { force: true });
    }
  });
});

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

describe('connection guards', () => {
  /** A second server with its own env, closed after the test. */
  async function guarded(env: Record<string, string>) {
    const s = await startServer({ port: 0, env: { CS2D_FAST: '1', ...env }, clientDist });
    const code = ((await (await fetch(`http://127.0.0.1:${s.port}/rooms`, { method: 'POST', body: '{"map":"testarena"}' })).json()) as { code: string }).code;
    const open = (opts: { autoPong?: boolean } = {}) => {
      const ws = new WebSocket(`ws://127.0.0.1:${s.port}/?room=${code}`, opts);
      sockets.push(ws);
      const msgs: ServerMsg[] = [];
      ws.on('message', (d) => msgs.push(JSON.parse(d.toString()) as ServerMsg));
      const closed = new Promise<number>((resolve) => ws.on('close', (c) => resolve(c)));
      const opened = new Promise<void>((resolve, reject) => {
        ws.on('open', () => resolve());
        ws.on('unexpected-response', (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
        ws.on('error', reject);
      });
      return { ws, msgs, closed, opened };
    };
    return { s, room: s.manager.get(code)!.room, open };
  }

  it('terminates a socket that never answers pings and removes its player', async () => {
    const { s, room, open } = await guarded({ CS2D_HEARTBEAT_MS: '50' });
    try {
      const c = open({ autoPong: false });
      await c.opened;
      c.ws.send(JSON.stringify({ t: 'join', name: 'Ghost' }));
      await vi.waitFor(() => expect(room.players.size).toBe(1));
      expect(await c.closed).toBe(1006); // terminate(), not a close handshake
      await vi.waitFor(() => expect(room.players.size).toBe(0));
    } finally {
      await s.close();
    }
  });

  it('keeps a socket that answers pings', async () => {
    const { s, room, open } = await guarded({ CS2D_HEARTBEAT_MS: '30' });
    try {
      const c = open();
      await c.opened;
      c.ws.send(JSON.stringify({ t: 'join', name: 'Ann' }));
      await vi.waitFor(() => expect(room.players.size).toBe(1));
      await new Promise((r) => setTimeout(r, 200));
      expect(c.ws.readyState).toBe(WebSocket.OPEN);
      expect(room.players.size).toBe(1);
    } finally {
      await s.close();
    }
  });

  it('closes a socket that has not joined by the deadline', async () => {
    const { s, open } = await guarded({ CS2D_JOIN_TIMEOUT_MS: '50' });
    try {
      const c = open();
      await c.opened;
      expect(await c.closed).toBe(4008);
    } finally {
      await s.close();
    }
  });

  it('does not close a socket that joined before the deadline', async () => {
    const { s, room, open } = await guarded({ CS2D_JOIN_TIMEOUT_MS: '80' });
    try {
      const c = open();
      await c.opened;
      c.ws.send(JSON.stringify({ t: 'join', name: 'Ann' }));
      await vi.waitFor(() => expect(room.players.size).toBe(1));
      await new Promise((r) => setTimeout(r, 200));
      expect(c.ws.readyState).toBe(WebSocket.OPEN);
    } finally {
      await s.close();
    }
  });

  it('refuses connection N+1 from one address with 429, and frees the slot on close', async () => {
    const { s, open } = await guarded({ CS2D_MAX_CONNS_PER_IP: '2' });
    try {
      const a = open();
      const b = open();
      await Promise.all([a.opened, b.opened]);
      await expect(open().opened).rejects.toThrow('HTTP 429');
      a.ws.close();
      await a.closed;
      await vi.waitFor(() => open().opened, { timeout: 2000 });
    } finally {
      await s.close();
    }
  });

  it('destroys a refused upgrade socket even if the client keeps its side open', async () => {
    const { s, open } = await guarded({ CS2D_MAX_CONNS_PER_IP: '1' });
    try {
      const a = open();
      await a.opened;
      const net = await import('node:net');
      const conns = () => new Promise<number>((resolve, reject) => s.http.getConnections((err, n) => (err ? reject(err) : resolve(n))));
      const baseline = await conns(); // the open websocket, plus fetch's keep-alive from creating the room
      // allowHalfOpen: the client never sends its own FIN, so only the server can free the socket
      const sock = net.connect({ port: s.port, host: '127.0.0.1', allowHalfOpen: true }, () => {
        sock.write('GET /?room=X HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n');
      });
      let reply = '';
      sock.on('data', (d) => (reply += d.toString()));
      sock.on('end', () => {}); // keep our side open
      try {
        await vi.waitFor(() => expect(reply).toContain('429'));
        await vi.waitFor(async () => expect(await conns()).toBe(baseline)); // the refused socket is gone server-side
      } finally {
        sock.destroy();
      }
    } finally {
      await s.close();
    }
  });

  it('stops sending snapshots to a client whose send buffer is over the limit, then drops it', async () => {
    const { s, room, open } = await guarded({ CS2D_SEND_BUFFER_BYTES: '1000', CS2D_SEND_BUFFER_KICK_MS: '300' });
    try {
      const c = open();
      await c.opened;
      c.ws.send(JSON.stringify({ t: 'join', name: 'Slow' }));
      await vi.waitFor(() => expect(c.msgs.some((m) => m.t === 's')).toBe(true));
      const serverWs = [...room.players.values()][0].ws!;
      Object.defineProperty(serverWs, 'bufferedAmount', { get: () => 1_000_000 });
      await new Promise((r) => setTimeout(r, 50)); // let any snapshot already in flight land
      const before = c.msgs.filter((m) => m.t === 's').length;
      await new Promise((r) => setTimeout(r, 150)); // ~4 snapshot intervals
      expect(c.msgs.filter((m) => m.t === 's')).toHaveLength(before);
      expect(await c.closed).toBe(1006);
      await vi.waitFor(() => expect(room.players.size).toBe(0));
    } finally {
      await s.close();
    }
  });
});

describe('startServer', () => {
  it('rejects when the port is already taken, leaving no timers behind', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      await expect(startServer({ port: server.port, env: { CS2D_HEARTBEAT_MS: '1000' }, clientDist })).rejects.toThrow(/EADDRINUSE/);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reads the port from env when none is passed', async () => {
    const s = await startServer({ env: { PORT: '0' }, clientDist });
    try {
      expect(s.port).toBeGreaterThan(0);
    } finally {
      await s.close();
    }
  });
});
