import { describe, expect, it } from 'vitest';
import { decideBotBuys } from '../../src/bots/buy.js';

describe('decideBotBuys', () => {
  it('a rich T buys a rifle, armor, and the utility bots throw (never a kit)', () => {
    const wishlist = decideBotBuys(5000, 'T', false);
    expect(wishlist[0]).toBe('ak47');
    expect(wishlist).toEqual(expect.arrayContaining(['kevlar', 'helmet', 'smoke', 'flash']));
    expect(wishlist).not.toContain('kit');
  });

  it('a rich CT without a kit buys a rifle and a kit', () => {
    const wishlist = decideBotBuys(5000, 'CT', false);
    expect(wishlist[0]).toBe('m4a4');
    expect(wishlist).toContain('kit');
  });

  it('never buys a molotov, incendiary or HE, which bots do not throw', () => {
    for (const team of ['T', 'CT'] as const) {
      const wishlist = decideBotBuys(16000, team, false);
      expect(wishlist).not.toContain('molotov');
      expect(wishlist).not.toContain('incendiary');
      expect(wishlist).not.toContain('he');
    }
  });

  it.each([
    ['T', 'ak47'],
    ['CT', 'm4a4'],
    ['T', 'm4a4'], // a picked-up enemy rifle counts too
  ] as const)('a %s bot already holding a %s buys no weapon', (team, held) => {
    const wishlist = decideBotBuys(16000, team, false, held);
    expect(wishlist).not.toContain('ak47');
    expect(wishlist).not.toContain('m4a4');
    expect(wishlist).not.toContain('mac10');
    expect(wishlist).not.toContain('mp9');
    expect(wishlist).not.toContain('deagle');
    expect(wishlist[0]).toBe('kevlar');
  });

  it('upgrades a held smg to a rifle when it can afford one', () => {
    expect(decideBotBuys(5000, 'T', false, 'mac10')[0]).toBe('ak47');
  });

  it('keeps a held smg rather than buying another smg', () => {
    expect(decideBotBuys(1500, 'T', false, 'mac10')[0]).toBe('kevlar');
  });

  it('a CT who already owns a kit does not rebuy one', () => {
    const wishlist = decideBotBuys(5000, 'CT', true);
    expect(wishlist).not.toContain('kit');
  });

  it('falls back to an smg when a rifle is unaffordable', () => {
    const wishlist = decideBotBuys(1500, 'T', false); // mac10 (1050) affordable, ak47 (2700) is not
    expect(wishlist[0]).toBe('mac10');
  });

  it('falls back to a deagle when neither rifle nor smg is affordable', () => {
    const wishlist = decideBotBuys(700, 'T', false); // below mac10 (1050), exactly deagle's price
    expect(wishlist[0]).toBe('deagle');
  });

  it('buys no weapon at all when too poor even for a deagle', () => {
    const wishlist = decideBotBuys(100, 'T', false);
    expect(wishlist[0]).toBe('kevlar'); // first item is armor, not a weapon id
  });
});
