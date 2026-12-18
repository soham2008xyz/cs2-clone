import {
  clampMoney,
  isOvertimeHalfStart,
  isPistolRound,
  isSideSwap,
  matchWinner,
  MAX_HP,
  OT_MONEY,
  roundPayout,
  START_MONEY,
  TICK_RATE,
  type RoundEndReason,
  type TeamId,
} from '@cs2d/shared';
import type { Room } from '../room.js';
import { countAfkRound } from './afk.js';
import { assignBomb, explodeBomb } from './bomb.js';
import { aliveCount, givePistolLoadout, removePlayer, spawnPos, teamPlayers } from './players.js';
import { broadcastRoster } from './snapshots.js';
import { sec, type PlayerConn } from './types.js';

const MATCH_END_TICKS = 15 * TICK_RATE;

// ── round lifecycle ─────────────────────────────────────────────────────────

/** End-of-round payout for one player. CS2: losers alive when time expires (saving) receive no loss bonus. */
function roundIncome(p: PlayerConn, winner: TeamId, reason: RoundEndReason, winnerMoney: number, loserMoney: number): number {
  if (p.team === winner) return winnerMoney;
  const saving = reason === 'time' && p.alive;
  return saving ? 0 : loserMoney;
}

export function startMatch(room: Room): void {
  room.score = { T: 0, CT: 0 };
  room.streaks = { T: 0, CT: 0 };
  room.roundNumber = 0;
  for (const p of room.players.values()) {
    p.money = START_MONEY;
    p.kills = 0;
    p.deaths = 0;
    p.armor = 0;
    p.hasHelmet = false;
    p.hasKit = false;
    p.primary = null;
  }
  startRound(room);
}

export function startRound(room: Room): void {
  room.roundNumber++;

  if (isSideSwap(room.roundNumber)) swapSides(room);

  const freshEconomy = isPistolRound(room.roundNumber) || isOvertimeHalfStart(room.roundNumber);
  const otMoney = isOvertimeHalfStart(room.roundNumber);
  if (freshEconomy) room.streaks = { T: 0, CT: 0 }; // loss bonus resets at halftime / OT halves (CS2)

  clearRoundWorld(room);
  room.visibility.clear();

  const byTeam: Record<TeamId, number> = { T: 0, CT: 0 };
  for (const p of room.players.values()) {
    respawnForRound(room, p, byTeam[p.team]++, freshEconomy, otMoney);
  }

  assignBomb(room);

  room.phase = 'freeze';
  room.phaseEndTick = room.tick + sec(room.times.freeze);
  room.emit({ e: 'round_start', rn: room.roundNumber });
  broadcastRoster(room);
}

function swapSides(room: Room): void {
  for (const p of room.players.values()) {
    p.team = p.team === 'T' ? 'CT' : 'T';
  }
  const { T, CT } = room.score;
  room.score = { T: CT, CT: T };
  const s = room.streaks;
  room.streaks = { T: s.CT, CT: s.T };
  room.emit({ e: 'swap' });
  broadcastRoster(room);
}

/** Wipe per-round world state: ground items, utility, intel, bomb. */
function clearRoundWorld(room: Room): void {
  room.groundItems.clear();
  room.activeNades.clear();
  room.smokes.clear();
  room.fires.clear();
  room.fireVersion++;
  room.botIntel = null;
  room.bomb = { mode: 'none', pos: { x: 0, y: 0 }, carrierId: 0, explodeTick: 0 };
  room.bombWasPlanted = false;
  room.known.clear(); // the bomb and every zone are gone
}

