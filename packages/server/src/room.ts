import { randomInt } from 'node:crypto';
import type { WebSocket } from 'ws';
import { SendBackpressure, type SendBufferLimits } from './wsGuards.js';
import {
  BTN,
  buttonsToMove,
  dist,
  encode,
  getMap,
  MAX_HP,
  MAX_PLAYERS_PER_ROOM,
  MOLOTOV_RADIUS,
  mulberry32,
  SNAPSHOT_RATE,
  stepMovement,
  TICK_DT,
  TICK_RATE,
  type CompiledMap,
  type GameEvent,
  type InputMsg,
  type LossStreaks,
  type MatchPhase,
  type Occluder,
  type PlayerSnap,
  type TeamId,
  type Vec2,
  type WeaponDef,
} from '@cs2d/shared';
import type { BotController, BotDifficulty } from './bots/bot.js';
import { LagCompensator } from './lagcomp.js';
import { KnownSet, VisibilityMemory } from './visibility.js';
import { FixedStepLoop, systemClock, type TickClock } from './tickLoop.js';
import { markAfkCandidates, noteActivity } from './room/afk.js';
import { bombPickupCheck, updatePlantDefuse } from './room/bomb.js';
import { buyingAllowed, handleBuy } from './room/buy.js';
import { finishReload, onKill, startReload, switchSlot, tryFire } from './room/combat.js';
import { smokeRadius, throwGrenade, updateGrenades } from './room/grenades.js';
import { dropActiveWeapon, groundPickupCheck } from './room/items.js';
import * as players from './room/players.js';
import { afterRoundEnd, checkWinConditions, resetToWarmup, startMatch, startRound } from './room/rounds.js';
import { broadcastRoster, broadcastSnapshot } from './room/snapshots.js';
import {
  activeWeapon,
  DEFAULT_TIMINGS,
  MAX_MOVE_CREDIT,
  sec,
  type ActiveNade,
  type BombState,
  type FireZone,
  type GroundWeapon,
  type PlayerConn,
  type EventSight,
  type QueuedEvent,
  type RoomTimings,
  type SmokeZone,
} from './room/types.js';

export { AFK_CLOSE_CODE } from './room/afk.js';
export { activeWeapon, RoomFullError, slotOf, type PlayerConn, type RoomTimings, type WeaponSlot } from './room/types.js';

const SNAPSHOT_EVERY = Math.round(TICK_RATE / SNAPSHOT_RATE);
const NO_SEND_LIMITS: SendBufferLimits = { maxBytes: 0, kickMs: 0 };
/** Inputs kept per player; sized to hold a full client catch-up burst (250 ms of frames). */
const MAX_QUEUED_INPUTS = 16;
/** Sub-pixel displacement below this counts as standing still (plant/defuse). */
const MOVE_EPSILON = 0.01;

/**
 * A second seed from the first (murmur3 finalizer). mulberry32 steps its state by a
 * fixed constant, so seeds a small multiple of that apart would share a sequence;
 * hashing keeps the spread stream apart from the event stream.
 */
function deriveSeed(seed: number): number {
  let h = (seed ^ 0x9e3779b9) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return (h ^ (h >>> 16)) >>> 0;
}

/**
 * One match. Room owns the state and the tick (`step` and the phase machine below);
 * each area's rules live in `room/*.ts` and work on this state.
 */
export class Room {
  readonly map: CompiledMap;
  readonly players = new Map<number, PlayerConn>();
  tick = 0;

  phase: MatchPhase = 'waiting';
  phaseEndTick = 0;
  roundNumber = 0;
  score: Record<TeamId, number> = { T: 0, CT: 0 };

  // ── internal state ────────────────────────────────────────────────────────
  // Not private so the room/*.ts modules can work on it. It is not public API:
  // bots and app code go through the methods and getters below (bots via handleInput only).

  streaks: LossStreaks = { T: 0, CT: 0 };
  bomb: BombState = { mode: 'none', pos: { x: 0, y: 0 }, carrierId: 0, explodeTick: 0 };
  bombWasPlanted = false;
  liveStartTick = 0;
  readonly groundItems = new Map<number, GroundWeapon>();
  nextItemId = 1;
  readonly activeNades = new Map<number, ActiveNade>();
  readonly smokes = new Map<number, SmokeZone>();
  readonly fires = new Map<number, FireZone>();
  fireVersion = 0;
  nextNadeId = 1;
  nextZoneId = 1;
  readonly bots = new Map<number, BotController>();
  nextBotName = 1;

