import {
  BTN,
  dist,
  hasLineOfSight,
  sub,
  TICK_RATE,
  TILE_SIZE,
  VISION_RANGE,
  type CompiledMap,
  type InputMsg,
  type Vec2,
} from '@cs2d/shared';
import { activeWeapon, slotOf, type PlayerConn, type Room, type WeaponSlot } from '../room.js';
import { decideBotBuys } from './buy.js';
import { findPath, smoothPath, type BlockedFn } from './pathfinding.js';

export type BotDifficulty = 'easy' | 'normal' | 'hard';

interface DifficultyParams {
  reactionTicks: number;
  aimJitter: number;
  /** spray control: ticks of full-auto fire before easing off the trigger */
  burstTicks: number;
  /** ticks of trigger release between bursts (lets recoil bloom decay) */
  pauseTicks: number;
}

const DIFFICULTY_PARAMS: Record<BotDifficulty, DifficultyParams> = {
  easy: { reactionTicks: 30, aimJitter: 0.18, burstTicks: 9999, pauseTicks: 0 }, // holds the trigger, sprays wild
  normal: { reactionTicks: 14, aimJitter: 0.08, burstTicks: 14, pauseTicks: 10 },
  hard: { reactionTicks: 5, aimJitter: 0.02, burstTicks: 8, pauseTicks: 6 },
};

/** Semi-autos need a fresh trigger press per shot: 2 ticks down, 2 up. */
const TAP_CYCLE = 4;

const WAYPOINT_RADIUS = 24;
const REPATH_COOLDOWN = TICK_RATE; // don't repath more than once/sec for the same goal
const STUCK_CHECK_INTERVAL = TICK_RATE;
const STUCK_DIST = 10;
/** Max ticks spent stepping back to the tile center after getting stuck. */
const UNSTICK_TICKS = TICK_RATE / 2;
const SAVE_HP = 35; // below this (and with no fight on), back off toward spawn
const INTEL_TTL_TICKS = 15 * TICK_RATE; // how long a bomb-carrier sighting drives CT rotation
const THROW_BAND_MIN = 200; // utility throws land ~330px out; only throw from a sane range
const THROW_BAND_MAX = 450;
const THROW_COOLDOWN_TICKS = 3 * TICK_RATE;
const MAX_THROWS_PER_ROUND = 2;

const nearestSite = (map: CompiledMap, pos: Vec2): 'A' | 'B' => {
  const { A, B } = map.siteCenters;
  if (!B) return 'A';
  if (!A) return 'B';
  return dist(pos, A) <= dist(pos, B) ? 'A' : 'B';
};

/** Post-plant, a T within this distance of the bomb stops and holds. */
const T_GUARD_RADIUS = TILE_SIZE * 3;

/** Site center with a same-map fallback — defends computeGoal against a null goal even if a caller ever passes a stale/invalid site. */
const siteGoal = (map: CompiledMap, site: 'A' | 'B'): Vec2 | null => map.siteCenters[site] ?? map.siteCenters[site === 'A' ? 'B' : 'A'];

/** Coin-flip between both sites when the map has two, else take the only one. */
function pickSite(map: CompiledMap): 'A' | 'B' {
  const { A, B } = map.siteCenters;
  if (A && B) return Math.random() < 0.5 ? 'A' : 'B'; // NOSONAR - non-cryptographic: coin-flip which site the bot pushes, not a security-sensitive use
  return A ? 'A' : 'B';
}

/** Phases in which bots submit no input. */
const IDLE_PHASES: ReadonlySet<string> = new Set(['freeze', 'waiting', 'round_end', 'match_end']);

/** One tick's synthesized input: buttons held, aim angle, optional weapon-slot switch. */
interface TickDecision {
  buttons: number;
  aim: number;
  switchSlot?: number;
}

/**
 * Walk-toward buttons and facing for heading from `from` to `to`. Axis offsets
 * within `deadzone` px are ignored so normal travel doesn't zigzag.
 */
