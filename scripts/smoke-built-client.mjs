// Smoke test for the production single-server setup: after `npm run build`,
// the server must serve the built index.html and every script it points at.
//   npm run build && node scripts/smoke-built-client.mjs
import { spawnServer } from './lib/spawn-server.mjs';

const BUNDLE = /^\/assets\/[^/]+\.js$/;
const typeOf = (res) => res.headers.get('content-type') ?? '';

/** GET / must return the app page; returns its markup. */
async function checkPage(base) {
  const res = await fetch(`${base}/`);
  if (!res.ok) throw new Error(`GET / returned ${res.status}`);
  // without packages/client/dist the server answers / with a JSON note instead
  if (typeOf(res).startsWith('application/json')) throw new Error('client is not built: run `npm run build` first');
  if (!typeOf(res).startsWith('text/html')) throw new Error(`GET / content-type is ${typeOf(res) || '(none)'}`);
  const markup = await res.text();
  console.log(`✓ GET / served the page (${markup.length} bytes)`);
  return markup;
}

/** Same-origin scripts in the page; one must be an /assets/*.js bundle. */
function pageScripts(markup) {
  const scripts = [...markup.matchAll(/<script\b[^>]*\bsrc="([^"]+)"/g)].map((m) => m[1]).filter((src) => src.startsWith('/'));
  if (!scripts.some((src) => BUNDLE.test(src))) {
    throw new Error(`index.html points at no /assets/*.js bundle (scripts: ${scripts.join(', ') || 'none'})`);
  }
  return scripts;
}

/** Fetches one script; returns why it is broken, or null if it is served as non-empty JavaScript. */
async function scriptProblem(base, src) {
  const res = await fetch(`${base}${src}`);
  const size = (await res.text()).length;
  if (!res.ok) return `GET ${src} returned ${res.status}`;
  if (!typeOf(res).startsWith('text/javascript')) return `GET ${src} content-type is ${typeOf(res) || '(none)'}`;
  if (size === 0) return `GET ${src} is empty`;
  console.log(`✓ GET ${src} served JavaScript (${size} bytes)`);
  return null;
}

/** An unknown path falls back to the app shell, not a 404 (SPA routing). */
async function checkFallback(base) {
  const res = await fetch(`${base}/some/client/route`);
  if (!res.ok || !typeOf(res).startsWith('text/html')) throw new Error(`SPA fallback returned ${res.status} ${typeOf(res)}`);
  console.log('✓ unknown path falls back to index.html');
}

const srv = await spawnServer().catch((e) => {
  console.error(`✗ FAIL: ${e.message}`);
  process.exit(1);
});
const base = `http://localhost:${srv.port}`;
try {
  for (const src of pageScripts(await checkPage(base))) {
    const problem = await scriptProblem(base, src);
    if (problem) throw new Error(problem);
  }
  await checkFallback(base);
  console.log('\nBUILT CLIENT SMOKE TEST PASSED');
} catch (e) {
  console.error(`✗ FAIL: ${e.message}`);
  process.exitCode = 1;
} finally {
  srv.kill();
}
