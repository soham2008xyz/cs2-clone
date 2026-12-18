import { DRAW_TIME, GRENADE_THROW_COOLDOWN, TICK_RATE } from '../constants.js';
import type { SelfState } from '../net/protocol.js';
import { getWeapon, WEAPONS, type WeaponDef } from './weapons.data.js';

/** Ticks after any slot change before the new weapon can fire or throw. */
export const DRAW_DELAY_TICKS = Math.round(DRAW_TIME * TICK_RATE);
/** Ticks between grenade throws. */
export const THROW_COOLDOWN_TICKS = Math.round(GRENADE_THROW_COOLDOWN * TICK_RATE);

/**
 * What a player carries, as far as slot switching, move speed and throw
 * timing care. The server builds it from its player state and the client from
 * `SelfState`, so both run the same rules on the same inputs.
 */
export interface Loadout {
  slot: number; // 1 primary, 2 secondary, 3 knife, 4 grenade
  primary?: string; // weapon id
  secondary?: string;
  nades: number; // grenades carried
  cd?: number; // ticks, counting the one being stepped, before the held weapon can fire or throw
}

/** Slot is 1–4 and the player has something in it (the knife slot is always full). */
export function canHoldSlot(l: Loadout, slot: number): boolean {
  if (slot === 1) return Boolean(l.primary);
  if (slot === 2) return Boolean(l.secondary);
  if (slot === 4) return l.nades > 0;
  return slot === 3;
}

/** Any slot change starts the draw delay (the server's `equipSlot`). */
const equip = (l: Loadout, slot: number): Loadout => ({ ...l, slot, cd: Math.max(l.cd ?? 0, DRAW_DELAY_TICKS) });

/** The loadout after an input's `w`: a slot it can't hold leaves it unchanged. */
export function switchLoadoutSlot(l: Loadout, slot: number | undefined): Loadout {
  if (!slot || slot === l.slot || !canHoldSlot(l, slot)) return l;
  return equip(l, slot);
}

/** Best slot after losing the held gun: primary, else secondary, else knife. */
export function fallbackLoadoutSlot(l: Loadout): 1 | 2 | 3 {
  if (l.primary) return 1;
  if (l.secondary) return 2;
  return 3;
}

/** The loadout after G: the held gun is gone and the next best slot comes out. Knife and grenades can't be dropped. */
export function dropLoadoutWeapon(l: Loadout): Loadout {
  let rest: Loadout;
  if (l.slot === 1 && l.primary) rest = { ...l, primary: undefined };
  else if (l.slot === 2 && l.secondary) rest = { ...l, secondary: undefined };
  else return l;
  return equip(rest, fallbackLoadoutSlot(rest));
}

/**
 * The loadout after an attack press in slot 4: no throw while the draw delay
 * or the last throw's cooldown runs; otherwise one fewer grenade, the cooldown
 * starts, and after the last one the best slot left comes out.
 */
export function throwLoadoutGrenade(l: Loadout): Loadout {
  if (l.slot !== 4 || l.nades <= 0 || (l.cd ?? 0) > 0) return l;
  const thrown = { ...l, nades: l.nades - 1, cd: THROW_COOLDOWN_TICKS };
  return thrown.nades > 0 ? thrown : equip(thrown, fallbackLoadoutSlot(thrown));
}

/** Ticks between shots or swings (the server's `tryFire`). */
export const fireIntervalTicks = (w: WeaponDef): number => Math.max(1, Math.round(TICK_RATE / (w.rpm / 60)));

/**
 * The loadout after a fresh attack press with the knife out: the swing
 * interval starts unless the cooldown still runs. A slot switch keeps the
 * longer of it and the draw delay, so a throw right after a swing waits.
 * Gun shots are left alone: the client doesn't predict ammo or reloads, so it
 * can't tell which presses the server ignores, and no gun's delay outlasts the
 * draw delay a switch starts anyway (a weapons test checks that).
 */
export function fireLoadoutWeapon(l: Loadout): Loadout {
  if (l.slot !== 3 || (l.cd ?? 0) > 0) return l;
  return { ...l, cd: fireIntervalTicks(getWeapon('knife')) };
}

/** One tick passes: the cooldown runs down. */
export function tickLoadout(l: Loadout): Loadout {
  return (l.cd ?? 0) > 0 ? { ...l, cd: (l.cd ?? 0) - 1 } : l;
}

/** Id of the weapon that sets speed: the gun in slot 1 or 2, else the knife (grenades move at knife speed). */
export function loadoutWeaponId(l: Loadout): string {
  if (l.slot === 1 && l.primary) return l.primary;
  if (l.slot === 2 && l.secondary) return l.secondary;
  return 'knife';
}

/**
 * Speed factor of the weapon in hand. A client built before a weapon existed
 * can be handed one by a newer server: it predicts knife speed rather than throw.
 */
export function loadoutMobility(l: Loadout): number {
  const id: unknown = loadoutWeaponId(l);
  // a malformed snapshot could slip a non-string id past the type
  return getWeapon(typeof id === 'string' && Object.hasOwn(WEAPONS, id) ? id : 'knife').mobility;
}

export function loadoutFromSelf(me: SelfState): Loadout {
  return { slot: me.slot, primary: me.pw, secondary: me.sw, nades: me.nades?.length ?? 0, cd: me.cd ?? 0 };
}