function steerToward(from: Vec2, to: Vec2, deadzone = 6): Omit<TickDecision, 'switchSlot'> {
  const d = sub(to, from);
  let buttons = 0;
  if (Math.abs(d.x) > deadzone) buttons |= d.x > 0 ? BTN.RIGHT : BTN.LEFT;
  if (Math.abs(d.y) > deadzone) buttons |= d.y > 0 ? BTN.DOWN : BTN.UP;
  return { buttons, aim: Math.atan2(d.y, d.x) };
}

/** Slot to switch back to a gun when holding a grenade (primary if owned), else no switch. */
function gunSlotIfHoldingNade(p: PlayerConn): number | undefined {
  if (p.activeSlot !== 4) return undefined;
  return p.primary ? 1 : 2;
}

/** True when this gun slot holds no rounds at all, loaded or spare. */
const isDry = (slot: WeaponSlot | null): boolean => !slot || (slot.ammo <= 0 && slot.reserve <= 0);

/** Gun slot with rounds left other than the active one, else the knife (3). */
function freshSlot(p: PlayerConn): 1 | 2 | 3 {
  if (p.activeSlot !== 1 && !isDry(p.primary)) return 1;
  if (p.activeSlot !== 2 && !isDry(p.secondary)) return 2;
  return 3;
}

/** Solidity widened by active fire patches (goal tile stays reachable). */
function fireBlocked(map: CompiledMap, zones: { pos: Vec2; radius: number }[], goal: Vec2): BlockedFn | undefined {
  if (zones.length === 0) return undefined;
  const gtx = Math.floor(goal.x / TILE_SIZE);
  const gty = Math.floor(goal.y / TILE_SIZE);
  return (tx, ty) => {
    if (map.isSolid(tx, ty)) return true;
    if (tx === gtx && ty === gty) return false;
    const cx = (tx + 0.5) * TILE_SIZE;
    const cy = (ty + 0.5) * TILE_SIZE;
    return zones.some((z) => Math.hypot(cx - z.pos.x, cy - z.pos.y) < z.radius + TILE_SIZE / 2);
  };
}

/**
 * Server-side bot AI. Drives its player through the exact same input path a
 * networked client uses (room.handleInput), so movement/combat/plant/defuse
 * all run through one code path regardless of who's behind the player.
 */
export class BotController {
  readonly playerId: number;
  private readonly difficulty: BotDifficulty;
  private seq = 0;
  private path: Vec2[] = [];
  private pathIndex = 0;
  private goal: Vec2 | null = null;
  private lastRepathTick = -Infinity;
  private lastPos: Vec2 = { x: 0, y: 0 };
  private lastStuckCheckTick = 0;
  /** Tile center to step back to after snagging on a corner, until `unstickUntil`. */
  private unstick?: Vec2;
  private unstickUntil = 0;
  private assignedSite: 'A' | 'B' = 'A';
  private setupRound = -1;
  private boughtRound = -1;
  private targetId: number | null = null;
  private targetSeenTick = 0;
  private throwsThisRound = 0;
  private lastThrowTick = -Infinity;
  private fireVersionSeen = -1;

  constructor(playerId: number, difficulty: BotDifficulty = 'normal') {
    this.playerId = playerId;
    this.difficulty = difficulty;
  }

  private params() {
    return DIFFICULTY_PARAMS[this.difficulty];
  }

  /** Called once per server tick; synthesizes and submits this bot's input for the tick. */
  think(room: Room, tick: number): void {
    const p = room.players.get(this.playerId);
    if (!p) return;

    this.setupRoundIfNew(room);
    this.buyIfPossible(room, p);

    if (!p.alive || IDLE_PHASES.has(room.phase)) return;

    this.checkStuck(p.pos, tick);

    // flashed: no target acquisition, no shooting — keep stumbling along the path
    const blind = p.blindUntilTick > tick;
    if (blind) this.targetId = null;
    const enemy = blind ? null : this.findVisibleEnemy(room, p);
    const decision = enemy ? this.engage(room, p, enemy, tick) : this.roam(room, p, tick, blind);

    const input: InputMsg = { t: 'i', s: ++this.seq, b: decision.buttons, a: decision.aim };
    if (decision.switchSlot) input.w = decision.switchSlot;
    room.handleInput(this.playerId, input);
  }

