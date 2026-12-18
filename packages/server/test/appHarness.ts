// Shared setup for the app-*.test.ts files: a real server on a free port per test.
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, vi } from 'vitest';
import { WebSocket } from 'ws';
import type { ServerMsg } from '@cs2d/shared';
import { startServer, type ServerHandle } from '../src/app.js';

/** The server under test; the hooks below fill it in with a fresh server per test. */
export const server = {} as ServerHandle;
/** The built-client folder the server serves; emptied and made again for each test. */
export const clientDist = mkdtempSync(join(tmpdir(), 'cs2d-dist-'));
export const sockets: WebSocket[] = [];

/** Starts a server before each test and tears it down (and every socket) after. */
export function useServer(): void {
  beforeEach(async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    mkdirSync(clientDist, { recursive: true });
    Object.assign(server, await startServer({ port: 0, env: { CS2D_FAST: '1' }, clientDist }));
  });

  afterEach(async () => {
    for (const s of sockets) s.terminate();
    sockets.length = 0;
    await server.close();
    rmSync(clientDist, { recursive: true, force: true });
    vi.restoreAllMocks();
  });
}

export const base = () => `http://127.0.0.1:${server.port}`;

const DEFAULT_ROOM = { map: 'testarena' };

export async function createRoom(body: unknown = DEFAULT_ROOM): Promise<string> {
  const res = await fetch(`${base()}/rooms`, { method: 'POST', body: JSON.stringify(body) });
  return ((await res.json()) as { code: string }).code;
}

/** A client that records every JSON message and the close event. */
export function connect(code: string) {
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}/?room=${code}`);
  sockets.push(ws);
  const msgs: ServerMsg[] = [];
  const closed = new Promise<{ code: number; reason: string }>((resolve) => ws.on('close', (c, r) => resolve({ code: c, reason: r.toString() })));
  ws.on('message', (d) => msgs.push(JSON.parse((d as Buffer).toString()) as ServerMsg));
  const opened = new Promise<void>((resolve) => ws.on('open', () => resolve()));
  const send = (m: unknown) => ws.send(typeof m === 'string' ? m : JSON.stringify(m));
  const next = (t: ServerMsg['t']) => vi.waitFor(() => expect(msgs.some((m) => m.t === t)).toBe(true));
  return { ws, msgs, closed, opened, send, next };
}
