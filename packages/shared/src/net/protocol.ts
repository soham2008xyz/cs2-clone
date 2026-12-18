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
  pv?: number; // client's PROTOCOL_VERSION; absent from clients older than the field, which speak version 1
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
  // x, y only to Ts and to CTs who can see the bomb; everyone gets the site
  | { e: 'planted'; s?: BombSite; x?: number; y?: number }
  | { e: 'defused' }
  | { e: 'exploded'; x: number; y: number }
  | { e: 'swap' } // side swap (halftime / OT half)
  | { e: 'match_end'; winner: TeamId }
  | { e: 'nade_throw'; kind: string; x: number; y: number }
  // h = heard, not seen: x, y are coarse (sound only, draw nothing)
  | { e: 'he_pop'; x: number; y: number; h?: 1 }
  | { e: 'flash_pop'; x: number; y: number; h?: 1 }
  | { e: 'smoke_pop'; x: number; y: number; h?: 1 }
  | { e: 'molotov_ignite'; x: number; y: number; h?: 1 };

export type BombSite = 'A' | 'B';

export type MatchPhase = 'waiting' | 'freeze' | 'live' | 'planted' | 'round_end' | 'match_end';

export interface MatchSnap {
  ph: MatchPhase;
  end: number; // ticks until the phase ends (bomb timer while planted, rounded up to whole seconds)
  rn: number; // round number (1-based)
  st: number; // score of current T side
  sct: number; // score of current CT side
  bomb?: [number, number, 0 | 1]; // x, y, 0 = dropped, 1 = planted (only where the recipient may know it)
  bs?: BombSite; // site of the planted bomb, sent to everyone
  bc?: [number, number]; // coarse spot of a planted bomb the recipient has not seen: where its beep comes from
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

const isIntIn = (v: unknown, min: number, max = Number.POSITIVE_INFINITY): v is number =>
  Number.isInteger(v) && (v as number) >= min && (v as number) <= max;
const isButtons = (v: unknown): v is number => isIntIn(v, 0) && (v & ~BTN_MASK) === 0;
const isDifficulty = (v: unknown): v is NonNullable<FillBotsMsg['difficulty']> => typeof v === 'string' && DIFFICULTIES.has(v);

/** A check for each optional field a message may carry. */
// eslint-disable-next-line no-unused-vars -- a parameter name in a function type is never 'used'
type OptionalChecks = Record<string, (v: unknown) => boolean>;

/**
 * Copies each optional field of `v` that is present onto `msg`. Returns null
 * if any present field fails its check, so a message is all good or dropped.
 */
function withOptional<M extends ClientMsg>(msg: M, v: Record<string, unknown>, checks: OptionalChecks): M | null {
  // Reads only the keys in `checks`, so extra fields in a message cost nothing.
  const picked: [string, unknown][] = [];
  for (const [key, ok] of Object.entries(checks)) {
    const field: unknown = Object.getOwnPropertyDescriptor(v, key)?.value;
    if (field === undefined) continue;
    if (!ok(field)) return null;
    picked.push([key, field]);
  }
  return Object.assign(msg, Object.fromEntries(picked));
}

const INPUT_OPTIONAL: OptionalChecks = { w: (v) => isIntIn(v, 1, 4), k: isNum, sp: (v) => isIntIn(v, 0) };
const JOIN_OPTIONAL: OptionalChecks = { team: isTeam, rt: (v) => isStr(v, MAX_RESUME_TOKEN_LEN), pv: (v) => isIntIn(v, 0) };
const FILL_BOTS_OPTIONAL: OptionalChecks = { perTeam: isNum, difficulty: isDifficulty };

function validateInput(v: Record<string, unknown>): InputMsg | null {
  if (!isNum(v.s) || !isNum(v.a) || !isButtons(v.b)) return null;
  return withOptional<InputMsg>({ t: 'i', s: v.s, b: v.b, a: v.a }, v, INPUT_OPTIONAL);
}

function validateJoin(v: Record<string, unknown>): JoinMsg | null {
  if (!isStr(v.name, MAX_NAME_LEN)) return null;
  return withOptional<JoinMsg>({ t: 'join', name: v.name }, v, JOIN_OPTIONAL);
}

const validateFillBots = (v: Record<string, unknown>): FillBotsMsg | null => withOptional<FillBotsMsg>({ t: 'bots' }, v, FILL_BOTS_OPTIONAL);

/** One validator per client message type, keyed by its `t`. */
// eslint-disable-next-line no-unused-vars -- a parameter name in a function type is never 'used'
const VALIDATORS = new Map<string, (v: Record<string, unknown>) => ClientMsg | null>([
  ['join', validateJoin],
  ['i', validateInput],
  ['buy', (v) => (isStr(v.item, MAX_ITEM_LEN) ? { t: 'buy', item: v.item } : null)],
  ['bots', validateFillBots],
  ['team', (v) => (isTeam(v.team) ? { t: 'team', team: v.team } : null)],
  ['chat', (v) => (isStr(v.text, MAX_CHAT_LEN) ? { t: 'chat', text: v.text } : null)],
  ['ping', (v) => (isNum(v.t0) ? { t: 'ping', t0: v.t0 } : null)],
]);

/**
 * Check a decoded value against the `ClientMsg` shape. Returns a copy holding
 * only the known fields, or null when the type or range of any field is wrong.
 */
export function validateClientMsg(v: unknown): ClientMsg | null {
  if (!isObj(v) || typeof v.t !== 'string') return null;
  return VALIDATORS.get(v.t)?.(v) ?? null;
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
/** A field check, shaped like `optNum`. */
type Check = typeof optNum;

/** Array of at least `slots.length` entries, each passing the check in its slot. */
const isTuple = (v: unknown, slots: readonly Check[]): boolean =>
  Array.isArray(v) && v.length >= slots.length && slots.every((ok, i) => ok(v.at(i)));

/** Absent, or an array whose every entry passes `ok`. One pass, no copies. */
const optArrayOf = (v: unknown, ok: Check): boolean => v === undefined || (Array.isArray(v) && v.every(ok));

const PLAYER_SNAP: readonly Check[] = [isNum, isNum, isNum, isNum, isNum, isNum, isAnyStr]; // id x y aim hp flags weapon
const KIND_AT: readonly Check[] = [isNum, isAnyStr, isNum, isNum]; // GroundItem and NadeSnap: id kind x y
const ZONE_SNAP: readonly Check[] = [isNum, isAnyStr, isNum, isNum, isNum, isNum];
const BOMB: readonly Check[] = [isNum, isNum, isNum];

const isPlayerSnap: Check = (v) => isTuple(v, PLAYER_SNAP);
const isKindAt: Check = (v) => isTuple(v, KIND_AT);
const isZoneSnap: Check = (v) => isTuple(v, ZONE_SNAP);
const isEvent: Check = (v) => isObj(v) && isAnyStr(v.e);

function isMatchSnap(v: unknown): boolean {
  if (!isObj(v)) return false;
  if (!isAnyStr(v.ph) || !isNum(v.end) || !isNum(v.rn) || !isNum(v.st) || !isNum(v.sct)) return false;
  return (v.bomb === undefined || isTuple(v.bomb, BOMB)) && optNum(v.prog);
}

const hasSelfNumbers = (v: Record<string, unknown>): boolean =>
  [v.ammo, v.reserve, v.armor, v.money, v.slot, v.reload].every(isNum);

const hasSelfOptionals = (v: Record<string, unknown>): boolean =>
  optStr(v.pw) && optStr(v.sw) && optNum(v.cd) && optNum(v.blind) && optArrayOf(v.nades, isAnyStr);

const isSelfState: Check = (v) => isObj(v) && isAnyStr(v.weapon) && hasSelfNumbers(v) && hasSelfOptionals(v);

const hasSnapshotLists = (v: Record<string, unknown>): boolean =>
  optArrayOf(v.g, isKindAt) && optArrayOf(v.n, isKindAt) && optArrayOf(v.z, isZoneSnap) && optArrayOf(v.ev, isEvent);

const isSnapshot = (v: Record<string, unknown>): boolean =>
  isNum(v.k) &&
  isNum(v.a) &&
  Array.isArray(v.p) &&
  v.p.every(isPlayerSnap) &&
  (v.m === undefined || isMatchSnap(v.m)) &&
  (v.me === undefined || isSelfState(v.me)) &&
  hasSnapshotLists(v);

const isRosterEntry: Check = (v) => isObj(v) && isNum(v.id) && isAnyStr(v.name) && isTeam(v.team) && isNum(v.k) && isNum(v.d);

const isWelcome = (v: Record<string, unknown>): boolean =>
  isNum(v.id) && isAnyStr(v.map) && isNum(v.tick) && optNum(v.pv) && optStr(v.rt);
const isRoster = (v: Record<string, unknown>): boolean => Array.isArray(v.players) && v.players.every(isRosterEntry);
const isChat = (v: Record<string, unknown>): boolean =>
  isAnyStr(v.from) && isAnyStr(v.text) && (v.team === null || isTeam(v.team));

function isServerShape(v: Record<string, unknown>): boolean {
  switch (v.t) {
    case 's':
      return isSnapshot(v);
    case 'welcome':
      return isWelcome(v);
    case 'roster':
      return isRoster(v);
    case 'chat':
      return isChat(v);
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