  private setupRoundIfNew(room: Room): void {
    if (room.roundNumber === this.setupRound) return;
    if (room.phase !== 'freeze' && room.phase !== 'live') return;
    this.setupRound = room.roundNumber;
    this.assignedSite = pickSite(room.map);
    this.throwsThisRound = 0;
    this.lastThrowTick = -Infinity;
  }

  private buyIfPossible(room: Room, p: PlayerConn): void {
    // separate from setup: a backfill bot can join after its buy window has already
    // closed, so don't latch boughtRound until a buy attempt was actually possible —
    // otherwise it plays the whole round pistol-only and never retries.
    if (room.roundNumber === this.boughtRound || !room.canBuy(this.playerId)) return;
    this.boughtRound = room.roundNumber;
    // survivors keep guns without a refill, so a dry primary counts as none
    const heldPrimary = p.primary && !isDry(p.primary) ? p.primary.id : null;
    for (const item of decideBotBuys(p.money, p.team, p.hasKit, heldPrimary)) room.handleBuy(this.playerId, item);
  }

  /**
   * Barely moved since the last check: drop the path and step back to the
   * current tile's center first. A body hugging a wall corner within the
   * steering deadzone would otherwise repath, press the same key into the
   * same corner, and stay pinned; a tile center clears every tile edge.
   */
  private checkStuck(pos: Vec2, tick: number): void {
    if (tick - this.lastStuckCheckTick <= STUCK_CHECK_INTERVAL) return;
    // only while a waypoint is still ahead: standing at the path's end to plant
    // or defuse is deliberate, and stepping off would reset that progress
    const moving = this.pathIndex < this.path.length;
    if (moving && dist(this.lastPos, pos) < STUCK_DIST) {
      this.path = [];
      this.pathIndex = 0;
      this.unstick = {
        x: (Math.floor(pos.x / TILE_SIZE) + 0.5) * TILE_SIZE,
        y: (Math.floor(pos.y / TILE_SIZE) + 0.5) * TILE_SIZE,
      };
      this.unstickUntil = tick + UNSTICK_TICKS;
    }
    this.lastPos = { ...pos };
    this.lastStuckCheckTick = tick;
  }

  /** Enemy in sight: track it, share bomb intel, aim (with jitter) and fire after reacting. */
  private engage(room: Room, p: PlayerConn, enemy: PlayerConn, tick: number): TickDecision {
    if (this.targetId !== enemy.id) {
      this.targetId = enemy.id;
      this.targetSeenTick = tick;
    }
    if (p.team === 'CT' && enemy.hasBomb) {
      room.botIntel = { site: nearestSite(room.map, enemy.pos), tick }; // share the sighting
    }
    const jitter = (Math.random() * 2 - 1) * this.params().aimJitter; // NOSONAR - non-cryptographic: humanizing aim error
    const aim = Math.atan2(enemy.pos.y - p.pos.y, enemy.pos.x - p.pos.x) + jitter;
    const dry = this.outOfAmmo(p, enemy.pos, aim);
    if (dry) return dry;
    const engagingTicks = tick - this.targetSeenTick - this.params().reactionTicks;
    const firing = engagingTicks >= 0 && this.wantsToFire(activeWeapon(p).auto, engagingTicks);
    // don't fistfight holding a grenade
    return { buttons: firing ? BTN.ATTACK : 0, aim, switchSlot: gunSlotIfHoldingNade(p) };
  }