  nextId = 1;
  private readonly loop: FixedStepLoop;
  /** Game-event draws: bomb carrier, warmup respawn points. */
  readonly rng: () => number;
  /** Bullet spread only, so game events do not shift the spread sequence. */
  readonly spreadRng: () => number;
  readonly lagComp = new LagCompensator();
  events: QueuedEvent[] = [];
  readonly visibility = new VisibilityMemory<PlayerSnap>();
  /** Planted bomb and zones each recipient has seen: once known, kept until the round resets. */
  readonly known = new KnownSet();

  readonly backpressure: SendBackpressure;
  /** Events from snapshots skipped for a slow reader, replayed with its next snapshot. */
  readonly heldEvents = new WeakMap<PlayerConn, QueuedEvent[]>();

  /** Full idle live rounds before a human is kicked (0 = off). */
  readonly afkRounds: number;
  /** Per human: idle live rounds in a row, and whether the current live round still counts as idle. */
  readonly afk = new WeakMap<PlayerConn, { rounds: number; idleThisRound: boolean }>();
  /** Humans closed as AFK: their close frees the slot at once, with no reconnect window. */
  readonly afkKicked = new WeakSet<PlayerConn>();

  readonly times: RoomTimings;
  /** Called with the team when a held slot's grace window runs out (bot backfill hooks in here). */
  // eslint-disable-next-line no-unused-vars -- `team` names a parameter in a function type, not a variable
  onSlotExpired: ((team: TeamId) => void) | null = null;

  /** Set once any human (non-bot) player has joined; never cleared. */
  hadHuman = false;

  /** CT-bot shared info: last site the bomb carrier was spotted heading toward. */
  botIntel: { site: 'A' | 'B'; tick: number } | null = null;

  constructor(
    mapName: string,
    timings: Partial<RoomTimings> = {},
    clock: TickClock = systemClock,
    sendLimits: SendBufferLimits = NO_SEND_LIMITS,
    afkRounds = 0,
    /** Fixes both random streams (tests). Omitted: a fresh random seed per room. */
    seed: number = randomInt(2 ** 32),
  ) {
    this.rng = mulberry32(seed);
    this.spreadRng = mulberry32(deriveSeed(seed));
    this.map = getMap(mapName);
    this.times = { ...DEFAULT_TIMINGS, ...timings };
    this.backpressure = new SendBackpressure(sendLimits);
    this.afkRounds = afkRounds;
    this.loop = new FixedStepLoop(() => {
      this.step();
    }, clock);
  }

  /** Runs `step()` at TICK_RATE on a fixed timestep (see tickLoop.ts). Idempotent. */
  start(): void {
    this.loop.start();
  }

  stop(): void {
    this.loop.stop();
  }

  // ── players (room/players.ts) ─────────────────────────────────────────────

  /** True when humans + bots fill the room. */
  get isFull(): boolean {
    return this.players.size >= MAX_PLAYERS_PER_ROOM;
  }

  get botCount(): number {
    return this.bots.size;
  }

  /** True while a human can still get in: a free slot, or a bot to give one up. */
  get hasHumanSlot(): boolean {
    return !this.isFull || players.botToReplace(this) !== null;
  }

  /**
   * Seats a human, replacing a bot (see botToReplace) when only bots fill the room.
   * The human takes the replaced bot's team. Throws RoomFullError when no human slot is left.
   */
  addHuman(ws: WebSocket | null, name: string, requestedTeam?: TeamId): PlayerConn {
    return players.addHuman(this, ws, name, requestedTeam);
  }

  /** Throws RoomFullError at the cap; callers on the wire check `isFull` first and close with 4003. */
  addPlayer(ws: WebSocket | null, name: string, requestedTeam?: TeamId): PlayerConn {
    return players.addPlayer(this, ws, name, requestedTeam);
  }

  /** Returns the departing player's team (for bot-backfill decisions), or null if unknown. */
  removePlayer(id: number): TeamId | null {
    return players.removePlayer(this, id);
  }

  /**
   * Socket closed. Mid-match a human keeps their slot (dead for the round) for
   * `reconnectGrace` seconds; in warmup, or for a bot, the slot goes at once.
   * `ws` must be the socket that closed, so a stale close after a resume is a no-op.
   */
  disconnectPlayer(id: number, ws: WebSocket | null): void {
    players.disconnectPlayer(this, id, ws);
  }

