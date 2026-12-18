import { describe, expect, it } from 'vitest';
import { canHoldSlot, dropLoadoutWeapon, getWeapon, throwLoadoutGrenade, loadoutFromSelf, loadoutMobility, switchLoadoutSlot, type Loadout } from '../src/index.js';

const rifleAndPistol: Loadout = { slot: 1, primary: 'ak47', secondary: 'glock', nades: 0 };

describe('canHoldSlot', () => {
  it('needs a gun for slots 1 and 2, a grenade for slot 4, and always allows the knife', () => {
    expect(canHoldSlot(rifleAndPistol, 1)).toBe(true);
    expect(canHoldSlot(rifleAndPistol, 2)).toBe(true);
    expect(canHoldSlot(rifleAndPistol, 3)).toBe(true);
    expect(canHoldSlot(rifleAndPistol, 4)).toBe(false);
    expect(canHoldSlot({ slot: 3, nades: 1 }, 1)).toBe(false);
    expect(canHoldSlot({ slot: 3, nades: 1 }, 2)).toBe(false);
    expect(canHoldSlot({ slot: 3, nades: 1 }, 4)).toBe(true);
    expect(canHoldSlot(rifleAndPistol, 0)).toBe(false);
    expect(canHoldSlot(rifleAndPistol, 5)).toBe(false);
  });
});

describe('switchLoadoutSlot', () => {
  it('moves to a slot it can hold and ignores one it cannot', () => {
    expect(switchLoadoutSlot(rifleAndPistol, 3).slot).toBe(3);
    expect(switchLoadoutSlot(rifleAndPistol, 4).slot).toBe(1);
    expect(switchLoadoutSlot(rifleAndPistol, undefined).slot).toBe(1);
  });
});

describe('loadoutMobility', () => {
  it('uses the gun in the active slot, and knife speed for knife and grenades', () => {
    expect(loadoutMobility(rifleAndPistol)).toBe(getWeapon('ak47').mobility);
    expect(loadoutMobility({ ...rifleAndPistol, slot: 2 })).toBe(getWeapon('glock').mobility);
    expect(loadoutMobility({ ...rifleAndPistol, slot: 3 })).toBe(getWeapon('knife').mobility);
    expect(loadoutMobility({ slot: 4, nades: 1 })).toBe(getWeapon('knife').mobility);
  });
});

describe('loadoutFromSelf', () => {
  it('reads the slot, guns and grenade count from SelfState', () => {
    const l = loadoutFromSelf({ ammo: 30, reserve: 90, armor: 0, money: 0, slot: 1, weapon: 'ak47', reload: 0, pw: 'ak47', sw: 'glock', nades: ['flash'] });
    expect(l).toEqual({ slot: 1, primary: 'ak47', secondary: 'glock', nades: 1 });
  });
});

describe('dropLoadoutWeapon', () => {
  it('drops the held gun and falls back to primary, then secondary, then knife', () => {
    expect(dropLoadoutWeapon(rifleAndPistol)).toEqual({ slot: 2, secondary: 'glock', nades: 0 });
    expect(dropLoadoutWeapon({ ...rifleAndPistol, slot: 2 })).toEqual({ slot: 1, primary: 'ak47', nades: 0 });
    expect(dropLoadoutWeapon({ slot: 2, secondary: 'glock', nades: 0 })).toEqual({ slot: 3, nades: 0 });
  });

  it('leaves the knife and grenades in hand', () => {
    expect(dropLoadoutWeapon({ ...rifleAndPistol, slot: 3 })).toEqual({ ...rifleAndPistol, slot: 3 });
    expect(dropLoadoutWeapon({ ...rifleAndPistol, slot: 4, nades: 1 })).toEqual({ ...rifleAndPistol, slot: 4, nades: 1 });
  });
});

describe('throwLoadoutGrenade', () => {
  it('uses up a grenade and keeps slot 4 while grenades remain', () => {
    expect(throwLoadoutGrenade({ slot: 4, primary: 'ak47', nades: 2 })).toEqual({ slot: 4, primary: 'ak47', nades: 1 });
  });

  it('after the last grenade, goes back to the primary, else the secondary, else the knife', () => {
    expect(throwLoadoutGrenade({ slot: 4, primary: 'ak47', secondary: 'glock', nades: 1 })).toEqual({ slot: 1, primary: 'ak47', secondary: 'glock', nades: 0 });
    expect(throwLoadoutGrenade({ slot: 4, secondary: 'glock', nades: 1 })).toEqual({ slot: 2, secondary: 'glock', nades: 0 });
    expect(throwLoadoutGrenade({ slot: 4, nades: 1 })).toEqual({ slot: 3, nades: 0 });
  });

  it('does nothing outside slot 4 or with no grenades', () => {
    expect(throwLoadoutGrenade(rifleAndPistol)).toBe(rifleAndPistol);
    expect(throwLoadoutGrenade({ slot: 4, nades: 0 })).toEqual({ slot: 4, nades: 0 });
  });
});