  /**
   * Active gun can't shoot. With nothing left in it, swap to a gun that still
   * has rounds, else draw the knife and close in. With spare rounds, back away
   * from the enemy while reloading. Null when the gun is ready.
   */
  private outOfAmmo(p: PlayerConn, enemyPos: Vec2, aim: number): TickDecision | null {
    if (p.activeSlot === 3) {
      // knife out: rush, and stab once in reach. The knife is semi-auto, so
      // release the button between stabs or only the first press counts.
      const stab = dist(p.pos, enemyPos) <= activeWeapon(p).range && (p.prevButtons & BTN.ATTACK) === 0;
      return { buttons: steerToward(p.pos, enemyPos).buttons | (stab ? BTN.ATTACK : 0), aim };
    }
    const slot = slotOf(p);
    if (!slot || slot.ammo > 0) return null;
    if (slot.reserve <= 0) {
      const next = freshSlot(p);
      return { buttons: next === 3 ? steerToward(p.pos, enemyPos).buttons : 0, aim, switchSlot: next };
    }
    const away = { x: 2 * p.pos.x - enemyPos.x, y: 2 * p.pos.y - enemyPos.y };
    return { buttons: steerToward(p.pos, away).buttons | BTN.RELOAD, aim };
  }

  /** No enemy in sight: throw utility if lined up, otherwise walk the path and plant/defuse on arrival. */
  private roam(room: Room, p: PlayerConn, tick: number, blind: boolean): TickDecision {
    this.targetId = null;
    const toss = blind ? null : this.utilityThrow(room, p, tick);
    if (toss) return toss;

    const switchSlot = gunSlotIfHoldingNade(p); // back to a gun after throwing
    if (this.unstick && tick < this.unstickUntil && dist(p.pos, this.unstick) > 1) {
      return { ...steerToward(p.pos, this.unstick, 1), switchSlot };
    }
    this.unstick = undefined;
    const goalPx = this.computeGoal(room, p, tick);
    if (!goalPx) return { buttons: 0, aim: p.aim, switchSlot };

    this.ensurePath(room, p.pos, goalPx, tick);
    const next = this.currentWaypoint(p.pos);
    if (next) return { ...steerToward(p.pos, next), switchSlot };
    return { buttons: this.shouldUse(room, p) ? BTN.USE : 0, aim: p.aim, switchSlot };
  }

  /** At the end of the path: plant if carrying the bomb on a site, or defuse as CT post-plant. */
  private shouldUse(room: Room, p: PlayerConn): boolean {
    const canPlant = p.hasBomb && room.map.siteAt(p.pos.x, p.pos.y) !== null && room.phase === 'live';
    return canPlant || (p.team === 'CT' && room.phase === 'planted');
  }

  /**
   * Spray control: automatics burst-fire (params-tuned on/off cycle so bloom
   * can decay between bursts); semi-autos need a fresh trigger press per shot
   * since a held ATTACK only fires once (tryFire's fresh-press check).
   */
  private wantsToFire(auto: boolean, engagingTicks: number): boolean {
    if (!auto) return engagingTicks % TAP_CYCLE < TAP_CYCLE / 2;
    const { burstTicks, pauseTicks } = this.params();
    return engagingTicks % (burstTicks + pauseTicks) < burstTicks;
  }

  /**
   * Throw a carried smoke/flash at a matching map anchor for the site we're
   * executing toward. The room always throws the front grenade, so when the
   * wanted one sits further back, draw grenades and press 4 again (which
   * cycles them) until it's in front. Then hold it while the room's draw
   * delay runs (ATTACK is ignored until p.nextShotTick) and throw. Null to pass.
   */
  private utilityThrow(room: Room, p: PlayerConn, tick: number): TickDecision | null {
    if (room.phase !== 'live' || this.throwsThisRound >= MAX_THROWS_PER_ROUND) return null;
    if (tick - this.lastThrowTick < THROW_COOLDOWN_TICKS) return null;
    if ((p.prevButtons & BTN.ATTACK) !== 0) return null; // room requires a fresh press too
    const spot = this.throwSpot(room, p);
    if (!spot) return null;
    const aim = Math.atan2(spot.pos.y - p.pos.y, spot.pos.x - p.pos.x);
    if (p.activeSlot !== 4 || p.nades[0] !== spot.kind) return { buttons: 0, aim, switchSlot: 4 }; // draw, then cycle
    if (room.tick < p.nextShotTick) return { buttons: 0, aim };
    this.throwsThisRound++;
    this.lastThrowTick = tick;
    return { buttons: BTN.ATTACK, aim };
  }

