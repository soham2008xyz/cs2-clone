import {
  applyArmor,
  BTN,
  clampMoney,
  dist,
  FRIENDLY_FIRE,
  fromAngle,
  getGrenade,
  GRENADE_THROW_COOLDOWN,
  GRENADE_THROW_SPEED,
  HE_ARMOR_PENETRATION,
  hasLineOfSight,
  MOLOTOV_DPS,
  MOLOTOV_DURATION,
  MOLOTOV_RADIUS,
  resolveFlashBlind,
  resolveHeDamage,
  SMOKE_BLOOM_TIME,
  SMOKE_DURATION,
  SMOKE_RADIUS,
  stepGrenade,
  throwLoadoutGrenade,
  TICK_DT,
  type GameEvent,
  type GrenadeKind,
  type InputMsg,
  type Occluder,
} from '@cs2d/shared';
import type { Room } from '../room.js';
import { dropBomb } from './bomb.js';
import { dropCarriedGuns } from './items.js';
import { broadcastRoster } from './snapshots.js';
import { equipSlot, loadoutOf, penVs, sec, WARMUP_RESPAWN_TICKS, type ActiveNade, type FireZone, type PlayerConn, type SmokeZone } from './types.js';

// Physical detonation windows (smokes bloom at rest, fire ignites on impact)
const SMOKE_MIN_AIR_SEC = 0.5;
const SMOKE_MAX_AIR_SEC = 3.5;
const FIRE_MAX_AIR_SEC = 2;

/** How much of a blast a recipient must see to get its exact position. */
const POP_VIEW_RADIUS = 40;
/** Recipients who only hear a pop get its position snapped to this grid (px). */
export const SOUND_GRID = 256;

const coarse = (v: number): number => Math.floor(v / SOUND_GRID) * SOUND_GRID + SOUND_GRID / 2;

type PopEvent = Extract<GameEvent, { e: 'he_pop' | 'flash_pop' | 'smoke_pop' | 'molotov_ignite' }>;

/** A detonation: exact to the thrower's team and to anyone who sees it, a coarse sound to the rest. */
function emitPop(room: Room, n: ActiveNade, ev: PopEvent, radius = POP_VIEW_RADIUS): void {
  const heard: PopEvent = { ...ev, x: coarse(ev.x), y: coarse(ev.y), h: 1 };
  room.emit(ev, undefined, undefined, { pos: { ...n.pos }, radius, team: n.ownerTeam, hidden: heard });
}

// ── grenades: throw, flight, detonation, smoke and fire zones ───────────────

export function throwGrenade(room: Room, p: PlayerConn, input: InputMsg): void {
  if (room.phase === 'freeze') return;
  if ((p.prevButtons & BTN.ATTACK) !== 0) return; // one throw per fresh press
  // Tick-based, like gun fire: covers the draw delay set by switchSlot and the
  // gap between throws, so a burst of queued inputs can't empty the belt at once.
  if (room.tick < p.nextShotTick) return;
  const after = throwLoadoutGrenade(loadoutOf(p)); // shared with client prediction
  const next = p.nades.shift();
  if (next === undefined) return;
  const kind = next as GrenadeKind;

  const def = getGrenade(kind);
  const vel = fromAngle(input.a, GRENADE_THROW_SPEED);
  const id = room.nextNadeId++;
  room.activeNades.set(id, { id, kind, pos: { ...p.pos }, vel, fuseTick: room.tick + sec(def.fuse), bornTick: room.tick, ownerId: p.id, ownerTeam: p.team });
  room.emit({ e: 'nade_throw', kind, x: p.pos.x, y: p.pos.y }, undefined, p.id);
  p.nextShotTick = room.tick + sec(GRENADE_THROW_COOLDOWN);

  if (after.slot !== p.activeSlot) equipSlot(p, after.slot as PlayerConn['activeSlot'], room.tick);
}

export function smokeRadius(room: Room, s: SmokeZone): number {
  const bloomTicks = Math.max(1, sec(SMOKE_BLOOM_TIME));
  return SMOKE_RADIUS * Math.min(1, (room.tick - s.startTick) / bloomTicks);
}

/** Death by grenade/fire: credits the thrower (killfeed, kills, reward) unless it was a self-kill. */
function killByUtility(room: Room, victim: PlayerConn, ownerId: number, weaponId: string): void {
  victim.hp = 0;
  victim.alive = false;
  victim.deaths++;
  victim.actionStartTick = 0;
  const owner = room.players.get(ownerId);
  const credited = owner && owner.id !== victim.id ? owner : null;
  if (credited) {
    credited.kills++;
    credited.money = clampMoney(credited.money + getGrenade(weaponId).killReward);
  }
  room.emit({ e: 'kill', k: credited?.id ?? 0, v: victim.id, w: weaponId });
  dropCarriedGuns(room, victim);
  if (victim.hasBomb) dropBomb(room, victim);
  if (room.phase === 'waiting') victim.respawnTick = room.tick + WARMUP_RESPAWN_TICKS;
  broadcastRoster(room);
}

function detonateNade(room: Room, n: ActiveNade): void {
  switch (n.kind) {
    case 'he':
      detonateHe(room, n);
      break;
    case 'flash':
      detonateFlash(room, n);
      break;
    case 'smoke':
      popSmoke(room, n);
      break;
    case 'molotov':
    case 'incendiary':
      igniteFire(room, n);
      break;
  }
}

