// Sends malformed client messages and a corrupt raw frame to a real server,
// then checks it still answers GET /rooms and still serves the room.
//   node scripts/integration-malformed.mjs
import { createConnection } from 'node:net';
import WebSocket from 'ws';
import { spawnServer } from './lib/spawn-server.mjs';

let PORT; // picked by the OS; set once the server is up
let base;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let server;
let exited = null;
const done = (code) => {
  server?.kill();
  setTimeout(() => {
    server?.kill('SIGKILL');
    process.exit(code);
  }, 300);
};
const fail = (msg) => {
  console.error(`✗ FAIL: ${msg}`);
  done(1);
};

async function alive() {
  if (exited !== null) return false;
  try {
    const res = await fetch(`${base}/rooms`);
    return res.ok;
  } catch {
    return false;
  }
}

function openWs(code) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://localhost:${PORT}?room=${code}`);
    ws.on('open', () => resolve(ws));
    ws.on('error', reject);
  });
}

/** Handshake by hand, then write a frame with reserved opcode 0xF (ws rejects it). */
function sendBadFrame(code) {
  return new Promise((resolve) => {
    const sock = createConnection(PORT, 'localhost', () => {
      sock.write(
        `GET /?room=${code} HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
          `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`,
      );
    });
    let sent = false;
    sock.on('data', () => {
      if (sent) return;
      sent = true;
      sock.write(Buffer.from([0x8f, 0x80, 0, 0, 0, 0]));
      setTimeout(() => {
        sock.destroy();
        resolve();
      }, 300);
    });
    sock.on('error', () => resolve());
  });
}

/** A failed expectation: reported by its message alone, without a stack trace. */
class CheckFailed extends Error {}
const check = (cond, msg) => {
  if (!cond) throw new CheckFailed(msg);
};

/** Starts the server and creates a test-arena room; returns its code. */
async function setup() {
  const srv = await spawnServer({ env: { CS2D_FAST: '1' } });
  server = srv.proc;
  PORT = srv.port;
  base = `http://localhost:${PORT}`;
  server.on('exit', (c) => (exited = c ?? 1));
  check(await alive(), 'server started but GET /rooms failed');

  const created = await fetch(`${base}/rooms`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ map: 'testarena' }) });
  check(created.ok, `POST /rooms returned ${created.status}`);
  const { code } = await created.json();
  check(typeof code === 'string' && code, 'POST /rooms returned no room code');
  return code;
}

const MALFORMED_CASES = [
  { label: 'join without name', frames: [{ t: 'join' }] },
  { label: 'join with object name', frames: [{ t: 'join', name: {} }] },
  { label: 'chat text is a number', frames: [{ t: 'join', name: 'a' }, { t: 'chat', text: 5 }] },
  { label: 'input with bad types', frames: [{ t: 'join', name: 'a' }, { t: 'i', s: 'x', b: [], a: null, w: 'x', k: {} }] },
  { label: 'input with fractional slot', frames: [{ t: 'join', name: 'a' }, { t: 'i', s: 1, b: 0, a: 0, w: 1.5 }] },
  { label: 'buy with numeric item', frames: [{ t: 'join', name: 'a' }, { t: 'buy', item: 7 }] },
  { label: 'bots with string count', frames: [{ t: 'join', name: 'a' }, { t: 'bots', perTeam: 'many' }] },
  { label: 'team with bad value', frames: [{ t: 'join', name: 'a' }, { t: 'team', team: 9 }] },
  { label: 'ping without t0', frames: [{ t: 'join', name: 'a' }, { t: 'ping' }] },
  { label: 'buy __proto__', frames: [{ t: 'join', name: 'a' }, { t: 'buy', item: '__proto__' }, { t: 'buy', item: 'constructor' }] },
  { label: 'non-object JSON', frames: ['null', '5', '[]', '"s"', 'not json'] },
];

/** Sends one case's frames on a fresh socket; the server must stay up after it. */
async function checkMalformedCase(code, { label, frames }) {
  const ws = await openWs(code);
  for (const f of frames) ws.send(typeof f === 'string' ? f : JSON.stringify(f));
  await sleep(150);
  ws.close();
  check(await alive(), `server died after: ${label}`);
  console.log(`✓ survived: ${label}`);
}

/** Runs the cases one after another; the chain rejects at the first case that kills the server. */
const checkMalformedMessages = (code) =>
  MALFORMED_CASES.reduce((prev, c) => prev.then(() => checkMalformedCase(code, c)), Promise.resolve());

/** Raw protocol abuse: an invalid opcode (on a real and an unknown room) and an oversized frame. */
async function checkBadFrames(code) {
  await sendBadFrame(code);
  await sendBadFrame('ZZZZ'); // unknown room: error handler must already be attached
  const big = await openWs(code);
  big.on('error', () => undefined); // the oversized frame's close is the point: its error is expected
  big.send(JSON.stringify({ t: 'ping', t0: 1, pad: 'x'.repeat(200 * 1024) })); // over maxPayload: socket closes
  await sleep(200);
  big.terminate();
  await sleep(200);
  check(await alive(), 'server died after raw invalid-opcode frame');
  console.log('✓ survived: invalid opcode frame');
}

/** The room must still accept a well-formed player. */
async function checkValidClient(code) {
  const ws = await openWs(code);
  const pong = new Promise((resolve) => ws.on('message', (d) => String(d).includes('"pong"') && resolve(true)));
  ws.send(JSON.stringify({ t: 'join', name: 'ok' }));
  ws.send(JSON.stringify({ t: 'ping', t0: 1 }));
  const got = await Promise.race([pong, sleep(3000).then(() => false)]);
  ws.close();
  check(got, 'room stopped answering after malformed input');
  console.log('✓ room still serves valid clients');
}

async function main() {
  const code = await setup();
  await checkMalformedMessages(code);
  await checkBadFrames(code);
  await checkValidClient(code);
  done(0);
}

try {
  await main();
} catch (e) {
  fail(e instanceof CheckFailed ? e.message : String(e));
}
