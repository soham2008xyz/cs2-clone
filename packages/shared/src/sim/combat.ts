import { PLAYER_RADIUS, TILE_SIZE } from '../constants.js';
import { fromAngle, rayCircle, raycastGrid, type Vec2 } from '../math.js';
import type { CompiledMap, TeamId } from '../map/types.js';
import type { WeaponDef } from './weapons.data.js';

export interface CombatTarget {
  id: number;
  pos: Vec2;
  team: TeamId;
  alive: boolean;
}

export interface ShotHit {
  targetId: number;
  distance: number;
  rawDamage: number;
}

/** Who is firing what, from where, in which direction. */
export interface ShotParams {
  origin: Vec2;
  aim: number;
  spread: number;
  weapon: WeaponDef;
  shooterTeam: TeamId;
}

export interface ShotResult {
  dir: number; // actual direction after spread
  end: Vec2; // tracer endpoint
  hit: ShotHit | null;
}

/** Damage multiplier at a distance (rangeMod applied per 512px). */
export function falloff(weapon: WeaponDef, distance: number): number {
  return Math.pow(weapon.rangeMod, distance / 512);
}

/**
 * Armor absorption (CS-style): armored targets take damage*armorPen; armor
 * durability loses half of what it absorbed. If armor runs out mid-hit, only
 * the portion it could cover gets mitigated — the rest hits hp unmitigated
 * (a shot doesn't get full-armor protection just because 1 point remains).
 * Returns final hp damage and armor remaining.
 */
export function applyArmor(damage: number, armor: number, armorPen: number): { hpDamage: number; armor: number } {
  if (armor <= 0) return { hpDamage: Math.round(damage), armor: 0 };
  const absorbFrac = 1 - armorPen; // fraction of damage armor mitigates, per unit
  const costPerUnit = absorbFrac / 2; // armor spent per unit of damage given the armored treatment
  if (costPerUnit <= 0) return { hpDamage: Math.round(damage), armor }; // armorPen === 1: nothing to mitigate
  const maxArmoredDamage = armor / costPerUnit; // damage armor can fully cover before depleting
  if (damage <= maxArmoredDamage) {
    const hpDamage = damage * armorPen;
    const newArmor = Math.max(0, Math.round(armor - (damage * absorbFrac) / 2));
    return { hpDamage: Math.round(hpDamage), armor: newArmor };
  }
  const hpDamage = maxArmoredDamage * armorPen + (damage - maxArmoredDamage);
  return { hpDamage: Math.round(hpDamage), armor: 0 };
}

/**
 * The closest live target the ray from `origin` along `d` strikes before `maxDist`,
 * skipping the shooter's team unless `friendlyFire`, in front of the wall at `wallDist` and within the weapon's range.
 */
function nearestHit(
  targets: Iterable<CombatTarget>,
  origin: Vec2,
  d: Vec2,
  wallDist: number,
  weapon: WeaponDef,
  shooterTeam: TeamId,
  friendlyFire: boolean,
): ShotHit | null {
  let best: ShotHit | null = null;
  for (const t of targets) {
    if (!t.alive || (!friendlyFire && t.team === shooterTeam)) continue;
    // dist 0 = the muzzle is inside the target's circle (players overlap): a point-blank hit
    const dist = rayCircle(origin, d, t.pos, PLAYER_RADIUS);
    if (dist === null || dist >= wallDist || dist > weapon.range) continue;
    if (!best || dist < best.distance) {
      best = { targetId: t.id, distance: dist, rawDamage: weapon.damage * falloff(weapon, dist) };
    }
  }
  return best;
}

/**
 * Resolve one hitscan shot: apply spread, trace against walls, hit the
 * nearest enemy circle in front of the wall. Pure — the caller applies damage.
 */
export function traceShot(
  shot: ShotParams,
  targets: Iterable<CombatTarget>,
  map: CompiledMap,
  rng: () => number,
  friendlyFire = false,
): ShotResult {
  const { origin, aim, spread, weapon, shooterTeam } = shot;
  // triangular distribution approximates gaussian spread
  const dir = aim + (rng() + rng() - 1) * spread;
  const d = fromAngle(dir);

  const wallDist = raycastGrid(origin, d, weapon.range, TILE_SIZE, map.isSolid);

  const best = nearestHit(targets, origin, d, wallDist, weapon, shooterTeam, friendlyFire);

  const endDist = best ? best.distance : wallDist;
  return { dir, end: { x: origin.x + d.x * endDist, y: origin.y + d.y * endDist }, hit: best };
}
