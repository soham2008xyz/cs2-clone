import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const pipelineMock = vi.hoisted(() => vi.fn());
vi.mock('node:stream/promises', async (orig) => {
  const real = await orig<typeof import('node:stream/promises')>();
  pipelineMock.mockImplementation(real.pipeline);
  return { ...real, pipeline: pipelineMock };
});

const { serveClient } = await import('../src/staticFiles.js');

let dist: string;
let http: Server;
let base: string;

beforeEach(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  dist = mkdtempSync(join(tmpdir(), 'cs2d-static-'));
  writeFileSync(join(dist, 'index.html'), '<h1>home</h1>');
  http = createServer((req, res) => void serveClient(dist, req, res, new URL(req.url ?? '/', 'http://x').pathname));
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
});

afterEach(async () => {
  http.closeAllConnections();
  await new Promise<void>((r) => http.close(() => r()));
  rmSync(dist, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('serveClient', () => {
  it('answers 404 for a directory whose name has an extension', async () => {
    mkdirSync(join(dist, 'dir.d'));
    expect((await fetch(`${base}/dir.d`)).status).toBe(404);
  });

  it('destroys the response when the stream fails after headers are sent', async () => {
    pipelineMock.mockRejectedValueOnce(new Error('EIO'));
    await expect(fetch(`${base}/`).then((r) => r.text())).rejects.toThrow();
    expect(console.warn).toHaveBeenCalled();
    expect((await fetch(`${base}/`)).status).toBe(200); // still serving
  });
});
