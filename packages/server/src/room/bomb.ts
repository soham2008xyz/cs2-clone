import { applyArmor, BTN, clampMoney, dist, PICKUP_RADIUS, PLANT_REWARD, PLAYER_RADIUS, type InputMsg } from '@cs2d/shared';
import type { Room } from '../room.js';
import { tryPickup } from './items.js';
import { teamPlayers } from './players.js';
import { endRound } from './rounds.js';
import { penVs, sec, type PlayerConn } from './types.js';

const BOMB_EXPLOSION_RADIUS = 350;
const BOMB_EXPLOSION_DAMAGE = 300;
const BOMB_ARMOR_PEN = 0.6;
const DEFUSE_RADIUS = 56;

// ── bomb: carry, drop, plant, defuse ────────────────────────────────────────

export function dropBomb(room: Room, p: PlayerConn): void {
  if (!p.hasBomb) return;
  p.hasBomb = false;
  room.bomb = { mode: 'dropped', pos: { x: p.pos.x, y: p.pos.y }, carrierId: 0, explodeTick: 0 };
}

export function bombPickupCheck(room: Room): void {
  if (room.bomb.mode !== 'dropped') return;
  for (const p of room.players.values()) {
    if (p.team !== 'T' || !p.alive) continue;
    if (dist(p.pos, room.bomb.pos) <= PICKUP_RADIUS) {
      p.hasBomb = true;
      room.bomb = { mode: 'carried', pos: p.pos, carrierId: p.id, explodeTick: 0 };
      return;
    }
  }
}

/** Hand the bomb to a random T. */
export function assignBomb(room: Room): void {
  const ts = teamPlayers(room, 'T').filter((p) => p.disconnectedAtTick === undefined);
  if (ts.length > 0) {
    const carrier = ts[Math.floor(room.rng() * ts.length)];
    carrier.hasBomb = true;
    room.bomb = { mode: 'carried', pos: carrier.pos, carrierId: carrier.id, explodeTick: 0 };
  }
}

/**
 * `moved` is actual displacement this input, not held direction keys: a player
 * pushing into a wall or crate is pinned in place and may still plant/defuse.
 */
export function updatePlantDefuse(room: Room, p: PlayerConn, input: InputMsg, moved: boolean): void {
  const using = (input.b & BTN.USE) !== 0;

  // USE also picks up guns — including one you just dropped (walk-over pickup skips those)
  if (using && p.alive) tryPickup(room, p, true);

  const action = bombAction(room, p);
  if (!action?.inZone || !using || moved || !p.alive) {
    p.actionStartTick = 0;
    return;
  }
  if (p.actionStartTick === 0) p.actionStartTick = room.tick;
  if (room.tick - p.actionStartTick >= action.ticks) action.complete();
}

/** The plant (T carrier, live) or defuse (CT, planted) this player could perform now, if any. */
function bombAction(room: Room, p: PlayerConn): { inZone: boolean; ticks: number; complete: () => void } | null {
  if (p.team === 'T' && p.hasBomb && room.phase === 'live') {
    return {
      inZone: room.map.siteAt(p.pos.x, p.pos.y) !== null,
      ticks: sec(room.times.plant),
      complete: () => {
        plantBomb(room, p);
      },
    };
  }
  if (p.team === 'CT' && room.phase === 'planted') {
    return {
      inZone: dist(p.pos, room.bomb.pos) <= DEFUSE_RADIUS,
      ticks: sec(p.hasKit ? room.times.defuseKit : room.times.defuse),
      complete: () => {
        defuseBomb(room);
      },
    };
  }
  return null;
}

/** Ticks a plant (T) or defuse (CT, faster with a kit) takes. */
export function actionDurationTicks(room: Room, p: PlayerConn): number {
  if (p.team === 'T') return sec(room.times.plant);
  return sec(p.hasKit ? room.times.defuseKit : room.times.defuse);
}

function plantBomb(room: Room, p: PlayerConn): void {
  p.hasBomb = false;
  p.actionStartTick = 0;
  p.money = clampMoney(p.money + PLANT_REWARD);
  room.bomb = { mode: 'planted', pos: { x: p.pos.x, y: p.pos.y }, carrierId: 0, explodeTick: room.tick + sec(room.times.bomb) };
  room.bombWasPlanted = true;
  room.phase = 'planted';
  room.phaseEndTick = room.bomb.explodeTick;
  const site = room.map.siteAt(room.bomb.pos.x, room.bomb.pos.y) ?? undefined;
  // Ts and CTs in sight get the spot; other CTs only the site, as the game announces it
  room.emit({ e: 'planted', s: site, x: room.bomb.pos.x, y: room.bomb.pos.y }, undefined, undefined, {
    pos: { ...room.bomb.pos },
    radius: PLAYER_RADIUS,
    team: 'T',
    hidden: { e: 'planted', s: site },
  });
}

function defuseBomb(room: Room): void {
  for (const p of room.players.values()) p.actionStartTick = 0;
  room.bomb.mode = 'none';
  room.emit({ e: 'defused' });
  endRound(room, 'bomb_defused');
}

export function explodeBomb(room: Room): void {
  room.emit({ e: 'exploded', x: room.bomb.pos.x, y: room.bomb.pos.y });
  for (const p of room.players.values()) {
    if (!p.alive) continue;
    const d = dist(p.pos, room.bomb.pos);
    if (d > BOMB_EXPLOSION_RADIUS) continue;
    const raw = BOMB_EXPLOSION_DAMAGE * (1 - d / BOMB_EXPLOSION_RADIUS);
    const { hpDamage, armor } = applyArmor(raw, p.armor, penVs(p, BOMB_ARMOR_PEN));
    p.armor = armor;
    p.hp -= hpDamage;
    if (p.hp <= 0) {
      p.hp = 0;
      p.alive = false;
      p.deaths++;
      room.emit({ e: 'kill', k: 0, v: p.id, w: 'c4' });
    }
  }
  room.bomb.mode = 'none';
  endRound(room, 'bomb_exploded');
}
