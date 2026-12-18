// Bot-vs-bot smoke test: fills a fast-timed room to 5v5 with bots and watches
// several rounds complete autonomously (buying, pathing, engaging, plant/defuse)
// without the server crashing or the match stalling. Runs one match per map the
// server registers (GET /rooms), all at once on one server: the matches wait on
// round timers, not CPU. The utility check runs only on maps with utility spots.
//   node scripts/integration-bots.mjs
//   CS2D_ITEST_MAP=mirage,inferno node scripts/integration-bots.mjs   # only these maps
import { tsImport } from 'tsx/esm/api';
import WebSocket from 'ws';
import { spawnServer } from './lib/spawn-server.mjs';

// read utility spots from the shared map data, so a map gains the check when it gains spots
const { getMap } = await tsImport('../packages/shared/src/index.ts', import.meta.url);

let PORT; // picked by the OS; set once the server is up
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
const sockets = new Set();
function cleanup() {
  for (const s of sockets) s.close();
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
  // every map's room is created at once, before its observer joins: allow that many empty rooms
  const srv = await spawnServer({ env: { CS2D_FAST: '1', CS2D_AFK_ROUNDS: '0', CS2D_MAX_IDLE_ROOMS_PER_IP: '16' } });
  server = srv.proc;
  PORT = srv.port;
  ok(`server up on :${PORT}`);

  const listRes = await fetch(`http://localhost:${PORT}/rooms`);
  if (!listRes.ok) return fail(`GET /rooms returned ${listRes.status}`);
  const { maps: registered } = await listRes.json();
  const maps = process.env.CS2D_ITEST_MAP
    ? process.env.CS2D_ITEST_MAP.split(',').map((m) => m.trim())
    : registered;
  if (!maps?.length) return fail('no maps to test');
  for (const m of maps) if (!registered.includes(m)) return fail(`map ${m} is not registered (${registered.join(', ')})`);

  const results = await Promise.all(maps.map((map) => playMap(map)));
  for (const { map, log, error } of results) {
    console.log(`\n— ${map} —\n${log.join('\n')}`);
    if (error) console.error(`✗ ${map}: ${error.stack ?? error}`);
  }
  if (results.some((r) => r.error)) return fail('bot match failed on at least one map (see above)');
  console.log(`\nALL BOT INTEGRATION CHECKS PASSED (${maps.join(', ')})`);
  cleanup();
}

/** Plays one bot match; never rejects: resolves with its log lines and the error, if any. */
async function playMap(map) {
  const log = [];
  try {
    await runMatch(map, log);
    return { map, log, error: null };
  } catch (error) {
    return { map, log, error };
  }
}

async function runMatch(MAP, log) {
  const ok = (msg) => log.push(`✓ ${oneLine(msg)}`);
  const createRes = await fetch(`http://localhost:${PORT}/rooms`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ map: MAP, backfillBots: false }),
  });
  if (!createRes.ok) throw new Error(`POST /rooms (${MAP}) returned ${createRes.status}`);
  const { code: roomCode } = await createRes.json();
  ok(`created room ${roomCode} (${MAP})`);

  const state = { roster: [], match: null, rounds: [], nadeThrows: 0 };
  const ws = new WebSocket(`ws://localhost:${PORT}?room=${roomCode}`);
  sockets.add(ws);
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
  if (t !== 5 || ct !== 5) throw new Error(`${MAP}: expected 5v5, got T=${t} CT=${ct}`);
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
  log.push(`  T wins: ${tWins}, CT wins: ${ctWins} (over ${state.rounds.length} rounds)`);

  // bots buy utility from round 2 on and throw it at map anchors while executing
  if (getMap(MAP).utilitySpots.length === 0) {
    ok(`utility check skipped: ${MAP} has no utility spots (${state.nadeThrows} throw(s) seen)`);
  } else if (state.nadeThrows === 0) {
    throw new Error(`${MAP}: no bot threw any utility over the observed rounds`);
  } else {
    ok(`bots threw utility ${state.nadeThrows} time(s) at map anchors`);
  }

  ws.close(); // leave the room; it empties and the manager reaps it
  sockets.delete(ws);
}

try {
  await main();
} catch (e) {
  fail(e?.stack ?? e?.message ?? String(e));
}
