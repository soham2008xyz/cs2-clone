import type { SelfState } from '../net/protocol.js';
import { getWeapon } from './weapons.data.js';

/**
 * What a player carries, as far as slot switching and move speed care.
 * The server builds it from its player state and the client from `SelfState`,
 * so both run the same rules on the same inputs.
 */
export interface Loadout {
  slot: number; // 1 primary, 2 secondary, 3 knife, 4 grenade
  primary?: string; // weapon id
  secondary?: string;
  nades: number; // grenades carried
}

/** Slot is 1–4 and the player has something in it (the knife slot is always full). */
export function canHoldSlot(l: Loadout, slot: number): boolean {
  if (slot === 1) return Boolean(l.primary);
  if (slot === 2) return Boolean(l.secondary);
  if (slot === 4) return l.nades > 0;
  return slot === 3;
}

/** The loadout after an input's `w`: a slot it can't hold leaves it unchanged. */
export function switchLoadoutSlot(l: Loadout, slot: number | undefined): Loadout {
  if (!slot || slot === l.slot || !canHoldSlot(l, slot)) return l;
  return { ...l, slot };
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
  return { ...rest, slot: fallbackLoadoutSlot(rest) };
}

/** The loadout after a grenade leaves the hand: one fewer, and after the last one the best slot left comes out. */
export function throwLoadoutGrenade(l: Loadout): Loadout {
  if (l.slot !== 4 || l.nades <= 0) return l;
  const nades = l.nades - 1;
  if (nades > 0) return { ...l, nades };
  return { ...l, nades, slot: fallbackLoadoutSlot(l) };
}

/** Id of the weapon that sets speed: the gun in slot 1 or 2, else the knife (grenades move at knife speed). */
export function loadoutWeaponId(l: Loadout): string {
  if (l.slot === 1 && l.primary) return l.primary;
  if (l.slot === 2 && l.secondary) return l.secondary;
  return 'knife';
}

export const loadoutMobility = (l: Loadout): number => getWeapon(loadoutWeaponId(l)).mobility;

export function loadoutFromSelf(me: SelfState): Loadout {
  return { slot: me.slot, primary: me.pw, secondary: me.sw, nades: me.nades?.length ?? 0 };
}
