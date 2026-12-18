import { dist, getWeapon, PICKUP_RADIUS } from '@cs2d/shared';
import type { Room } from '../room.js';
import { equipSlot, fallbackSlot, slotOf, type PlayerConn, type WeaponSlot } from './types.js';

// ── ground items: drops and pickups ─────────────────────────────────────────

export function dropWeapon(room: Room, p: PlayerConn, slot: WeaponSlot): void {
  room.groundItems.set(room.nextItemId++, {
    weaponId: slot.id,
    pos: { x: p.pos.x, y: p.pos.y },
    ammo: slot.ammo,
    reserve: slot.reserve,
    blockedFor: p.id,
  });
}

/** USE pickup (`manual`) ignores the dropper block; walk-over pickup respects it. */
export function tryPickup(room: Room, p: PlayerConn, manual: boolean): void {
  for (const [itemId, item] of room.groundItems) {
    if (dist(item.pos, p.pos) > PICKUP_RADIUS) continue;
    if (!manual && item.blockedFor === p.id) continue;
    const w = getWeapon(item.weaponId);
    const slot: WeaponSlot = { id: item.weaponId, ammo: item.ammo, reserve: item.reserve };
    if (w.cls === 'pistol') {
      if (p.secondary) continue;
      p.secondary = slot;
      if (!p.primary) equipSlot(p, 2, room.tick); // never pull a rifle holder onto a pistol
    } else {
      if (p.primary) continue;
      p.primary = slot;
      equipSlot(p, 1, room.tick);
    }
    room.groundItems.delete(itemId);
    return;
  }
}

/** G: drop the currently held gun (primary or secondary) at the player's feet. */
export function dropActiveWeapon(room: Room, p: PlayerConn): void {
  const slot = slotOf(p);
  if (!slot) return; // knife / grenades can't be dropped
  dropWeapon(room, p, slot);
  if (p.activeSlot === 1) p.primary = null;
  else p.secondary = null;
  equipSlot(p, fallbackSlot(p), room.tick);
}

/** Death drop: both carried guns fall where the victim died. */
export function dropCarriedGuns(room: Room, p: PlayerConn): void {
  if (p.primary) {
    dropWeapon(room, p, p.primary);
    p.primary = null;
  }
  if (p.secondary) {
    dropWeapon(room, p, p.secondary);
    p.secondary = null;
  }
}

/** Walk-over pickup: every live player collects guns they stand on (if the slot is free). */
export function groundPickupCheck(room: Room): void {
  for (const item of room.groundItems.values()) {
    if (item.blockedFor === 0) continue;
    const dropper = room.players.get(item.blockedFor);
    if (!dropper || !dropper.alive || dist(dropper.pos, item.pos) > PICKUP_RADIUS) item.blockedFor = 0;
  }
  for (const p of room.players.values()) {
    if (p.alive) tryPickup(room, p, false);
  }
}
