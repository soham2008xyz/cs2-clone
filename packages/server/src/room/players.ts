import { randomUUID } from 'node:crypto';
import type { WebSocket } from 'ws';
import {
  DEFAULT_PISTOL,
  encode,
  getWeapon,
  MAX_HP,
  MAX_PLAYERS_PER_ROOM,
  START_MONEY,
  type TeamId,
  type Vec2,
} from '@cs2d/shared';
import { BotController, type BotDifficulty } from '../bots/bot.js';
import type { Room } from '../room.js';
import { assignBomb, dropBomb } from './bomb.js';
import { broadcastRoster } from './snapshots.js';
import { MAX_MOVE_CREDIT, RoomFullError, sec, type PlayerConn } from './types.js';

// ── players: join / leave / reconnect ───────────────────────────────────────

export function teamPlayers(room: Room, team: TeamId): PlayerConn[] {
  return [...room.players.values()].filter((p) => p.team === team);
}

export function aliveCount(room: Room, team: TeamId): number {
  return teamPlayers(room, team).filter((p) => p.alive).length;
}

/** Most players (humans + bots) one side may hold. */
export const TEAM_CAP = MAX_PLAYERS_PER_ROOM / 2;

const other = (team: TeamId): TeamId => (team === 'T' ? 'CT' : 'T');

interface TeamCount {
  all: number;
  humans: number;
}

/**
 * Players per side. Slots held for a resume count toward `all` but not `humans`:
 * the person rejoining without a token is often the one who left that slot.
 */
function teamCounts(room: Room, exclude?: PlayerConn): Record<TeamId, TeamCount> {
  const c: Record<TeamId, TeamCount> = { T: { all: 0, humans: 0 }, CT: { all: 0, humans: 0 } };
  for (const p of room.players.values()) {
    if (p === exclude) continue;
    c[p.team].all++;
    if (!room.bots.has(p.id) && p.disconnectedAtTick === undefined) c[p.team].humans++;
  }
  return c;
}

/**
 * Auto pick: a side below TEAM_CAP, then the one with fewer humans (humansFirst) or fewer
 * players overall, then the other count, then T.
 */
function autoTeam(c: Record<TeamId, TeamCount>, humansFirst: boolean): TeamId {
  const tOpen = c.T.all < TEAM_CAP;
  const ctOpen = c.CT.all < TEAM_CAP;
  if (tOpen !== ctOpen) return tOpen ? 'T' : 'CT';
  const [a, b]: (keyof TeamCount)[] = humansFirst ? ['humans', 'all'] : ['all', 'humans'];
  if (c.T[a] !== c.CT[a]) return c.T[a] < c.CT[a] ? 'T' : 'CT';
  return c.T[b] <= c.CT[b] ? 'T' : 'CT';
}

/**
 * The team a joiner gets. A request is granted while its side is below TEAM_CAP and, for a
 * human (`balance`), while it leaves the sides' humans at most one apart; otherwise auto.
 */
function pickTeam(room: Room, requested: TeamId | undefined, balance: boolean): TeamId {
  const c = teamCounts(room);
  if (requested === 'T' || requested === 'CT') {
    const fits = c[requested].all < TEAM_CAP;
    const fair = !balance || c[requested].humans <= c[other(requested)].humans;
    if (fits && fair) return requested;
  }
  return autoTeam(c, balance);
}

/** Late joiners start with their team's average money, never below START_MONEY. */
function joinMoney(room: Room, team: TeamId): number {
  if (room.phase === 'waiting') return START_MONEY;
  const mates = teamPlayers(room, team);
  if (mates.length === 0) return START_MONEY;
  const avg = mates.reduce((sum, p) => sum + p.money, 0) / mates.length;
  return Math.max(START_MONEY, Math.round(avg));
}

export function spawnPos(room: Room, team: TeamId, index: number): Vec2 {
  const spawns = team === 'T' ? room.map.spawns.T : room.map.spawns.CT;
  return { ...spawns[index % spawns.length] };
}

