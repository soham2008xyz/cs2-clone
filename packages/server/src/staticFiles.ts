import { open, type FileHandle } from 'node:fs/promises';
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http';
import { basename, extname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { resolveStaticFile } from './serverUtils.js';

const TEXT = '; charset=utf-8';

export const MIME: Record<string, string> = {
  '.html': `text/html${TEXT}`,
  '.js': `text/javascript${TEXT}`,
  '.mjs': `text/javascript${TEXT}`,
  '.css': `text/css${TEXT}`,
  '.json': `application/json${TEXT}`,
  '.map': `application/json${TEXT}`,
  '.txt': `text/plain${TEXT}`,
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
  '.wasm': 'application/wasm',
};

// The built page has no inline scripts; index.html carries a <style> block and style="" attributes, so styles need
// 'unsafe-inline'. Phaser builds textures from data:/blob: URLs. GA hosts follow Google's gtag.js CSP guide.
const GA_SCRIPT = 'https://www.googletagmanager.com';
const GA_BEACONS = 'https://*.google-analytics.com https://*.analytics.google.com https://*.googletagmanager.com';
export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  `script-src 'self' ${GA_SCRIPT}`,
  "style-src 'self' 'unsafe-inline'",
  `img-src 'self' data: blob: ${GA_BEACONS}`,
  "media-src 'self' data: blob:",
  "font-src 'self' data:",
  `connect-src 'self' ws: wss: ${GA_BEACONS}`,
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

export const SECURITY_HEADERS: OutgoingHttpHeaders = {
  'content-security-policy': CONTENT_SECURITY_POLICY,
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'strict-transport-security': 'max-age=31536000; includeSubDomains', // browsers ignore it over plain http
};

const IMMUTABLE = 'public, max-age=31536000, immutable';
// Vite names bundle output `name-<8 char hash>.ext` under /assets; public/ files keep their names and may change.
const HASH_SUFFIX = /-[\w-]{8}\.[a-z0-9]+$/i;
const isHashedAsset = (pathname: string): boolean => pathname.startsWith('/assets/') && HASH_SUFFIX.test(basename(pathname));

function sendText(res: ServerResponse, status: number, body: string, headers: OutgoingHttpHeaders = {}): void {
  res.writeHead(status, { ...SECURITY_HEADERS, 'content-type': `text/plain${TEXT}`, 'cache-control': 'no-store', ...headers });
  res.end(body);
}

/** Opens `file` only if it is a regular file; null otherwise (missing, a directory, unreadable). */
async function openFile(file: string): Promise<{ handle: FileHandle; size: number; mtime: Date } | null> {
  let handle: FileHandle;
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- callers pass resolveStaticFile output, confined to clientDist
    handle = await open(file, 'r'); // NOSONAR - path confined to clientDist by resolveStaticFile
  } catch {
    return null;
  }
  try {
    const st = await handle.stat();
    if (st.isFile()) return { handle, size: st.size, mtime: st.mtime };
  } catch {
    // fall through to close
  }
  await handle.close().catch(() => undefined);
  return null;
}

type Opened = NonNullable<Awaited<ReturnType<typeof openFile>>>;

/** The file to send for `pathname`, or the error status to answer with. */
async function resolveTarget(clientDist: string, pathname: string): Promise<{ file: string; opened: Opened; hashed: boolean } | 404 | 503> {
  const candidate = resolveStaticFile(clientDist, pathname); // null if it escapes clientDist
  const direct = candidate === null ? null : await openFile(candidate);
  if (candidate !== null && direct) return { file: candidate, opened: direct, hashed: isHashedAsset(pathname) };
  if (extname(pathname) !== '') return 404;
  const shell = join(clientDist, 'index.html'); // SPA fallback
  const opened = await openFile(shell);
  return opened ? { file: shell, opened, hashed: false } : 503;
}

/** Sends an opened file: 304 on a matching ETag, headers only for HEAD, else the body. */
async function sendFile(req: IncomingMessage, res: ServerResponse, file: string, { handle, size, mtime }: Opened, hashed: boolean): Promise<void> {
  const etag = `W/"${size.toString(16)}-${mtime.getTime().toString(16)}"`;
  const headers: OutgoingHttpHeaders = {
    ...SECURITY_HEADERS,
    'content-type': MIME[extname(file).toLowerCase()] ?? 'application/octet-stream',
    'cache-control': hashed ? IMMUTABLE : 'no-cache',
    etag,
    'last-modified': mtime.toUTCString(),
  };
  const notModified = req.headers['if-none-match'] === etag;
  if (notModified || req.method === 'HEAD') {
    await handle.close();
    res.writeHead(notModified ? 304 : 200, notModified ? headers : { ...headers, 'content-length': size });
    res.end();
    return;
  }
  res.writeHead(200, { ...headers, 'content-length': size });
  await pipeline(handle.createReadStream(), res); // closes the handle (autoClose) and destroys res on error
}

/**
 * Serves the built client: GET/HEAD only, real files by MIME type, index.html for extensionless (SPA) paths, 404 for
 * other missing files. The file is opened before headers go out, so a vanished file is a 404/503, never a crash.
 */
export async function serveClient(clientDist: string, req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void> {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendText(res, 405, 'method not allowed', { allow: 'GET, HEAD' });
    return;
  }
  try {
    const target = await resolveTarget(clientDist, pathname);
    if (target === 404) sendText(res, 404, 'not found');
    else if (target === 503) sendText(res, 503, 'client unavailable', { 'retry-after': '5' });
    else await sendFile(req, res, target.file, target.opened, target.hashed);
  } catch (err) {
    console.warn(`[static] ${basename(pathname)}: ${(err as Error).message}`);
    if (!res.headersSent) sendText(res, 500, 'internal error');
    else res.destroy();
  }
}