/** Reset one player for a new round: spawn, vitals, and loadout per economy / survival. */
function respawnForRound(room: Room, p: PlayerConn, spawnIndex: number, freshEconomy: boolean, otMoney: boolean): void {
  const survived = p.alive;
  p.alive = true;
  p.hp = MAX_HP;
  p.hasBomb = false;
  p.bloom = 0;
  p.reloadEndTick = 0;
  p.actionStartTick = 0;
  p.respawnTick = 0;
  p.blindUntilTick = 0;
  p.pos = spawnPos(room, p.team, spawnIndex);
  if (freshEconomy) {
    p.money = otMoney ? OT_MONEY : START_MONEY;
    p.armor = 0;
    p.hasHelmet = false;
    p.hasKit = false;
    p.primary = null;
    p.nades = [];
    givePistolLoadout(p);
  } else if (!survived) {
    p.primary = null;
    p.nades = [];
    p.armor = 0; // gear does not survive death (CS2)
    p.hasHelmet = false;
    p.hasKit = false;
    givePistolLoadout(p);
  } else {
    // survivors keep weapons; make sure the pistol matches the (possibly swapped) side
    if (!p.secondary) givePistolLoadout(p);
    p.activeSlot = p.primary ? 1 : 2;
  }
  if (p.team === 'T') p.hasKit = false;
  if (p.disconnectedAtTick !== undefined) p.alive = false; // held slot: no body in the world until they resume
}

export function endRound(room: Room, reason: RoundEndReason): void {
  const { winner, winnerMoney, loserMoney, streaks } = roundPayout(reason, room.streaks, room.bombWasPlanted);
  room.streaks = streaks;
  if (winner === 'T') room.score.T++;
  else room.score.CT++;

  for (const p of room.players.values()) {
    p.money = clampMoney(p.money + roundIncome(p, winner, reason, winnerMoney, loserMoney));
    p.actionStartTick = 0;
  }

  room.emit({ e: 'round_end', winner, reason });
  countAfkRound(room);
  room.phase = 'round_end';
  room.phaseEndTick = room.tick + sec(room.times.roundEnd);
  broadcastRoster(room);
}

export function afterRoundEnd(room: Room): void {
  const winner = matchWinner(room.score);
  if (winner) {
    room.emit({ e: 'match_end', winner });
    room.phase = 'match_end';
    room.phaseEndTick = room.tick + MATCH_END_TICKS;
    return;
  }
  startRound(room);
}

/** Back to warmup with a clean slate: everything `startMatch` clears, plus the round world and held slots. */
export function resetToWarmup(room: Room): void {
  room.phase = 'waiting';
  room.roundNumber = 0;
  room.score = { T: 0, CT: 0 };
  room.streaks = { T: 0, CT: 0 };
  clearRoundWorld(room); // also bumps fireVersion so bots repath
  for (const p of room.players.values()) {
    if (p.disconnectedAtTick !== undefined) removePlayer(room, p.id); // warmup holds no slots
    else room.visibility.forget(p.id);
  }
  const byTeam: Record<TeamId, number> = { T: 0, CT: 0 };
  for (const p of room.players.values()) {
    p.alive = true;
    p.hp = MAX_HP;
    p.hasBomb = false;
    p.money = START_MONEY;
    p.kills = 0;
    p.deaths = 0;
    p.armor = 0;
    p.hasHelmet = false;
    p.hasKit = false;
    p.primary = null;
    p.reloadEndTick = 0;
    p.actionStartTick = 0;
    p.respawnTick = 0;
    p.nades = [];
    p.blindUntilTick = 0;
    givePistolLoadout(p);
    p.pos = spawnPos(room, p.team, byTeam[p.team]++);
  }
  broadcastRoster(room);
}

export function checkWinConditions(room: Room): void {
  const reason = roundOverReason(room);
  if (reason === 'bomb_exploded') explodeBomb(room); // damages players, then ends the round
  else if (reason) endRound(room, reason);
}

/** Why the round is over this tick (a RoundEndReason), or null while it goes on. */
function roundOverReason(room: Room) {
  if (room.phase === 'live') {
    if (wipedOut(room, 'T')) return 'elimination_ct';
    if (wipedOut(room, 'CT')) return 'elimination_t';
    return room.tick >= room.phaseEndTick ? 'time' : null;
  }
  if (room.phase === 'planted') {
    // Ts dying does NOT end the round — the bomb must be resolved
    if (wipedOut(room, 'CT')) return 'elimination_t';
    return room.tick >= room.bomb.explodeTick ? 'bomb_exploded' : null;
  }
  return null;
}

/** The team has players and none of them is alive. */
function wipedOut(room: Room, team: TeamId): boolean {
  return teamPlayers(room, team).length > 0 && aliveCount(room, team) === 0;
}