/** Assigns the team's default pistol; leaves any held primary untouched. */
export function givePistolLoadout(p: PlayerConn): void {
  const pistol = getWeapon(DEFAULT_PISTOL[p.team]);
  p.secondary = { id: pistol.id, ammo: pistol.magazine, reserve: pistol.reserve };
  p.activeSlot = 2;
}

/**
 * The bot a joining human replaces: from the requested team if it has one, else the
 * larger team; dead bots first. Mid-round it never picks a team's last living player,
 * since the joiner waits dead and that would end the round by elimination.
 */
export function botToReplace(room: Room, requestedTeam?: TeamId): PlayerConn | null {
  const midRound = room.phase === 'live' || room.phase === 'planted';
  const bots = [...room.players.values()].filter(
    (p) => room.bots.has(p.id) && (!midRound || !p.alive || aliveCount(room, p.team) > 1),
  );
  const onTeam = (team: TeamId) => bots.filter((b) => b.team === team);
  const larger: TeamId = teamPlayers(room, 'T').length >= teamPlayers(room, 'CT').length ? 'T' : 'CT';
  let pool = requestedTeam === 'T' || requestedTeam === 'CT' ? onTeam(requestedTeam) : [];
  if (pool.length === 0) pool = onTeam(larger);
  if (pool.length === 0) pool = bots;
  if (pool.length === 0) return null;
  return pool.find((b) => !b.alive) ?? pool[0];
}

export function addHuman(room: Room, ws: WebSocket | null, name: string, requestedTeam?: TeamId): PlayerConn {
  if (!room.isFull) return addPlayer(room, ws, name, requestedTeam, true);
  // both sides sit at TEAM_CAP: weigh only the human balance, then take a bot's seat
  const c = teamCounts(room);
  const wanted =
    (requestedTeam === 'T' || requestedTeam === 'CT') && c[requestedTeam].humans <= c[other(requestedTeam)].humans
      ? requestedTeam
      : autoTeam(c, true);
  const victim = botToReplace(room, wanted);
  if (!victim) throw new RoomFullError();
  removePlayer(room, victim.id); // drops the bomb if the bot had it
  return addPlayer(room, ws, name, victim.team);
}

/**
 * Seats a player. A side never goes past TEAM_CAP; with `balance` (human joins) a request that
 * would put the sides' humans more than one apart falls back to auto.
 */
export function addPlayer(
  room: Room,
  ws: WebSocket | null,
  name: string,
  requestedTeam?: TeamId,
  balance = false,
): PlayerConn {
  if (room.isFull) throw new RoomFullError();
  if (ws) room.hadHuman = true;
  const team = pickTeam(room, requestedTeam, balance);
  const player: PlayerConn = {
    id: room.nextId++,
    ws,
    name: name.slice(0, 24) || 'Player',
    team,
    pos: { x: 0, y: 0 },
    aim: 0,
    hp: MAX_HP,
    armor: 0,
    money: joinMoney(room, team),
    alive: true,
    hasBomb: false,
    hasKit: false,
    hasHelmet: false,
    primary: null,
    secondary: null,
    nades: [],
    activeSlot: 2,
    reloadEndTick: 0,
    nextShotTick: 0,
    bloom: 0,
    buttons: 0,
    prevButtons: 0,
    lastSeq: 0,
    inputQueue: [],
    moveCredit: MAX_MOVE_CREDIT,
    respawnTick: 0,
    actionStartTick: 0,
    blindUntilTick: 0,
    kills: 0,
    deaths: 0,
  };
  if (ws) player.resumeToken = randomUUID();
  givePistolLoadout(player);
  const teamCount = [...room.players.values()].filter((q) => q.team === team).length;
  player.pos = spawnPos(room, team, teamCount);
  room.players.set(player.id, player);
  sendWelcome(room, player);
  broadcastRoster(room);

  // mid-round joiners wait dead until next round (except warmup)
  if (room.phase !== 'waiting' && room.phase !== 'freeze') {
    player.alive = false;
  }
  return player;
}

/** Returns the departing player's team, or null if unknown (typed on Room.removePlayer). */
export function removePlayer(room: Room, id: number) {
  const p = room.players.get(id);
  if (p?.hasBomb) dropBomb(room, p);
  room.players.delete(id);
  room.bots.delete(id);
  room.visibility.forget(id);
  broadcastRoster(room);
  return p?.team ?? null;
}

