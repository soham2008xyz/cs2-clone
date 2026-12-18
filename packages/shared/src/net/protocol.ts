import type { TeamId } from '../map/types.js';

// ── Input button bitmask ─────────────────────────────────────────────────────
export const BTN = {
  UP: 1,
  DOWN: 2,
  LEFT: 4,
  RIGHT: 8,
  WALK: 16,
  ATTACK: 32,
  RELOAD: 64,
  USE: 128, // plant / defuse / pick up
  DROP: 256,
} as const;

export interface InputMsg {
  t: 'i';
  s: number; // seq
  b: number; // BTN bitmask
  a: number; // aim angle (radians)
  w?: number; // switch to slot (1=primary 2=secondary 3=knife 4=grenade cycle)
  k?: number; // latest server tick the client has seen (drives lag compensation)
  sp?: number; // dead players: id of the teammate being spectated (the server sends only that view)
}

export interface JoinMsg {
  t: 'join';
  name: string;
  team?: TeamId; // omit = auto-balance
  rt?: string; // resume token from an earlier `welcome`: reclaims that slot if it is still held
}

export interface BuyMsg {
  t: 'buy';
  item: string; // weapon id or 'kevlar' | 'helmet' | 'kit' | grenade id
}

export interface FillBotsMsg {
  t: 'bots';
  perTeam?: number; // total players per team, humans + bots (default 5)
  difficulty?: 'easy' | 'normal' | 'hard';
}

export interface TeamSwitchMsg {
  t: 'team';
  team: TeamId;
}

export interface ChatMsg {
  t: 'chat';
  text: string;
}

export interface PingMsg {
  t: 'ping';
  t0: number;
}

export type ClientMsg = JoinMsg | InputMsg | BuyMsg | FillBotsMsg | TeamSwitchMsg | ChatMsg | PingMsg;

// ── Server → client ──────────────────────────────────────────────────────────

/** Per-player snapshot tuple: [id, x, y, aim, hp, flags, weaponId] */
export type PlayerSnap = [number, number, number, number, number, number, string];

export const PFLAG = {
  ALIVE: 1,
  WALKING: 2, // reserved for footstep audio
  PLANTING: 4,
  DEFUSING: 8,
  HAS_BOMB: 16,
  RELOADING: 32,
} as const;

/** Private fields for the receiving client's own player. */
export interface SelfState {
  ammo: number;
  reserve: number;
  armor: number;
  money: number;
  slot: number; // 1 primary, 2 secondary, 3 knife, 4 grenade
  weapon: string;
  pw?: string; // primary weapon id, if carried (client predicts slot switches from it)
  sw?: string; // secondary weapon id, if carried
  cd?: number; // ticks, from the next one, before the held weapon can fire or throw (draw delay, throw cooldown)
  reload: number; // ticks until reload completes (0 = not reloading)
  bomb?: 1; // carrying the bomb
  kit?: 1; // has defuse kit
  helm?: 1; // wearing a helmet (armor absorbs more)
  buy?: 1; // buying currently allowed
  nades?: string[]; // owned grenade ids, throw order
  blind?: number; // ticks of blindness remaining
}

export type GameEvent =
  | { e: 'shot'; id: number; x: number; y: number; tx: number; ty: number; w: string }
  | { e: 'hit'; id: number; target: number; d: number } // shooter feedback
  | { e: 'hurt'; d: number; from: number } // victim feedback (only sent to victim)
  | { e: 'kill'; k: number; v: number; w: string }
  | { e: 'round_start'; rn: number }
  | { e: 'round_end'; winner: TeamId; reason: string }
  | { e: 'planted'; x: number; y: number }
  | { e: 'defused' }
  | { e: 'exploded'; x: number; y: number }
  | { e: 'swap' } // side swap (halftime / OT half)
  | { e: 'match_end'; winner: TeamId }
  | { e: 'nade_throw'; kind: string; x: number; y: number }
  | { e: 'he_pop'; x: number; y: number }
  | { e: 'flash_pop'; x: number; y: number }
  | { e: 'smoke_pop'; x: number; y: number }
  | { e: 'molotov_ignite'; x: number; y: number };

export type MatchPhase = 'waiting' | 'freeze' | 'live' | 'planted' | 'round_end' | 'match_end';

export interface MatchSnap {
  ph: MatchPhase;
  end: number; // ticks until the phase ends (bomb timer while planted)
  rn: number; // round number (1-based)
  st: number; // score of current T side
  sct: number; // score of current CT side
  bomb?: [number, number, 0 | 1]; // x, y, 0 = dropped, 1 = planted
  prog?: number; // own plant/defuse progress 0..1
  bt?: 1; // buy time: freeze or the buy window after it (the buy zone still applies)
}

/** Dropped weapon on the ground: [itemId, weaponId, x, y] */
export type GroundItem = [number, string, number, number];

/** In-flight grenade: [id, kind, x, y] */
export type NadeSnap = [number, string, number, number];

/** Active effect zone (smoke cloud or fire patch): [id, kind, x, y, radius, ticksLeft] */
export type ZoneSnap = [number, 'smoke' | 'fire', number, number, number, number];

