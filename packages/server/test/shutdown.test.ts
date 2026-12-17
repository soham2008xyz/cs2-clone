import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import type { ServerMsg } from '@cs2d/shared';
import { startServer, type ServerHandle } from '../src/app.js';
import { SHUTDOWN_CHAT, SHUTDOWN_CLOSE_CODE, SHUTDOWN_REASON, shutdown } from '../src/shutdown.js';

const INDEX = fileURLToPath(new URL('../src/index.ts', import.meta.url));
const TSX = fileURLToPath(new URL('../../../node_modules/tsx/dist/loader.mjs', import.meta.url));

async function createRoom(port: number): Promise<string> {
  const res = await fetch(`http://127.0.0.1:${port}/rooms`, { method: 'POST', body: JSON.stringify({ map: 'testarena' }) });
  return ((await res.json()) as { code: string }).code;
}

/** Joins a room and records messages and the close event. */
async function join(port: number, code: string) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/?room=${code}`);
  const msgs: ServerMsg[] = [];
  ws.on('message', (d) => msgs.push(JSON.parse(d.toString()) as ServerMsg));
  const closed = new Promise<{ code: number; reason: string }>((resolve) => ws.on('close', (c, r) => resolve({ code: c, reason: r.toString() })));
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  ws.send(JSON.stringify({ t: 'join', name: 'p1' }));
  await vi.waitFor(() => expect(msgs.some((m) => m.t === 'welcome')).toBe(true));
  return { ws, msgs, closed };
}

describe('shutdown()', () => {
  let server: ServerHandle | null = null;
  afterEach(async () => {
    await server?.close();
    server = null;
    vi.restoreAllMocks();
  });

  it('sends a restart chat line, closes sockets with 1001 and closes the server', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    server = await startServer({ port: 0, env: { CS2D_FAST: '1' } });
    const client = await join(server.port, await createRoom(server.port));

    const clean = await shutdown(server);

    expect(clean).toBe(true);
    expect(await client.closed).toEqual({ code: SHUTDOWN_CLOSE_CODE, reason: SHUTDOWN_REASON });
    expect(client.msgs).toContainEqual({ t: 'chat', from: 'Server', team: null, text: SHUTDOWN_CHAT });
    expect(server.http.listening).toBe(false);
    server = null;
  });

  it('gives up after the timeout when close() hangs', async () => {
    const handle = {
      manager: { codes: () => [] },
      wss: { clients: new Set() },
      close: () => new Promise<void>(() => {}),
    } as unknown as ServerHandle;
    expect(await shutdown(handle, { timeoutMs: 20, drainMs: 0 })).toBe(false);
  });
});

describe('server process', () => {
  it('on SIGTERM closes clients with 1001 and exits 0', async () => {
    const proc = spawn(process.execPath, ['--import', TSX, INDEX], {
      env: { ...process.env, PORT: '0', CS2D_FAST: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      const exited = new Promise<number | null>((resolve) => proc.on('exit', (code) => resolve(code)));
      const port = await new Promise<number>((resolve, reject) => {
        let out = '';
        proc.stdout.on('data', (d: Buffer) => {
          out += d.toString();
          const m = /listening on :(\d+)/.exec(out);
          if (m) resolve(Number(m[1]));
        });
        proc.once('exit', (code) => reject(new Error(`server exited early (${code})`)));
      });
      const client = await join(port, await createRoom(port));

      proc.kill('SIGTERM');

      expect(await client.closed).toEqual({ code: SHUTDOWN_CLOSE_CODE, reason: SHUTDOWN_REASON });
      expect(await exited).toBe(0);
    } finally {
      proc.kill('SIGKILL');
    }
  }, 20000);
});
