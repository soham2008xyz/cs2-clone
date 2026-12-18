// Smoke test for the production single-server setup: after `npm run build`,
// the server must serve the built index.html and every script it points at.
//   npm run build && node scripts/smoke-built-client.mjs
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { spawnServer } from './lib/spawn-server.mjs';

const DIST_INDEX = fileURLToPath(new URL('../packages/client/dist/index.html', import.meta.url));

let srv;
const fail = (msg) => {
  console.error(`✗ FAIL: ${msg}`);
  srv?.kill();
  process.exitCode = 1;
};
const ok = (msg) => console.log(`✓ ${msg}`);

async function main() {
  if (!existsSync(DIST_INDEX)) return fail('packages/client/dist/index.html is missing: run `npm run build` first');
  srv = await spawnServer();
  const base = `http://localhost:${srv.port}`;

  const page = await fetch(`${base}/`);
  const type = page.headers.get('content-type') ?? '';
  if (!page.ok) return fail(`GET / returned ${page.status}`);
  if (!type.startsWith('text/html')) return fail(`GET / content-type is ${type || '(none)'}, not text/html`);
  const html = await page.text();
  ok(`GET / served HTML (${html.length} bytes)`);

  const scripts = [...html.matchAll(/<script\b[^>]*\bsrc="([^"]+)"/g)].map((m) => m[1]).filter((src) => src.startsWith('/'));
  const bundles = scripts.filter((src) => /^\/assets\/[^/]+\.js$/.test(src));
  if (bundles.length === 0) return fail(`index.html points at no /assets/*.js bundle (scripts: ${scripts.join(', ') || 'none'})`);

  for (const src of scripts) {
    const res = await fetch(`${base}${src}`);
    const ct = res.headers.get('content-type') ?? '';
    const body = await res.text();
    if (!res.ok) return fail(`GET ${src} returned ${res.status}`);
    if (!ct.startsWith('text/javascript')) return fail(`GET ${src} content-type is ${ct || '(none)'}`);
    if (body.length === 0) return fail(`GET ${src} is empty`);
    ok(`GET ${src} served JavaScript (${body.length} bytes)`);
  }

  // an unknown path falls back to the app shell, not a 404 (SPA routing)
  const fallback = await fetch(`${base}/some/client/route`);
  if (!fallback.ok || !(fallback.headers.get('content-type') ?? '').startsWith('text/html')) {
    return fail(`SPA fallback returned ${fallback.status} ${fallback.headers.get('content-type')}`);
  }
  ok('unknown path falls back to index.html');

  console.log('\nBUILT CLIENT SMOKE TEST PASSED');
  srv.kill();
}

try {
  await main();
} catch (e) {
  fail(e?.stack ?? String(e));
}