export interface SnapshotMsg {
  t: 's';
  k: number; // server tick
  a: number; // last processed input seq for the receiving client
  p: PlayerSnap[];
  m?: MatchSnap;
  g?: GroundItem[];
  n?: NadeSnap[];
  z?: ZoneSnap[];
  me?: SelfState;
  ev?: GameEvent[];
}

export interface RosterEntry {
  id: number;
  name: string;
  team: TeamId;
  k: number; // kills
  d: number; // deaths
  bot?: 1;
  dc?: 1; // dropped: slot held for the reconnect grace window
}

/**
 * Wire protocol version, sent in `welcome`. Bump it on any change an older
 * client can't handle (renamed fields, new required data); a client built
 * for another version leaves and asks the player to reload.
 */
export const PROTOCOL_VERSION = 1;

export interface WelcomeMsg {
  t: 'welcome';
  id: number;
  map: string;
  tick: number;
  pv?: number; // PROTOCOL_VERSION; absent from servers older than the field, which speak version 1
  rt?: string; // resume token: send it back as `join.rt` after a drop to reclaim this slot (same id, team, money, K/D)
}

export interface RosterMsg {
  t: 'roster';
  players: RosterEntry[];
}

export interface ChatBroadcastMsg {
  t: 'chat';
  from: string;
  team: TeamId | null; // null = server/system message
  text: string;
}

export interface PongMsg {
  t: 'pong';
  t0: number;
}

export type ServerMsg = WelcomeMsg | RosterMsg | SnapshotMsg | ChatBroadcastMsg | PongMsg;

export const encode = (msg: ClientMsg | ServerMsg): string => JSON.stringify(msg);
export const decode = <T>(raw: string): T => JSON.parse(raw) as T;

// ── Untrusted client input ───────────────────────────────────────────────────

export const MAX_NAME_LEN = 64;
export const MAX_RESUME_TOKEN_LEN = 64;
export const MAX_CHAT_LEN = 1000;
export const MAX_ITEM_LEN = 32;
const BTN_MASK = Object.values(BTN).reduce((a, b) => a | b, 0);
const DIFFICULTIES = new Set(['easy', 'normal', 'hard']);

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isStr = (v: unknown, max: number): v is string => typeof v === 'string' && v.length <= max;
const isTeam = (v: unknown): v is TeamId => v === 'T' || v === 'CT';

/**
 * Check a decoded value against the `ClientMsg` shape. Returns a copy holding
 * only the known fields, or null when the type or range of any field is wrong.
 */
export function validateClientMsg(v: unknown): ClientMsg | null {
  if (!isObj(v)) return null;
  switch (v.t) {
    case 'join':
      return validateJoin(v);
    case 'i':
      return validateInput(v);
    case 'buy':
      return isStr(v.item, MAX_ITEM_LEN) ? { t: 'buy', item: v.item } : null;
    case 'bots':
      return validateFillBots(v);
    case 'team':
      return isTeam(v.team) ? { t: 'team', team: v.team } : null;
    case 'chat':
      return isStr(v.text, MAX_CHAT_LEN) ? { t: 'chat', text: v.text } : null;
    case 'ping':
      return isNum(v.t0) ? { t: 'ping', t0: v.t0 } : null;
    default:
      return null;
  }
}

const isIntIn = (v: unknown, min: number, max = Number.POSITIVE_INFINITY): v is number =>
  Number.isInteger(v) && (v as number) >= min && (v as number) <= max;

function validateInput(v: Record<string, unknown>): InputMsg | null {
  if (!isNum(v.s) || !isNum(v.a)) return null;
  if (!Number.isInteger(v.b) || (v.b as number) < 0 || ((v.b as number) & ~BTN_MASK) !== 0) return null;
  if (v.w !== undefined && !isIntIn(v.w, 1, 4)) return null;
  if (v.k !== undefined && !isNum(v.k)) return null;
  if (v.sp !== undefined && !isIntIn(v.sp, 0)) return null;
  const msg: InputMsg = { t: 'i', s: v.s, b: v.b as number, a: v.a };
  if (v.w !== undefined) msg.w = v.w as number;
  if (v.k !== undefined) msg.k = v.k as number;
  if (v.sp !== undefined) msg.sp = v.sp as number;
  return msg;
}

function validateJoin(v: Record<string, unknown>): JoinMsg | null {
  if (!isStr(v.name, MAX_NAME_LEN) || (v.team !== undefined && !isTeam(v.team))) return null;
  if (v.rt !== undefined && !isStr(v.rt, MAX_RESUME_TOKEN_LEN)) return null;
  const msg: JoinMsg = { t: 'join', name: v.name };
  if (v.team !== undefined) msg.team = v.team;
  if (v.rt !== undefined) msg.rt = v.rt;
  return msg;
}

