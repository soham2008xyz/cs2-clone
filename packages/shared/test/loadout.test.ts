import { describe, expect, it } from 'vitest';
import { canHoldSlot, DRAW_DELAY_TICKS, dropLoadoutWeapon, fireIntervalTicks, fireLoadoutWeapon, WEAPONS, getWeapon, THROW_COOLDOWN_TICKS, throwLoadoutGrenade, tickLoadout, loadoutFromSelf, loadoutMobility, switchLoadoutSlot, type Loadout } from '../src/index.js';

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

describe('loadoutMobility — unknown weapon', () => {
  it('moves at knife speed with a gun this build does not know, instead of throwing', () => {
    expect(loadoutMobility({ slot: 1, primary: 'railgun', nades: 0 })).toBe(getWeapon('knife').mobility);
  });

  it('does not mistake an inherited property name for a weapon', () => {
    expect(loadoutMobility({ slot: 1, primary: 'constructor', nades: 0 })).toBe(getWeapon('knife').mobility);
  });

  it('moves at knife speed when a malformed snapshot hands it a non-string id', () => {
    const bad = { toString: null } as unknown as string;
    expect(loadoutMobility({ slot: 1, primary: bad, nades: 0 })).toBe(getWeapon('knife').mobility);
    expect(loadoutMobility({ slot: 2, secondary: 7 as unknown as string, nades: 0 })).toBe(getWeapon('knife').mobility);
  });
});

describe('loadoutFromSelf', () => {
  it('reads the slot, guns and grenade count from SelfState', () => {
    const l = loadoutFromSelf({ ammo: 30, reserve: 90, armor: 0, money: 0, slot: 1, weapon: 'ak47', reload: 0, pw: 'ak47', sw: 'glock', nades: ['flash'] });
    expect(l).toEqual({ slot: 1, primary: 'ak47', secondary: 'glock', nades: 1, cd: 0 });
  });
});

describe('dropLoadoutWeapon', () => {
  it('drops the held gun and falls back to primary, then secondary, then knife', () => {
    const cd = DRAW_DELAY_TICKS; // the new weapon has to be drawn
    expect(dropLoadoutWeapon(rifleAndPistol)).toEqual({ slot: 2, secondary: 'glock', nades: 0, cd });
    expect(dropLoadoutWeapon({ ...rifleAndPistol, slot: 2 })).toEqual({ slot: 1, primary: 'ak47', nades: 0, cd });
    expect(dropLoadoutWeapon({ slot: 2, secondary: 'glock', nades: 0 })).toEqual({ slot: 3, nades: 0, cd });
  });

  it('leaves the knife and grenades in hand', () => {
    expect(dropLoadoutWeapon({ ...rifleAndPistol, slot: 3 })).toEqual({ ...rifleAndPistol, slot: 3 });
    expect(dropLoadoutWeapon({ ...rifleAndPistol, slot: 4, nades: 1 })).toEqual({ ...rifleAndPistol, slot: 4, nades: 1 });
  });
});

describe('throwLoadoutGrenade', () => {
  it('uses up a grenade and keeps slot 4 while grenades remain', () => {
    expect(throwLoadoutGrenade({ slot: 4, primary: 'ak47', nades: 2 })).toEqual({ slot: 4, primary: 'ak47', nades: 1, cd: THROW_COOLDOWN_TICKS });
  });

  it('after the last grenade, goes back to the primary, else the secondary, else the knife', () => {
    const cd = Math.max(THROW_COOLDOWN_TICKS, DRAW_DELAY_TICKS);
    expect(throwLoadoutGrenade({ slot: 4, primary: 'ak47', secondary: 'glock', nades: 1 })).toEqual({ slot: 1, primary: 'ak47', secondary: 'glock', nades: 0, cd });
    expect(throwLoadoutGrenade({ slot: 4, secondary: 'glock', nades: 1 })).toEqual({ slot: 2, secondary: 'glock', nades: 0, cd });
    expect(throwLoadoutGrenade({ slot: 4, nades: 1 })).toEqual({ slot: 3, nades: 0, cd });
  });

  it('does nothing outside slot 4 or with no grenades', () => {
    expect(throwLoadoutGrenade(rifleAndPistol)).toBe(rifleAndPistol);
    expect(throwLoadoutGrenade({ slot: 4, nades: 0 })).toEqual({ slot: 4, nades: 0 });
  });
});

describe('draw delay and throw cooldown', () => {
  it('a slot switch starts the draw delay, and ticks run it down', () => {
    const drawn = switchLoadoutSlot({ slot: 1, primary: 'ak47', nades: 1 }, 4);
    expect(drawn.cd).toBe(DRAW_DELAY_TICKS);
    expect(tickLoadout(drawn).cd).toBe(DRAW_DELAY_TICKS - 1);
    expect(tickLoadout({ slot: 3, nades: 0 })).toEqual({ slot: 3, nades: 0 });
  });

  it('no throw while the cooldown runs', () => {
    const l = { slot: 4, nades: 2, cd: 1 };
    expect(throwLoadoutGrenade(l)).toBe(l);
    expect(throwLoadoutGrenade(tickLoadout(l)).nades).toBe(1);
  });
});

describe('fire delay', () => {
  it('turns rpm into whole ticks between shots, at least one', () => {
    expect(fireIntervalTicks(getWeapon('knife'))).toBe(33);
    expect(fireIntervalTicks(getWeapon('ak47'))).toBe(6);
    expect(fireIntervalTicks({ ...getWeapon('ak47'), rpm: 100000 })).toBe(1);
  });

  it('a knife swing starts the swing interval, which a slot switch keeps', () => {
    const swung = fireLoadoutWeapon({ slot: 3, nades: 1 });
    expect(swung.cd).toBe(33);
    expect(switchLoadoutSlot(swung, 4).cd).toBe(33);
  });

  it('ignores a swing while the cooldown runs, and grenades', () => {
    expect(fireLoadoutWeapon({ slot: 3, nades: 0, cd: 2 }).cd).toBe(2);
    const nade: Loadout = { slot: 4, nades: 1 };
    expect(fireLoadoutWeapon(nade)).toBe(nade);
  });

  it('leaves guns alone: their ammo and reloads are not predicted', () => {
    expect(fireLoadoutWeapon(rifleAndPistol)).toBe(rifleAndPistol);
  });

  // Gun shots stay unpredicted because no gun's delay outlasts the draw delay that a switch starts anyway.
  it('no gun fires slower than the draw delay', () => {
    for (const w of Object.values(WEAPONS).filter((x) => x.cls !== 'knife')) expect(fireIntervalTicks(w), w.id).toBeLessThanOrEqual(DRAW_DELAY_TICKS);
  });
});
