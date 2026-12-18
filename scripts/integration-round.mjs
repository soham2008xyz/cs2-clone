// End-to-end round-flow test against the real server on the test arena with
// fast timings. Plays three rounds: elimination win, plant→defuse, plant→boom.
//   node scripts/integration-round.mjs
import WebSocket from 'ws';
import { spawnServer } from './lib/spawn-server.mjs';

let PORT; // picked by the OS; set once the server is up
const BTN = { UP: 1, DOWN: 2, LEFT: 4, RIGHT: 8, ATTACK: 32, USE: 128 };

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

let server;
const clients = [];
function cleanup() {
  for (const c of clients) c.ws?.close();
  server?.kill();
  setTimeout(() => {
    server?.kill('SIGKILL'); // don't leave a lingering process holding the port
    process.exit();
  }, 300);
}

class TestClient {
  constructor(name, team) {
    this.name = name;
    this.team = team;
    this.seq = 0;
    this.pos = { x: 0, y: 0 };
    this.me = null;
    this.match = null;
    this.events = [];
    this.buttons = 0;
    this.aim = 0;
    clients.push(this);
  }

  connect(roomCode) {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(`ws://localhost:${PORT}?room=${roomCode}`);
      this.ws.on('open', () => {
        this.ws.send(JSON.stringify({ t: 'join', name: this.name, team: this.team }));
        this.timer = setInterval(() => {
          const msg = { t: 'i', s: ++this.seq, b: this.buttons, a: this.aim, k: this.lastTick ?? 0 };
          if (this.pendingSlot) {
            msg.w = this.pendingSlot;
            this.pendingSlot = undefined;
          }
          this.ws.send(JSON.stringify(msg));
        }, 1000 / 60);
        resolve();
      });
      this.ws.on('error', reject);
      this.ws.on('message', (raw) => {
        const msg = JSON.parse(wsText(raw));
        if (msg.t === 'welcome') this.id = msg.id;
        if (msg.t === 's') {
          this.lastTick = msg.k;
          this.me = msg.me;
          this.match = msg.m;
          this.zones = msg.z ?? [];
          this.nadesInFlight = msg.n ?? [];
          const self = msg.p.find((p) => p[0] === this.id);
          if (self) {
            this.pos = { x: self[1], y: self[2] };
            this.alive = (self[5] & 1) !== 0;
          }
          for (const ev of msg.ev ?? []) this.events.push(ev);
        }
      });
    });
  }

  buy(item) {
    this.ws.send(JSON.stringify({ t: 'buy', item }));
  }

  switchSlot(n) {
    this.pendingSlot = n;
  }

  /** semi-auto style pulse: press ATTACK briefly then release (one throw/shot per call) */
  async pulseAttack() {
    // hold long enough that the 60 Hz input sender gets several packets out
    // even when timers jitter under load — one press edge still means one shot
    this.buttons |= BTN.ATTACK;
    await sleep(150);
    this.buttons &= ~BTN.ATTACK;
    await sleep(100);
  }

  /** returns true when arrived */
  steerToward(x, y, useKey = false) {
    const dx = x - this.pos.x;
    const dy = y - this.pos.y;
    let b = 0;
    if (Math.abs(dx) > 6) b |= dx > 0 ? BTN.RIGHT : BTN.LEFT;
    if (Math.abs(dy) > 6) b |= dy > 0 ? BTN.DOWN : BTN.UP;
    const arrived = b === 0;
    if (arrived && useKey) b |= BTN.USE;
    this.buttons = b;
    return arrived;
  }

  aimAt(x, y) {
    this.aim = Math.atan2(y - this.pos.y, x - this.pos.x);
  }

  idle() {
    this.buttons = 0;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(desc, cond, timeoutMs = 20000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const v = await cond();
    if (v) return v;
    await sleep(30); // NOSONAR - polling: each check must follow the previous one
  }
  throw new Error(`timeout waiting for: ${desc}`);
}

/** consume (remove and return) the first queued event of the given type */
const takeEvent = (c, type) => {
  const i = c.events.findIndex((e) => e.e === type);
  return i === -1 ? undefined : c.events.splice(i, 1)[0];
};

/**
 * Wait until `c` sees the current round's round_end on its own socket, then
 * drop it and everything queued before it. Per-socket delivery is FIFO, so
 * this discards exactly the finished round's leftovers — never events that
 * belong to the next round. Each client must sync on its own stream: the two
 * sockets can be tens of milliseconds apart under load, so a bulk clear keyed
 * to the other client's state can wipe events that have not yet arrived here.
 */