function detonateHe(room: Room, n: ActiveNade): void {
  const targets = [...room.players.values()]
    .filter((p) => p.alive && (FRIENDLY_FIRE || p.id === n.ownerId || p.team !== n.ownerTeam))
    .map((p) => ({ id: p.id, pos: p.pos, alive: p.alive }));
  for (const hit of resolveHeDamage(n.pos, targets, room.map)) {
    const victim = room.players.get(hit.id);
    if (!victim?.alive) continue;
    const { hpDamage, armor } = applyArmor(hit.rawDamage, victim.armor, penVs(victim, HE_ARMOR_PENETRATION));
    victim.armor = armor;
    victim.hp -= hpDamage;
    room.emit({ e: 'hurt', d: hpDamage, from: n.ownerId }, victim.id);
    if (victim.hp <= 0) killByUtility(room, victim, n.ownerId, n.kind);
  }
  emitPop(room, n, { e: 'he_pop', x: n.pos.x, y: n.pos.y });
}

function detonateFlash(room: Room, n: ActiveNade): void {
  const smokeOccluders: Occluder[] = [...room.smokes.values()].map((s) => ({ pos: s.pos, radius: smokeRadius(room, s) }));
  const targets = [...room.players.values()]
    .filter((p) => p.alive)
    .map((p) => ({ id: p.id, pos: p.pos, aim: p.aim, alive: p.alive }));
  for (const b of resolveFlashBlind(n.pos, targets, room.map, smokeOccluders)) {
    const victim = room.players.get(b.id);
    if (!victim) continue;
    victim.blindUntilTick = Math.max(victim.blindUntilTick, room.tick + sec(b.duration));
  }
  emitPop(room, n, { e: 'flash_pop', x: n.pos.x, y: n.pos.y });
}

function popSmoke(room: Room, n: ActiveNade): void {
  const id = room.nextZoneId++;
  room.smokes.set(id, { id, pos: { ...n.pos }, ownerTeam: n.ownerTeam, startTick: room.tick, untilTick: room.tick + sec(SMOKE_DURATION) });
  emitPop(room, n, { e: 'smoke_pop', x: n.pos.x, y: n.pos.y });
}

function igniteFire(room: Room, n: ActiveNade): void {
  const id = room.nextZoneId++;
  room.fires.set(id, { id, kind: n.kind, pos: { ...n.pos }, untilTick: room.tick + sec(MOLOTOV_DURATION), ownerId: n.ownerId, ownerTeam: n.ownerTeam });
  room.fireVersion++;
  emitPop(room, n, { e: 'molotov_ignite', x: n.pos.x, y: n.pos.y }, MOLOTOV_RADIUS);
}

export function updateGrenades(room: Room): void {
  for (const [id, n] of room.activeNades) {
    const stepped = stepGrenade({ pos: n.pos, vel: n.vel }, room.map, TICK_DT);
    n.pos = stepped.pos;
    n.vel = stepped.vel;
    if (shouldDetonate(room, n, stepped.bounced)) {
      detonateNade(room, n);
      room.activeNades.delete(id);
    }
  }

  burnFires(room);

  for (const [id, s] of room.smokes) {
    if (room.tick >= s.untilTick) room.smokes.delete(id);
  }
}

function shouldDetonate(room: Room, n: ActiveNade, bounced: boolean): boolean {
  const age = room.tick - n.bornTick;
  const atRest = n.vel.x === 0 && n.vel.y === 0;
  if (n.kind === 'smoke') return (atRest && age >= sec(SMOKE_MIN_AIR_SEC)) || age >= sec(SMOKE_MAX_AIR_SEC);
  if (n.kind === 'molotov' || n.kind === 'incendiary') return bounced || atRest || age >= sec(FIRE_MAX_AIR_SEC);
  return room.tick >= n.fuseTick; // he / flash: timed fuse
}

/** Expire finished fires and damage everyone standing in a live one. */
function burnFires(room: Room): void {
  const burned = new Set<number>(); // overlapping fires burn once per tick
  for (const [id, f] of room.fires) {
    if (room.tick >= f.untilTick) {
      room.fires.delete(id);
      room.fireVersion++;
      continue;
    }
    for (const p of room.players.values()) {
      if (burned.has(p.id) || !fireReaches(room, f, p)) continue;
      burned.add(p.id);
      // keep fractional hp, but report whole points: hurt fires when displayed hp drops
      const shownBefore = Math.ceil(p.hp);
      p.hp -= MOLOTOV_DPS * TICK_DT;
      const d = shownBefore - Math.max(0, Math.ceil(p.hp));
      if (d > 0) room.emit({ e: 'hurt', d, from: f.ownerId }, p.id);
      if (p.hp <= 0) killByUtility(room, p, f.ownerId, f.kind);
    }
  }
}

/** Alive, inside the fire, and not a teammate of its thrower (unless friendly fire / own fire). */
function fireReaches(room: Room, f: FireZone, p: PlayerConn): boolean {
  if (!p.alive || dist(p.pos, f.pos) > MOLOTOV_RADIUS) return false;
  if (!hasLineOfSight(f.pos, p.pos, room.map, [], MOLOTOV_RADIUS)) return false; // walls stop fire; smoke doesn't
  return FRIENDLY_FIRE || p.id === f.ownerId || p.team !== f.ownerTeam;
}