  /** First in-range, visible anchor for this site whose grenade kind the bot carries, or null. */
  private throwSpot(room: Room, p: PlayerConn) {
    for (const spot of room.map.utilitySpots) {
      if (spot.site !== this.assignedSite || !p.nades.includes(spot.kind)) continue;
      const d = dist(p.pos, spot.pos);
      if (d < THROW_BAND_MIN || d > THROW_BAND_MAX) continue;
      if (hasLineOfSight(p.pos, spot.pos, room.map, [], THROW_BAND_MAX + 100)) return spot;
    }
    return null;
  }


  private computeGoal(room: Room, p: PlayerConn, tick: number): Vec2 | null {
    if (room.phase === 'planted') return this.postPlantGoal(room, p);
    if (p.hp < SAVE_HP && !p.hasBomb) return room.map.spawns[p.team][0]; // save the gun
    if (p.team === 'T' && !p.hasBomb && room.bombInfo.mode === 'dropped') return room.bombInfo.pos; // retrieve it — don't strand the objective
    return siteGoal(room.map, this.targetSite(room, p, tick));
  }

  /** Post-plant: CTs converge on the bomb, Ts guard wherever it was planted (not their assigned site). */
  private postPlantGoal(room: Room, p: PlayerConn): Vec2 | null {
    const bombPos = room.bombInfo.pos;
    if (p.team === 'CT') return bombPos;
    return this.isHoldingBomb(room, p.pos, bombPos) ? null : bombPos;
  }

  /** The assigned site, unless a CT has fresh word from a teammate of enemies at the other one. */
  private targetSite(room: Room, p: PlayerConn, tick: number): 'A' | 'B' {
    const intel = room.botIntel;
    if (p.team === 'CT' && intel && tick - intel.tick < INTEL_TTL_TICKS) return intel.site; // rotate on a teammate's sighting
    return this.assignedSite;
  }

  /** Near the bomb with a clear view of it and out of any fire: stop and hold instead of standing on it. */
  private isHoldingBomb(room: Room, pos: Vec2, bombPos: Vec2): boolean {
    if (dist(pos, bombPos) > T_GUARD_RADIUS) return false;
    if (room.fireInfo.zones.some((z) => dist(pos, z.pos) < z.radius)) return false; // keep a goal so the path avoids fire
    return hasLineOfSight(pos, bombPos, room.map, [], T_GUARD_RADIUS + TILE_SIZE); // walled off: path around
  }

  private findVisibleEnemy(room: Room, p: PlayerConn): PlayerConn | null {
    let best: PlayerConn | null = null;
    let bestDist = Infinity;
    for (const other of room.players.values()) {
      if (other.team === p.team || !other.alive) continue;
      const d = dist(p.pos, other.pos);
      if (d > VISION_RANGE || d >= bestDist) continue;
      if (!hasLineOfSight(p.pos, other.pos, room.map, room.smokeOccluders, VISION_RANGE)) continue;
      bestDist = d;
      best = other;
    }
    return best;
  }

  private ensurePath(room: Room, pos: Vec2, goal: Vec2, tick: number): void {
    const map = room.map;
    const fire = room.fireInfo;
    const goalChanged = !this.goal || dist(this.goal, goal) > TILE_SIZE;
    const stale = this.pathIndex >= this.path.length;
    const fireChanged = fire.version !== this.fireVersionSeen;
    if (goalChanged || fireChanged || (stale && tick - this.lastRepathTick > REPATH_COOLDOWN)) {
      this.goal = goal;
      this.fireVersionSeen = fire.version;
      const blocked = fireBlocked(map, fire.zones, goal);
      this.path = smoothPath(map, pos, findPath(map, pos, goal, blocked), blocked);
      this.pathIndex = 0;
      this.lastRepathTick = tick;
    }
  }

  private currentWaypoint(pos: Vec2): Vec2 | null {
    while (this.pathIndex < this.path.length && dist(this.path[this.pathIndex], pos) < WAYPOINT_RADIUS) {
      this.pathIndex++;
    }
    return this.pathIndex < this.path.length ? this.path[this.pathIndex] : null;
  }
}