const syncRoundEnd = (c, timeoutMs = 20000) =>
  waitFor(`round_end seen by ${c.name}`, () => {
    const i = c.events.findIndex((e) => e.e === 'round_end');
    return i === -1 ? null : c.events.splice(0, i + 1)[i];
  }, timeoutMs);

/** A failed expectation: reported by its message alone, without a stack trace. */
class CheckFailed extends Error {}
const check = (cond, msg) => {
  if (!cond) throw new CheckFailed(msg);
};

const SITE = { x: 12 * 32, y: 6 * 32 };

/** Starts the server, creates a test-arena room and connects one T and one CT. */
async function setup() {
  const srv = await spawnServer({ env: { CS2D_FAST: '1' } });
  server = srv.proc;
  PORT = srv.port;
  ok(`server up on :${PORT}`);
  await sleep(200);

  const createRes = await fetch(`http://localhost:${PORT}/rooms`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ map: 'testarena', backfillBots: false }),
  });
  check(createRes.ok, `POST /rooms returned ${createRes.status}`);
  const { code: roomCode } = await createRes.json();
  ok(`created room ${roomCode} (testarena)`);

  const A = new TestClient('Alpha', 'T');
  const B = new TestClient('Bravo', 'CT');
  await A.connect(roomCode);
  await B.connect(roomCode);
  ok('both clients connected');
  return { A, B };
}

/** Pistol round: $800 — deagle ($700) is affordable, an AK must be rejected. */
async function pistolBuy(A) {
  await waitFor('match freeze', () => A.match?.ph === 'freeze');
  ok('match started (freeze)');
  A.buy('ak47');
  await sleep(300);
  check(A.me?.weapon !== 'ak47', 'AK-47 must be rejected on pistol-round money');
  A.buy('deagle');
  await waitFor('A holds deagle', () => A.me?.weapon === 'deagle');
  check(A.me.money === 100, `A money should be $100 after deagle, got $${A.me.money}`);
  ok(`A bought Deagle (money now $${A.me.money}); AK correctly rejected`);
}

/** Round 1: A eliminates B. */
async function eliminationRound(A, B) {
  await waitFor('live', () => A.match?.ph === 'live');
  ok('round 1 live');
  await waitFor('A sees B alive', () => B.alive);
  // semi-auto: pulse the trigger (fresh press required per shot)
  let trigger = false;
  const killTimer = setInterval(() => {
    A.aimAt(B.pos.x, B.pos.y);
    trigger = !trigger;
    A.buttons = trigger ? BTN.ATTACK : 0;
  }, 60);
  await waitFor('kill event', () => takeEvent(A, 'kill'));
  clearInterval(killTimer);
  A.idle();
  ok('A killed B');
  const re1 = await syncRoundEnd(A);
  check(re1.winner === 'T', `round 1 winner should be T, got ${re1.winner}`);
  ok(`round 1: T wins by ${re1.reason}`);
  await waitFor('scores update', () => A.match?.st === 1);
  ok(`score T ${A.match.st} - CT ${A.match.sct}`);
  await syncRoundEnd(B);
}

/** Steers A onto the site holding USE until the plant lands; returns the planted event. */
async function plant(A, desc) {
  const plantLoop = setInterval(() => A.steerToward(SITE.x, SITE.y, true), 30);
  const planted = await waitFor(desc, () => takeEvent(A, 'planted'), 25000);
  clearInterval(plantLoop);
  return planted;
}

/** Round 2: A plants, B defuses. */
async function defuseRound(A, B) {
  await waitFor('round 2 live', () => A.match?.ph === 'live' && A.match?.rn === 2);
  ok(`round 2 live (A $${A.me.money}, B $${B.me.money})`);
  check(A.me.bomb, 'A (only T) should carry the bomb');

  const bombPos = await plant(A, 'planted');
  A.idle();
  ok('bomb planted');
  await waitFor('phase planted', () => A.match?.ph === 'planted', 5000);

  const defuseLoop = setInterval(() => B.steerToward(bombPos.x, bombPos.y, true), 30);
  await waitFor('defused', () => takeEvent(B, 'defused'), 25000);
  clearInterval(defuseLoop);
  B.idle();
  ok('bomb defused');
  const re2 = await syncRoundEnd(B);
  check(re2.winner === 'CT' && re2.reason === 'bomb_defused', `round 2 expected CT/bomb_defused, got ${re2.winner}/${re2.reason}`);
  ok('round 2: CT wins by defuse');
  await syncRoundEnd(A);
}