function sendWelcome(room: Room, p: PlayerConn): void {
  p.ws?.send(encode({ t: 'welcome', id: p.id, map: room.map.def.name, tick: room.tick, rt: p.resumeToken }));
}

export function disconnectPlayer(room: Room, id: number, ws: WebSocket | null): void {
  const p = room.players.get(id);
  if (!p) return;
  if (p.ws !== ws || p.disconnectedAtTick !== undefined) return;
  if (room.afkKicked.has(p)) {
    removePlayer(room, id);
    room.onSlotExpired?.(p.team); // backfill now instead of after the grace window
    return;
  }
  if (room.phase === 'waiting' || room.bots.has(id) || !p.resumeToken) {
    removePlayer(room, id);
    return;
  }
  if (p.hasBomb) dropBomb(room, p);
  p.ws = null;
  p.disconnectedAtTick = room.tick;
  p.alive = false;
  p.actionStartTick = 0;
  p.inputQueue = [];
  p.buttons = 0;
  p.prevButtons = 0;
  broadcastRoster(room);
}

export function resumePlayer(room: Room, ws: WebSocket, token: string): PlayerConn | null {
  const p = token ? [...room.players.values()].find((q) => q.resumeToken === token) : undefined;
  if (!p) return null;
  if (p.ws && p.ws !== ws) p.ws.close(4001, 'resumed elsewhere');
  p.ws = ws;
  p.disconnectedAtTick = undefined;
  p.lastSeq = 0; // the new connection numbers its inputs from scratch
  p.inputQueue = []; // the old socket's queued inputs would push lastSeq back up and lock the new client out
  p.buttons = 0;
  p.prevButtons = 0;
  if (room.phase === 'freeze') {
    p.alive = true; // already at spawn with this round's loadout
    if (p.team === 'T' && room.bomb.mode === 'none') assignBomb(room); // every T was away when the round started
  }
  sendWelcome(room, p);
  broadcastRoster(room);
  return p;
}

/** Drop held slots whose grace window ran out. */
export function expireDisconnected(room: Room): void {
  const graceTicks = sec(room.times.reconnectGrace);
  for (const p of room.players.values()) {
    if (p.disconnectedAtTick === undefined || room.tick - p.disconnectedAtTick < graceTicks) continue;
    removePlayer(room, p.id);
    room.onSlotExpired?.(p.team);
  }
}

/** True while some team has nobody connected (all its slots are held for a resume). */
export function teamAwaitingReconnect(room: Room): boolean {
  return (['T', 'CT'] as const).some((team) => {
    const members = teamPlayers(room, team);
    return members.length > 0 && members.every((p) => p.disconnectedAtTick !== undefined);
  });
}

export function setTeam(room: Room, id: number, team: TeamId): void {
  if (team !== 'T' && team !== 'CT') return;
  const p = room.players.get(id);
  if (!p || p.team === team || room.phase !== 'waiting') return;
  const c = teamCounts(room, p);
  if (c[team].all >= TEAM_CAP) return;
  // after the move: humans on `team` = c[team].humans + 1, on the other side = c[other].humans
  if (!room.bots.has(id) && c[team].humans + 1 - c[other(team)].humans > 1) return;
  p.team = team;
  const teamCount = teamPlayers(room, team).length - 1;
  p.pos = spawnPos(room, team, Math.max(0, teamCount));
  p.primary = null; // switching sides resets the loadout
  givePistolLoadout(p);
  broadcastRoster(room);
}

export function addBot(room: Room, team?: TeamId, difficulty: BotDifficulty = 'normal'): PlayerConn {
  const p = addPlayer(room, null, `Bot_${room.nextBotName++}`, team);
  room.bots.set(p.id, new BotController(p.id, difficulty));
  return p;
}

export function fillBots(room: Room, perTeam: number, difficulty: BotDifficulty = 'normal'): void {
  for (const team of ['T', 'CT'] as const) {
    while (teamPlayers(room, team).length < perTeam && !room.isFull) addBot(room, team, difficulty);
  }
}