function validateFillBots(v: Record<string, unknown>): FillBotsMsg | null {
  if (v.perTeam !== undefined && !isNum(v.perTeam)) return null;
  if (v.difficulty !== undefined && (typeof v.difficulty !== 'string' || !DIFFICULTIES.has(v.difficulty))) return null;
  const msg: FillBotsMsg = { t: 'bots' };
  if (v.perTeam !== undefined) msg.perTeam = v.perTeam as number;
  if (v.difficulty !== undefined) msg.difficulty = v.difficulty as FillBotsMsg['difficulty'];
  return msg;
}

/** Parse and validate a raw client frame. Returns null for bad JSON or a bad shape. */
export function parseClientMsg(raw: string): ClientMsg | null {
  try {
    return validateClientMsg(JSON.parse(raw));
  } catch {
    return null;
  }
}

// ── Untrusted server messages (client side) ──────────────────────────────────

const isAnyStr = (v: unknown): v is string => typeof v === 'string';
const optNum = (v: unknown): boolean => v === undefined || isNum(v);
const optStr = (v: unknown): boolean => v === undefined || isAnyStr(v);

/** Tuple of at least `kinds.length` entries; 'n' slots hold finite numbers, 's' slots strings. */
function isTuple(v: unknown, kinds: string): boolean {
  if (!Array.isArray(v) || v.length < kinds.length) return false;
  for (let i = 0; i < kinds.length; i++) {
    if (kinds[i] === 'n' ? !isNum(v[i]) : !isAnyStr(v[i])) return false;
  }
  return true;
}

/** Absent, or an array whose every entry passes `ok`. One pass, no copies. */
function optArrayOf(v: unknown, ok: (item: unknown) => boolean): boolean {
  if (v === undefined) return true;
  if (!Array.isArray(v)) return false;
  for (const item of v) if (!ok(item)) return false;
  return true;
}

const PLAYER_SNAP = 'nnnnnns';
const GROUND_ITEM = 'nsnn';
const NADE_SNAP = 'nsnn';
const ZONE_SNAP = 'nsnnnn';

const isPlayerSnap = (v: unknown): boolean => isTuple(v, PLAYER_SNAP);
const isGroundItem = (v: unknown): boolean => isTuple(v, GROUND_ITEM);
const isNadeSnap = (v: unknown): boolean => isTuple(v, NADE_SNAP);
const isZoneSnap = (v: unknown): boolean => isTuple(v, ZONE_SNAP);
const isEvent = (v: unknown): boolean => isObj(v) && isAnyStr(v.e);

function isMatchSnap(v: unknown): boolean {
  if (!isObj(v)) return false;
  if (!isAnyStr(v.ph) || !isNum(v.end) || !isNum(v.rn) || !isNum(v.st) || !isNum(v.sct)) return false;
  return (v.bomb === undefined || isTuple(v.bomb, 'nnn')) && optNum(v.prog);
}

function isSelfState(v: unknown): boolean {
  if (!isObj(v)) return false;
  if (!isNum(v.ammo) || !isNum(v.reserve) || !isNum(v.armor) || !isNum(v.money)) return false;
  if (!isNum(v.slot) || !isNum(v.reload) || !isAnyStr(v.weapon)) return false;
  return optStr(v.pw) && optStr(v.sw) && optNum(v.cd) && optNum(v.blind) && optArrayOf(v.nades, isAnyStr);
}

function isSnapshot(v: Record<string, unknown>): boolean {
  if (!isNum(v.k) || !isNum(v.a) || !Array.isArray(v.p)) return false;
  if (!optArrayOf(v.p, isPlayerSnap)) return false;
  if (v.m !== undefined && !isMatchSnap(v.m)) return false;
  if (!optArrayOf(v.g, isGroundItem) || !optArrayOf(v.n, isNadeSnap) || !optArrayOf(v.z, isZoneSnap)) return false;
  if (v.me !== undefined && !isSelfState(v.me)) return false;
  return optArrayOf(v.ev, isEvent);
}

const isRosterEntry = (v: unknown): boolean =>
  isObj(v) && isNum(v.id) && isAnyStr(v.name) && isTeam(v.team) && isNum(v.k) && isNum(v.d);

function isServerShape(v: Record<string, unknown>): boolean {
  switch (v.t) {
    case 's':
      return isSnapshot(v);
    case 'welcome':
      return isNum(v.id) && isAnyStr(v.map) && isNum(v.tick) && optNum(v.pv) && optStr(v.rt);
    case 'roster':
      return Array.isArray(v.players) && optArrayOf(v.players, isRosterEntry);
    case 'chat':
      return isAnyStr(v.from) && isAnyStr(v.text) && (v.team === null || isTeam(v.team));
    case 'pong':
      return isNum(v.t0);
    default:
      return false;
  }
}

/**
 * Check a decoded server frame against the `ServerMsg` shape: the type of
 * every field the client reads. Returns the value itself (no copy: snapshots
 * arrive at 30Hz), or null when a field has the wrong type or `t` is unknown.
 * Unknown extra fields pass through.
 */
export function validateServerMsg(v: unknown): ServerMsg | null {
  return isObj(v) && isServerShape(v) ? (v as unknown as ServerMsg) : null;
}