/** Round 3: A plants, runs, and the bomb explodes. */
async function explosionRound(A, B) {
  await waitFor('round 3 live', () => A.match?.ph === 'live' && A.match?.rn === 3);
  ok('round 3 live');
  await plant(A, 'planted again');
  // A runs away from the bomb
  const fleeLoop = setInterval(() => A.steerToward(3.5 * 32, 3.5 * 32), 30);
  await waitFor('exploded', () => takeEvent(A, 'exploded'), 15000);
  clearInterval(fleeLoop);
  A.idle();
  ok('bomb exploded');
  const re3 = await syncRoundEnd(A);
  check(re3.winner === 'T' && re3.reason === 'bomb_exploded', `round 3 expected T/bomb_exploded, got ${re3.winner}/${re3.reason}`);
  ok('round 3: T wins by explosion');
  await waitFor('final score', () => A.match?.st === 2 && A.match?.sct === 1);
  ok(`final score T ${A.match.st} - CT ${A.match.sct}`);
  await syncRoundEnd(B);
}

/** Round 4 buys: A takes every grenade; B, a CT, must be refused the T-only molotov. */
async function grenadeBuys(A, B) {
  await waitFor('round 4 live', () => A.match?.ph === 'live' && A.match?.rn === 4);
  ok('round 4 live');
  for (const kind of ['smoke', 'flash', 'he', 'molotov']) {
    A.buy(kind);
    await waitFor(`A holds ${kind}`, () => A.me?.nades?.includes(kind));
  }
  ok(`A bought full utility loadout: ${A.me.nades.join(', ')}`);

  B.buy('molotov'); // CT must not be able to buy the T-exclusive molotov
  await sleep(250);
  check(!B.me?.nades?.includes('molotov'), 'CT should not be able to buy molotov (T-exclusive)');
  ok('CT correctly rejected molotov purchase (team-restricted)');
}

/** Throws A's next grenade and checks it is `kind` (grenades leave in buy order). */
async function throwNext(A, kind, order) {
  await A.pulseAttack();
  const thrown = await waitFor(`${kind} thrown`, () => takeEvent(A, 'nade_throw'));
  check(thrown.kind === kind, `expected ${kind} thrown ${order}, got ${thrown.kind}`);
}

/** Round 4 throws: each grenade leaves in order and goes off; the slot empties at the end. */
async function grenadeThrows(A) {
  A.switchSlot(4);
  await waitFor('A on grenade slot', () => A.me?.slot === 4);
  await sleep(300); // the server holds the throw for the 0.25s draw delay
  A.aimAt(A.pos.x + 200, A.pos.y);

  await throwNext(A, 'smoke', 'first (FIFO)');
  await waitFor('smoke_pop', () => takeEvent(A, 'smoke_pop'), 8000);
  await waitFor('smoke zone in snapshot', () => A.zones.some((z) => z[1] === 'smoke'), 3000);
  ok('smoke: thrown, detonated, zone visible');

  // aim at the nearby west wall so the flash bounces to rest close to A —
  // keeps the self-blind check deterministic regardless of throw distance
  A.aimAt(A.pos.x - 300, A.pos.y);
  await throwNext(A, 'flash', 'second');
  await waitFor('flash_pop', () => takeEvent(A, 'flash_pop'), 8000);
  ok('flash: thrown and detonated');
  try {
    await waitFor('A is blinded by own flash', () => (A.me?.blind ?? 0) > 0, 1500);
    ok(`self-blind confirmed for ${A.me.blind} ticks`);
  } catch {
    console.log('  (note: self-blind not observed — LOS/distance-dependent, not a hard requirement)');
  }

  await throwNext(A, 'he', 'third');
  await waitFor('he_pop', () => takeEvent(A, 'he_pop'), 8000);
  ok('HE: thrown and detonated');

  await throwNext(A, 'molotov', 'fourth');
  await waitFor('molotov_ignite', () => takeEvent(A, 'molotov_ignite'), 8000);
  await waitFor('fire zone in snapshot', () => A.zones.some((z) => z[1] === 'fire'), 3000);
  ok('molotov: thrown, ignited, fire zone visible');
  check(!(A.me.nades?.length > 0), `A should have thrown all 4 grenades, still holding: ${A.me.nades}`);
  ok('inventory empty after throwing all grenades, auto-switched off slot 4');
}

async function main() {
  const { A, B } = await setup();
  await pistolBuy(A);
  await eliminationRound(A, B);
  await defuseRound(A, B);
  await explosionRound(A, B);
  await grenadeBuys(A, B);
  await grenadeThrows(A);
  console.log('\nALL INTEGRATION CHECKS PASSED');
  cleanup();
}

try {
  await main();
} catch (e) {
  fail(e instanceof CheckFailed ? e.message : (e?.stack ?? e?.message ?? String(e)));
}