  /** Reclaim a held (or still-connected) slot by its resume token. Returns null for an unknown token. */
  resumePlayer(ws: WebSocket, token: string): PlayerConn | null {
    return players.resumePlayer(this, ws, token);
  }

  /** Pre-match team switch only — avoids mid-round economy/loadout weirdness. */
  setTeam(id: number, team: TeamId): void {
    players.setTeam(this, id, team);
  }

  addBot(team?: TeamId, difficulty: BotDifficulty = 'normal'): PlayerConn {
    return players.addBot(this, team, difficulty);
  }

  /** Fills both teams up to `perTeam` total players (humans + bots), adding bots only. */
  fillBots(perTeam: number, difficulty: BotDifficulty = 'normal'): void {
    players.fillBots(this, perTeam, difficulty);
  }

  broadcastChat(from: string, team: TeamId | null, text: string): void {
    const trimmed = text.slice(0, 240).trim();
    if (!trimmed) return;
    for (const p of this.players.values()) {
      p.ws?.send(encode({ t: 'chat', from, team, text: trimmed }));
    }
  }

  broadcastRoster(): void {
    broadcastRoster(this);
  }

  // ── public read surface for bot AI ────────────────────────────────────────

  get bombInfo(): { pos: Vec2; mode: BombState['mode'] } {
    return { pos: this.bomb.pos, mode: this.bomb.mode };
  }

  get smokeOccluders(): Occluder[] {
    return [...this.smokes.values()].map((s) => ({ pos: s.pos, radius: smokeRadius(this, s) }));
  }

  /** Active fire patches + a version counter so bots know when to repath around them. */
  get fireInfo(): { version: number; zones: Array<{ pos: Vec2; radius: number }> } {
    return {
      version: this.fireVersion,
      zones: [...this.fires.values()].map((f) => ({ pos: f.pos, radius: MOLOTOV_RADIUS })),
    };
  }

  /** Whether `id` may buy right now (alive, in a buyzone, within the buy window). */
  canBuy(id: number): boolean {
    const p = this.players.get(id);
    return !!p && buyingAllowed(this, p);
  }

  // ── input ─────────────────────────────────────────────────────────────────

  handleInput(id: number, msg: InputMsg): void {
    const p = this.players.get(id);
    if (!p) return;
    if (msg.s <= p.lastSeq) return;
    if (p.inputQueue.length >= MAX_QUEUED_INPUTS) p.inputQueue.shift();
    p.inputQueue.push(msg);
  }

  handleBuy(id: number, item: string): void {
    handleBuy(this, id, item);
  }

  /**
   * Queue an event. `to` limits it to one player; `src` marks it as revealing that player's position;
   * `sight` limits a positional world event to recipients who can see it (others get `sight.hidden`).
   */
  emit(ev: GameEvent, to?: number, src?: number, sight?: EventSight): void {
    this.events.push({ ev, to, src, sight });
  }

  // Thin entry points into room/rounds.ts and room/combat.ts, kept on Room for tests.
  startRound(): void {
    startRound(this);
  }

  afterRoundEnd(): void {
    afterRoundEnd(this);
  }

  onKill(killer: PlayerConn, victim: PlayerConn, weapon: WeaponDef): void {
    onKill(this, killer, victim, weapon);
  }

  // ── main loop ────────────────────────────────────────────────────────────

  private step(): void {
    this.tick++;

    this.advancePhase();
    players.expireDisconnected(this);
    this.guardAbandonedMatch();

    const canMove = this.phase !== 'freeze';

    for (const bot of this.bots.values()) bot.think(this, this.tick);

    for (const p of this.players.values()) this.updatePlayer(p, canMove);

    updateGrenades(this);
    bombPickupCheck(this);
    groundPickupCheck(this);
    checkWinConditions(this);

    this.lagComp.record(this.tick, this.players.values());
    if (this.tick % SNAPSHOT_EVERY === 0) broadcastSnapshot(this);
  }

  /** Phase transitions driven by time (and, in warmup, by both teams being present). */
  private advancePhase(): void {
    if (this.phase === 'waiting') {
      if (this.bothTeamsPresent()) startMatch(this);
      return;
    }
    if (this.tick < this.phaseEndTick) return; // live and planted end through checkWinConditions
    if (this.phase === 'freeze') {
      if (!players.teamAwaitingReconnect(this)) this.goLive();
    } else if (this.phase === 'round_end') {
      this.afterRoundEnd();
    } else if (this.phase === 'match_end') {
      resetToWarmup(this);
    }
  }

