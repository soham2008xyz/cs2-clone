import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import type { ServerMsg } from '@cs2d/shared';
import { startServer, type ServerHandle } from '../src/app.js';
import { EventEmitter } from 'node:events';
import { SHUTDOWN_CHAT, SHUTDOWN_CLOSE_CODE, SHUTDOWN_REASON, handleShutdownSignals, shutdown } from '../src/shutdown.js';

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

/** A stand-in for `process`: emits signals and records exit codes. */
function fakeProcess() {
  const emitter = new EventEmitter();
  const exits: number[] = [];
  const proc = { on: emitter.on.bind(emitter), exit: (code: number) => void exits.push(code) } as unknown as NodeJS.Process;
  return { emitter, exits, proc };
}

const fakeHandle = (close: () => Promise<void>) =>
  ({ manager: { codes: () => [] }, wss: { clients: new Set() }, close }) as unknown as ServerHandle;

describe('handleShutdownSignals()', () => {
  it.each(['SIGTERM', 'SIGINT'] as const)('exits 0 after a clean shutdown on %s', async (signal) => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const { emitter, exits, proc } = fakeProcess();
    handleShutdownSignals(fakeHandle(() => Promise.resolve()), proc, { drainMs: 0 });
    emitter.emit(signal, signal);
    await vi.waitFor(() => expect(exits).toEqual([0]));
    vi.restoreAllMocks();
  });

  it('exits 0 when the shutdown times out', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { emitter, exits, proc } = fakeProcess();
    handleShutdownSignals(fakeHandle(() => new Promise<void>(() => {})), proc, { drainMs: 0, timeoutMs: 10 });
    emitter.emit('SIGTERM', 'SIGTERM');
    await vi.waitFor(() => expect(exits).toEqual([0]));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('timed out'));
    vi.restoreAllMocks();
  });

  it('exits 1 at once on a second signal, and 1 when close() throws', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { emitter, exits, proc } = fakeProcess();
    handleShutdownSignals(fakeHandle(() => Promise.reject(new Error('boom'))), proc, { drainMs: 0 });
    emitter.emit('SIGTERM', 'SIGTERM');
    emitter.emit('SIGINT', 'SIGINT');
    expect(exits).toEqual([1]); // second signal: immediate
    await vi.waitFor(() => expect(exits).toEqual([1, 1]));
    expect(error).toHaveBeenCalled();
    vi.restoreAllMocks();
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
