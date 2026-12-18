import { describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import type { ServerMsg } from '@cs2d/shared';
import { startServer } from '../src/app.js';
import { clientDist, server, sockets, useServer } from './appHarness.js';

useServer();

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
