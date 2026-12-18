import {
  BUY_WINDOW,
  BUYZONE_RADIUS_TILES,
  dist,
  getWeapon,
  GRENADE_MAX_TOTAL,
  GRENADES,
  PRICE_DEFUSE_KIT,
  PRICE_HELMET,
  PRICE_KEVLAR,
  TILE_SIZE,
  WEAPONS,
  type GrenadeKind,
} from '@cs2d/shared';
import type { Room } from '../room.js';
import { dropWeapon } from './items.js';
import { equipSlot, sec, type PlayerConn, type WeaponSlot } from './types.js';

// ── buy system ──────────────────────────────────────────────────────────────

/** Freeze time, or the BUY_WINDOW seconds after it. */
export function buyTimeOpen(room: Room): boolean {
  if (room.phase === 'freeze') return true;
  return room.phase === 'live' && room.tick < room.liveStartTick + sec(BUY_WINDOW);
}

export function buyingAllowed(room: Room, p: PlayerConn): boolean {
  return p.alive && buyTimeOpen(room) && inBuyzone(room, p);
}

function inBuyzone(room: Room, p: PlayerConn): boolean {
  if (room.map.def.buyzones?.length) return room.map.buyzoneAt(p.pos.x, p.pos.y) === p.team;
  // maps without authored buy areas: near own spawn counts
  const r = BUYZONE_RADIUS_TILES * TILE_SIZE;
  return room.map.spawns[p.team].some((s) => dist(s, p.pos) <= r);
}

export function handleBuy(room: Room, id: number, item: string): void {
  const p = room.players.get(id);
  if (!p || !buyingAllowed(room, p)) return;

  if (item === 'kevlar' || item === 'helmet' || item === 'kit') {
    buyEquipment(p, item);
    return;
  }
  const grenadeDef = Object.hasOwn(GRENADES, item) ? GRENADES[item as GrenadeKind] : undefined;
  if (grenadeDef) {
    buyGrenade(p, item, grenadeDef);
    return;
  }
  buyWeapon(room, p, item);
}

function buyEquipment(p: PlayerConn, item: 'kevlar' | 'helmet' | 'kit'): void {
  if (item === 'kevlar') buyKevlar(p);
  else if (item === 'helmet') buyHelmet(p);
  else buyKit(p);
}

function buyKevlar(p: PlayerConn): void {
  if (p.money < PRICE_KEVLAR || p.armor >= 100) return;
  p.money -= PRICE_KEVLAR;
  p.armor = 100;
}

function buyHelmet(p: PlayerConn): void {
  if (p.hasHelmet || p.armor <= 0 || p.money < PRICE_HELMET) return;
  p.money -= PRICE_HELMET;
  p.hasHelmet = true;
}

function buyKit(p: PlayerConn): void {
  if (p.team !== 'CT' || p.hasKit || p.money < PRICE_DEFUSE_KIT) return;
  p.money -= PRICE_DEFUSE_KIT;
  p.hasKit = true;
}

function buyGrenade(p: PlayerConn, item: string, grenadeDef: (typeof GRENADES)[GrenadeKind]): void {
  if (grenadeDef.team && grenadeDef.team !== p.team) return;
  if (p.nades.length >= GRENADE_MAX_TOTAL) return;
  if (p.nades.filter((n) => n === item).length >= grenadeDef.maxCarry) return;
  if (p.money < grenadeDef.price) return;
  p.money -= grenadeDef.price;
  p.nades.push(item);
}

function buyWeapon(room: Room, p: PlayerConn, item: string): void {
  if (!Object.hasOwn(WEAPONS, item)) return; // unknown item id — ignore rather than throw
  const w = getWeapon(item.replace(/[^a-z0-9]/g, ''));
  if (w.cls === 'knife') return;
  if (w.team && w.team !== p.team) return;
  if (p.money < w.price) return;

  p.money -= w.price;
  const slot: WeaponSlot = { id: w.id, ammo: w.magazine, reserve: w.reserve };
  if (w.cls === 'pistol') {
    if (p.secondary) dropWeapon(room, p, p.secondary); // replace = drop old
    p.secondary = slot;
    equipSlot(p, 2, room.tick);
  } else {
    if (p.primary) dropWeapon(room, p, p.primary); // replace = drop old
    p.primary = slot;
    equipSlot(p, 1, room.tick);
  }
}
