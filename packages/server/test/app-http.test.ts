import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { startServer } from '../src/app.js';
import { base, clientDist, server, sockets, useServer } from './appHarness.js';

useServer();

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
