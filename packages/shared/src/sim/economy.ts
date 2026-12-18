import {
  LOSS_BONUS,
  MAX_MONEY,
  PLANT_LOSS_BONUS,
  REWARD_WIN_DEFUSE,
  REWARD_WIN_ELIMINATION,
  REWARD_WIN_EXPLODE,
  REWARD_WIN_TIME,
  START_MONEY,
} from '../constants.js';
import type { TeamId } from '../map/types.js';

export type RoundEndReason = 'elimination_t' | 'elimination_ct' | 'bomb_exploded' | 'bomb_defused' | 'time';

export const winnerOf = (reason: RoundEndReason): TeamId =>
  reason === 'elimination_t' || reason === 'bomb_exploded' ? 'T' : 'CT';

export const winReward = (reason: RoundEndReason): number => {
  switch (reason) {
    case 'bomb_exploded':
      return REWARD_WIN_EXPLODE;
    case 'bomb_defused':
      return REWARD_WIN_DEFUSE;
    case 'time':
      return REWARD_WIN_TIME;
    default:
      return REWARD_WIN_ELIMINATION;
  }
};

/** CS2 loss bonus for a team currently on `streak` consecutive losses (1-based). */
export const lossBonus = (streak: number): number =>
  LOSS_BONUS[Math.max(0, Math.min(LOSS_BONUS.length - 1, streak - 1))];

/**
 * Starting money for a player who joins after warmup: the average of their teammates'
 * money, never below START_MONEY (nor above MAX_MONEY). Empty team: START_MONEY.
 */
export const lateJoinMoney = (teammateMoney: readonly number[]): number => {
  if (teammateMoney.length === 0) return START_MONEY;
  const avg = teammateMoney.reduce((sum, m) => sum + m, 0) / teammateMoney.length;
  return clampMoney(Math.max(START_MONEY, Math.round(avg)));
};

export const clampMoney = (m: number): number => Number.isFinite(m) ? Math.max(0, Math.min(MAX_MONEY, m)) : 0;

export interface LossStreaks {
  T: number;
  CT: number;
}

/**
 * End-of-round payouts. Returns per-team money deltas and updated streaks.
 * CS2 behavior: the winner's streak counter decrements rather than resetting,
 * and the loser's counter is capped at the top of the ladder (`LOSS_BONUS.length`),
 * so each win after a long losing run lowers the next loss bonus.
 *
 * Unlike CS2, which starts each half at one loss, halves here start at 0, so a
 * pistol-round loss pays $1400 rather than $1900. `startRound` resets streaks at
 * halftime and at each overtime half, matching the fresh economy there.
 */
export function roundPayout(
  reason: RoundEndReason,
  streaks: LossStreaks,
  bombWasPlanted: boolean,
): { winner: TeamId; winnerMoney: number; loserMoney: number; streaks: LossStreaks } {
  const winner = winnerOf(reason);
  const lost = (n: number): number => Math.min(LOSS_BONUS.length, n + 1);
  const won = (n: number): number => Math.max(0, n - 1);
  const newStreaks: LossStreaks = winner === 'T'
    ? { T: won(streaks.T), CT: lost(streaks.CT) }
    : { T: lost(streaks.T), CT: won(streaks.CT) };

  let loserMoney = lossBonus(winner === 'T' ? newStreaks.CT : newStreaks.T);
  if (winner === 'CT' && bombWasPlanted) loserMoney += PLANT_LOSS_BONUS;

  return { winner, winnerMoney: winReward(reason), loserMoney, streaks: newStreaks };
}