  private bothTeamsPresent(): boolean {
    return players.teamPlayers(this, 'T').length > 0 && players.teamPlayers(this, 'CT').length > 0;
  }

  private goLive(): void {
    this.phase = 'live';
    this.liveStartTick = this.tick;
    markAfkCandidates(this);
    this.phaseEndTick = this.tick + sec(this.times.round);
  }

  private guardAbandonedMatch(): void {
    if (this.phase === 'waiting' || this.phase === 'match_end') return;
    if (players.teamPlayers(this, 'T').length === 0 || players.teamPlayers(this, 'CT').length === 0) {
      resetToWarmup(this);
    }
  }

  private updatePlayer(p: PlayerConn, canMove: boolean): void {
    if (this.warmupRespawnDue(p)) this.warmupRespawn(p);

    if (p.reloadEndTick > 0 && this.tick >= p.reloadEndTick) {
      p.reloadEndTick = 0;
      finishReload(p);
    }

    this.applyQueuedInputs(p, canMove);

    if (p.hasBomb) this.bomb.pos = p.pos;

    const w = activeWeapon(p);
    if (w.spreadDecay > 0) p.bloom = Math.max(0, p.bloom - w.spreadDecay * TICK_DT);
  }

  /** Warmup only: a dead player whose respawn timer ran out. */
  private warmupRespawnDue(p: PlayerConn): boolean {
    return this.phase === 'waiting' && !p.alive && p.respawnTick > 0 && this.tick >= p.respawnTick;
  }

  private applyQueuedInputs(p: PlayerConn, canMove: boolean): void {
    const queue = p.inputQueue;
    p.inputQueue = [];
    // No banking while movement is off (freeze, dead), or a client could stockpile a burst for the thaw.
    p.moveCredit = canMove && p.alive ? Math.min(MAX_MOVE_CREDIT, p.moveCredit + 1) : 0;
    for (const input of queue) {
      // Out of credit: aim, buttons and acks still apply, but the input moves nobody.
      const mayMove = p.moveCredit >= 1;
      if (mayMove) p.moveCredit--;
      this.applyInput(p, input, canMove && mayMove);
    }
  }

  private warmupRespawn(p: PlayerConn): void {
    p.alive = true;
    p.hp = MAX_HP;
    p.bloom = 0;
    p.respawnTick = 0;
    p.blindUntilTick = 0;
    p.armor = 0;
    p.reloadEndTick = 0;
    p.actionStartTick = 0;
    p.nextShotTick = 0;
    p.pos = players.spawnPos(this, p.team, Math.floor(this.rng() * 10));
    p.primary = null; // warmup respawn = fresh pistol loadout
    players.givePistolLoadout(p);
  }

  private applyInput(p: PlayerConn, input: InputMsg, canMove: boolean): void {
    p.lastSeq = input.s;
    if (input.k !== undefined) p.lastSeenTick = input.k;
    p.spectateId = Number.isInteger(input.sp) ? input.sp : undefined;
    if (!Number.isFinite(input.a)) input.a = p.aim; // reject NaN/Infinity aim (would poison grenade velocity / shot tracing)
    noteActivity(this, p, input);
    p.aim = input.a;
    if (p.alive) this.applyAliveInput(p, input, canMove);
    p.prevButtons = input.b;
    p.buttons = input.b;
  }

  private applyAliveInput(p: PlayerConn, input: InputMsg, canMove: boolean): void {
    if (input.w) switchSlot(this, p, input.w);
    if (input.b & BTN.RELOAD) startReload(this, p);
    if ((input.b & BTN.DROP) !== 0 && (p.prevButtons & BTN.DROP) === 0) dropActiveWeapon(this, p);
    const before = p.pos;
    if (canMove) {
      p.pos = stepMovement(p.pos, buttonsToMove(input.b), activeWeapon(p).mobility, this.map, TICK_DT);
    }
    const moved = dist(before, p.pos) > MOVE_EPSILON;
    if (input.b & BTN.ATTACK) {
      if (p.activeSlot === 4) throwGrenade(this, p, input);
      else tryFire(this, p, input);
    }
    updatePlantDefuse(this, p, input, moved);
  }
}
