import { describe, expect, it } from 'vitest';
import { lateJoinMoney, roundPayout, type LossStreaks } from '../src/sim/economy.js';
import { LOSS_BONUS, MAX_MONEY, START_MONEY } from '../src/constants.js';

describe('loss-bonus streak cap (#139)', () => {
  it('caps the counter at the top of the ladder, so wins after a long losing run lower the next bonus', () => {
    let s: LossStreaks = { T: 0, CT: 0 };
    for (let i = 0; i < 9; i++) s = roundPayout('elimination_ct', s, false).streaks;
    expect(s.T).toBe(LOSS_BONUS.length);
    for (let i = 0; i < 3; i++) s = roundPayout('elimination_t', s, false).streaks;
    expect(s.T).toBe(2);
    const r = roundPayout('elimination_ct', s, false);
    expect(r.streaks.T).toBe(3);
    expect(r.loserMoney).toBe(2400);
  });

  it('never lets either streak leave 0..LOSS_BONUS.length', () => {
    const reasons = ['elimination_ct', 'elimination_t', 'bomb_exploded', 'bomb_defused', 'time'] as const;
    let s: LossStreaks = { T: 0, CT: 0 };
    let seed = 7;
    for (let i = 0; i < 500; i++) {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      // Long one-sided runs, then random rounds.
      const reason = i < 200 ? (i < 100 ? 'elimination_ct' : 'elimination_t') : reasons[seed % reasons.length];
      s = roundPayout(reason, s, seed % 2 === 0).streaks;
      for (const team of ['T', 'CT'] as const) {
        expect(s[team]).toBeGreaterThanOrEqual(0);
        expect(s[team]).toBeLessThanOrEqual(LOSS_BONUS.length);
      }
    }
  });
});

describe('lateJoinMoney (#152)', () => {
  it('gives the teammates\' average money', () => {
    expect(lateJoinMoney([4000, 6000])).toBe(5000);
  });
  it('never goes below START_MONEY', () => {
    expect(lateJoinMoney([0, 100])).toBe(START_MONEY);
  });
  it('gives START_MONEY to the first player on a team', () => {
    expect(lateJoinMoney([])).toBe(START_MONEY);
  });
  it('never goes above MAX_MONEY', () => {
    expect(lateJoinMoney([MAX_MONEY, MAX_MONEY])).toBe(MAX_MONEY);
  });
});
