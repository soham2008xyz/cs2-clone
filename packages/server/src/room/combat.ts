import {
  applyArmor,
  BTN,
  clampMoney,
  FRIENDLY_FIRE,
  getWeapon,
  TICK_RATE,
  traceShot,
  type CombatTarget,
  type InputMsg,
  type ShotHit,
  type WeaponDef,
} from '@cs2d/shared';
import type { Room } from '../room.js';
import { dropBomb } from './bomb.js';
import { dropCarriedGuns } from './items.js';
import { broadcastRoster } from './snapshots.js';
import { activeWeapon, penVs, slotOf, WARMUP_RESPAWN_TICKS, type PlayerConn } from './types.js';

// ── weapons: reload, switch, fire, hits ─────────────────────────────────────

export function startReload(room: Room, p: PlayerConn): void {
  const slot = slotOf(p);
  if (!slot || p.reloadEndTick > 0) return;
  const w = getWeapon(slot.id);
  if (slot.ammo >= w.magazine || slot.reserve <= 0) return;
  p.reloadEndTick = room.tick + Math.round(w.reloadSec * TICK_RATE);
}

export function finishReload(p: PlayerConn): void {
  const slot = slotOf(p);
  if (!slot) return;
  const w = getWeapon(slot.id);
  const need = w.magazine - slot.ammo;
  const take = Math.min(need, slot.reserve);
  slot.ammo += take;
  slot.reserve -= take;
}

export function switchSlot(room: Room, p: PlayerConn, slot: number): void {
  if (slot === p.activeSlot) {
    if (slot === 4) cycleNades(p);
    return;
  }
  if (!canHold(p, slot)) return;
  p.activeSlot = slot as 1 | 2 | 3 | 4;
  p.reloadEndTick = 0;
  p.nextShotTick = Math.max(p.nextShotTick, room.tick + Math.round(0.25 * TICK_RATE));
}

/** Pressing 4 while already holding a grenade cycles the carried nades. */
function cycleNades(p: PlayerConn): void {
  if (p.nades.length < 2) return;
  const next = p.nades.shift();
  if (next !== undefined) p.nades.push(next);
}

/** Slot is 1–4 and the player has something in it (the knife slot is always full). */
function canHold(p: PlayerConn, slot: number): boolean {
  if (slot === 1) return Boolean(p.primary);
  if (slot === 2) return Boolean(p.secondary);
  if (slot === 4) return p.nades.length > 0;
  return slot >= 1 && slot <= 4;
}

/** Off cooldown, not reloading, and (for semi-auto guns) a fresh trigger press. */
function readyToFire(room: Room, p: PlayerConn, w: WeaponDef): boolean {
  if (room.tick < p.nextShotTick || p.reloadEndTick > 0) return false;
  return w.auto || (p.prevButtons & BTN.ATTACK) === 0;
}

/** Current spread: base, plus a moving penalty unless walking, plus accumulated bloom. */
function shotSpread(p: PlayerConn, w: WeaponDef, input: InputMsg): number {
  const moving = (input.b & (BTN.UP | BTN.DOWN | BTN.LEFT | BTN.RIGHT)) !== 0;
  const walking = (input.b & BTN.WALK) !== 0;
  return w.spreadBase + (moving && !walking ? w.spreadMove : 0) + p.bloom;
}

export function tryFire(room: Room, p: PlayerConn, input: InputMsg): void {
  if (room.phase === 'freeze') return;
  const w = activeWeapon(p);
  const slot = slotOf(p);
  if (!readyToFire(room, p, w)) return;
  if (slot && slot.ammo <= 0) {
    startReload(room, p);
    return;
  }

  p.nextShotTick = room.tick + Math.max(1, Math.round(TICK_RATE / (w.rpm / 60)));
  if (slot) slot.ammo--;

  const spread = shotSpread(p, w, input);
  p.bloom = Math.min(0.12, p.bloom + w.spreadPerShot);

  const result = traceShot(
    { origin: p.pos, aim: input.a, spread, weapon: w, shooterTeam: p.team },
    lagCompensatedTargets(room, p),
    room.map,
    room.rng,
    FRIENDLY_FIRE,
  );
  room.emit({ e: 'shot', id: p.id, x: p.pos.x, y: p.pos.y, tx: result.end.x, ty: result.end.y, w: w.id }, undefined, p.id);

  if (result.hit) applyShotHit(room, p, w, result.hit);
}

/** Everyone but the shooter, rewound to where the shooter saw them. */
function lagCompensatedTargets(room: Room, shooter: PlayerConn): CombatTarget[] {
  const rewound = room.lagComp.rewind(shooter.lastSeenTick, room.tick);
  const targets: CombatTarget[] = [];
  for (const other of room.players.values()) {
    if (other.id === shooter.id || !other.alive) continue;
    const pos = rewound?.get(other.id) ?? other.pos;
    targets.push({ id: other.id, pos, team: other.team, alive: other.alive });
  }
  return targets;
}

function applyShotHit(room: Room, shooter: PlayerConn, w: WeaponDef, hit: ShotHit): void {
  const victim = room.players.get(hit.targetId);
  if (!victim?.alive) return;
  const { hpDamage, armor } = applyArmor(hit.rawDamage, victim.armor, penVs(victim, w.armorPen));
  victim.armor = armor;
  victim.hp -= hpDamage;
  room.emit({ e: 'hit', id: shooter.id, target: victim.id, d: hpDamage }, shooter.id);
  room.emit({ e: 'hurt', d: hpDamage, from: shooter.id }, victim.id);
  if (victim.hp <= 0) onKill(room, shooter, victim, w);
}

export function onKill(room: Room, killer: PlayerConn, victim: PlayerConn, weapon: WeaponDef): void {
  victim.hp = 0;
  victim.alive = false;
  victim.deaths++;
  victim.actionStartTick = 0;
  killer.kills++;
  killer.money = clampMoney(killer.money + weapon.killReward);
  room.emit({ e: 'kill', k: killer.id, v: victim.id, w: weapon.id });

  // drop both guns + bomb where they died
  dropCarriedGuns(room, victim);
  if (victim.hasBomb) dropBomb(room, victim);

  if (room.phase === 'waiting') {
    victim.respawnTick = room.tick + WARMUP_RESPAWN_TICKS;
  }
  broadcastRoster(room);
}
