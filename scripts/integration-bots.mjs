// Bot-vs-bot smoke test: fills a fast-timed room to 5v5 with bots and watches
// several rounds complete autonomously (buying, pathing, engaging, plant/defuse)
// without the server crashing or the match stalling.
//   node scripts/integration-bots.mjs
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const PORT = 8092;
// which map the bot-vs-bot match runs on (CI uses dust2; e.g. CS2D_ITEST_MAP=mirage or inferno)
const MAP = process.env.CS2D_ITEST_MAP ?? 'dust2';
const TSX_CLI = fileURLToPath(new URL('../node_modules/tsx/dist/cli.mjs', import.meta.url));
/** Collapse CR/LF so values from the server can't forge extra log lines. */
const oneLine = (v) => String(v).replaceAll(/[\r\n]+/g, ' ');
/** ws delivers Buffer, ArrayBuffer or (fragmented) Buffer[]; decode any of them as UTF-8. */
const wsText = (raw) => (Array.isArray(raw) ? Buffer.concat(raw) : Buffer.from(raw)).toString('utf8');
const fail = (msg) => {
  console.error(`✗ FAIL: ${msg}`);
  process.exitCode = 1;
  cleanup();
};
const ok = (msg) => console.log(`✓ ${oneLine(msg)}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let server;
let ws;
function cleanup() {
  ws?.close();
  server?.kill();
  setTimeout(() => {
    server?.kill('SIGKILL'); // don't leave a lingering process holding the port
    process.exit();
  }, 300);
}

async function waitFor(desc, cond, timeoutMs = 20000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const v = await cond();
    if (v) return v;
    await sleep(50); // NOSONAR - polling: each check must follow the previous one
  }
  throw new Error(`timeout waiting for: ${desc}`);
}

async function main() {
  // run tsx's CLI with this same node binary (not via npx or PATH): no wrapper
  // cold-start, and kill() reaches the node process that actually holds the port
  server = spawn(process.execPath, [TSX_CLI, 'packages/server/src/index.ts'], {
    env: { ...process.env, PORT: String(PORT), CS2D_FAST: '1', CS2D_AFK_ROUNDS: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const srvTail = [];
  const logSrv = (tag) => (d) => {
    srvTail.push(String(d));
    if (srvTail.length > 40) srvTail.shift();
    if (tag === 'srv-err') process.stdout.write(`[${tag}] ${d}`);
  };
  server.stdout.on('data', logSrv('srv'));
  server.stderr.on('data', logSrv('srv-err'));
  let serverExit = null;
  server.on('exit', (code, signal) => (serverExit = { code, signal }));
  // cold tsx compile on a loaded machine can take well over 15s
  await waitFor('server up', () => {
    if (serverExit) {
      throw new Error(
        `server exited before ready (code ${serverExit.code}, signal ${serverExit.signal})\n${srvTail.join('')}`,
      );
    }
    return fetch(`http://localhost:${PORT}`).then(() => true).catch(() => false);
  }, 60000);
  await sleep(200);

  const createRes = await fetch(`http://localhost:${PORT}/rooms`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ map: MAP, backfillBots: false }),
  });
  const { code: roomCode } = await createRes.json();
  ok(`created room ${roomCode} (${MAP})`);

  let state = { roster: [], match: null, rounds: [], nadeThrows: 0 };
  ws = new WebSocket(`ws://localhost:${PORT}?room=${roomCode}`);
  await new Promise((resolve, reject) => {
    ws.on('open', () => {
      ws.send(JSON.stringify({ t: 'join', name: 'Observer', team: 'T' }));
      resolve();
    });
    ws.on('error', reject);
  });
  ws.on('message', (raw) => {
    const msg = JSON.parse(wsText(raw));
    if (msg.t === 'roster') state.roster = msg.players;
    if (msg.t === 's') {
      state.match = msg.m;
      for (const ev of msg.ev ?? []) {
        if (ev.e === 'round_end') state.rounds.push(ev);
        // throws from enemies out of sight are filtered server-side; pops and fires are public
        if (['nade_throw', 'he_pop', 'flash_pop', 'smoke_pop', 'molotov_ignite'].includes(ev.e)) state.nadeThrows++;
      }
    }
  });
  ok('observer connected');

  ws.send(JSON.stringify({ t: 'bots', perTeam: 5, difficulty: 'hard' }));
  await waitFor('roster fills to 5v5', () => state.roster.length === 10, 5000);
  const t = state.roster.filter((r) => r.team === 'T').length;
  const ct = state.roster.filter((r) => r.team === 'CT').length;
  if (t !== 5 || ct !== 5) return fail(`expected 5v5, got T=${t} CT=${ct}`);
  ok(`filled to 5v5 (${state.roster.map((r) => r.name).join(', ')})`);

  await waitFor('match leaves warmup', () => state.match?.ph && state.match.ph !== 'waiting', 10000);
  ok('bots started the match (left warmup)');

  const TARGET_ROUNDS = 4;
  await waitFor(
    `${TARGET_ROUNDS} rounds complete via bot play`,
    () => state.rounds.length >= TARGET_ROUNDS,
    120000,
  );
  const outcomes = state.rounds
    .slice(0, TARGET_ROUNDS)
    .map((r) => [r.winner, r.reason].join('/'))
    .join(', ');
  ok(`${state.rounds.length} rounds completed autonomously: ${outcomes}`);

  const reasons = new Set(state.rounds.map((r) => r.reason));
  ok(`round end reasons observed: ${[...reasons].join(', ')}`);

  // informational only, not asserted: a 4-round sample is too small to require
  // both sides to win without making this flaky (a legitimate sweep is possible)
  const tWins = state.rounds.filter((r) => r.winner === 'T').length;
  const ctWins = state.rounds.filter((r) => r.winner === 'CT').length;
  console.log(`  T wins: ${tWins}, CT wins: ${ctWins} (over ${state.rounds.length} rounds)`);

  // bots buy utility from round 2 on and throw it at map anchors while executing
  if (state.nadeThrows === 0) return fail('no bot threw any utility over the observed rounds');
  ok(`bots threw utility ${state.nadeThrows} time(s) at map anchors`);

  console.log('\nALL BOT INTEGRATION CHECKS PASSED');
  cleanup();
}

try {
  await main();
} catch (e) {
  fail(e?.stack ?? e?.message ?? String(e));
}
