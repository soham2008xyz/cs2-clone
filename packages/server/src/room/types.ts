import type { WebSocket } from 'ws';
import {
  BOMB_TIME,
  DEFUSE_TIME,
  DEFUSE_TIME_KIT,
  DRAW_DELAY_TICKS,
  FREEZE_TIME,
  getWeapon,
  fallbackLoadoutSlot,
  HELMET_PEN_MULT,
  loadoutWeaponId,
  PLANT_TIME,
  ROUND_END_TIME,
  ROUND_TIME,
  TICK_RATE,
  type GameEvent,
  type GrenadeKind,
  type InputMsg,
  type Loadout,
  type TeamId,
  type Vec2,
  type WeaponDef,
} from '@cs2d/shared';

/** Shared types and small helpers for Room and its per-area modules. */

export const sec = (s: number): number => Math.round(s * TICK_RATE);

/** Movement credit cap. Credit refills 1 per tick, so movement stays capped at tick rate; the cap lets a stalled client catch up. */
export const MAX_MOVE_CREDIT = 15;
export const WARMUP_RESPAWN_TICKS = 3 * TICK_RATE;

/** Thrown by addPlayer when the room already holds MAX_PLAYERS_PER_ROOM (humans + bots). */
export class RoomFullError extends Error {
  constructor() {
    super('room full');
    this.name = 'RoomFullError';
  }
}

/** Round timings in seconds — overridable for fast integration tests. */
export interface RoomTimings {
  freeze: number;
  round: number;
  bomb: number;
  plant: number;
  defuse: number;
  defuseKit: number;
  roundEnd: number;
  /** How long a dropped player's slot (team, money, K/D) is held for a resume. */
  reconnectGrace: number;
}

export const DEFAULT_TIMINGS: RoomTimings = {
  freeze: FREEZE_TIME,
  round: ROUND_TIME,
  bomb: BOMB_TIME,
  plant: PLANT_TIME,
  defuse: DEFUSE_TIME,
  defuseKit: DEFUSE_TIME_KIT,
  roundEnd: ROUND_END_TIME,
  reconnectGrace: 60,
};

export interface WeaponSlot {
  id: string;
  ammo: number;
  reserve: number;
}

export interface PlayerConn {
  id: number;
  ws: WebSocket | null; // null = bot
  name: string;
  team: TeamId;
  pos: Vec2;
  aim: number;
  hp: number;
  armor: number;
  money: number;
  alive: boolean;
  hasBomb: boolean;
  hasKit: boolean;
  hasHelmet: boolean;
  primary: WeaponSlot | null;
  secondary: WeaponSlot | null;
  nades: string[]; // owned grenade ids, throw order (front = next thrown)
  activeSlot: 1 | 2 | 3 | 4;
  reloadEndTick: number;
  nextShotTick: number;
  bloom: number;
  buttons: number;
  prevButtons: number;
  lastSeq: number;
  lastSeenTick?: number;
  spectateId?: number; // dead: teammate whose view this client shows
  inputQueue: InputMsg[];
  moveCredit: number; // movement steps the player may still take; +1 per tick
  respawnTick: number; // warmup only
  actionStartTick: number; // plant/defuse progress (0 = none)
  blindUntilTick: number; // 0 = not blinded
  kills: number;
  deaths: number;
  resumeToken?: string; // humans only: sent in `welcome`, reclaims this slot via `join.rt`
  disconnectedAtTick?: number; // set while the socket is gone and the slot is held
}

export interface BombState {
  mode: 'none' | 'carried' | 'dropped' | 'planted';
  pos: Vec2;
  carrierId: number;
  explodeTick: number;
}

/** `blockedFor`: id of the player who dropped it — they can't walk-over re-grab it until they step out of reach (0 = nobody). */
export interface GroundWeapon {
  weaponId: string;
  pos: Vec2;
  ammo: number;
  reserve: number;
  blockedFor: number;
}

export interface ActiveNade {
  id: number;
  kind: GrenadeKind;
  pos: Vec2;
  vel: Vec2;
  fuseTick: number; // timed detonation (he / flash)
  bornTick: number; // throw tick, for rest/impact detonation windows
  ownerId: number;
  ownerTeam: TeamId;
}

export interface SmokeZone {
  id: number;
  pos: Vec2;
  ownerTeam?: TeamId;
  startTick: number;
  untilTick: number;
}

export interface FireZone {
  id: number;
  kind: GrenadeKind; // molotov or incendiary (killfeed label)
  pos: Vec2;
  untilTick: number;
  ownerId: number;
  ownerTeam: TeamId;
}

/** A queued event. `to` limits it to one player; `src` marks it as revealing that player's position. */
/** A world event with a position: recipients who cannot see it get `hidden` instead (absent: nothing). */
export interface EventSight {
  pos: Vec2;
  radius: number;
  /** This team always gets the full event (their own utility, their own bomb). */
  team?: TeamId;
  hidden?: GameEvent;
  /** A smoke cloud's own event: smoke covering `pos` does not block the view of it. */
  ownSmoke?: boolean;
}

export interface QueuedEvent {
  ev: GameEvent;
  to?: number;
  src?: number;
  sight?: EventSight;
}

export const slotOf = (p: PlayerConn): WeaponSlot | null => {
  if (p.activeSlot === 1) return p.primary;
  if (p.activeSlot === 2) return p.secondary;
  return null;
};

/** Best slot to hold after losing the current gun: primary, else secondary, else knife. */
export const fallbackSlot = (p: PlayerConn): PlayerConn['activeSlot'] => fallbackLoadoutSlot(loadoutOf(p));

/** The shared view of what the player carries, so slot and speed rules match the client's prediction. */
export const loadoutOf = (p: PlayerConn): Loadout => ({
  slot: p.activeSlot,
  primary: p.primary?.id,
  secondary: p.secondary?.id,
  nades: p.nades.length,
});

/** Draw delay after any slot change before the new weapon can fire. */
export const DRAW_TICKS = DRAW_DELAY_TICKS;

/** Every slot change goes through here: it cancels a reload in progress and starts the draw delay. */
export function equipSlot(p: PlayerConn, slot: PlayerConn['activeSlot'], tick: number): void {
  p.activeSlot = slot;
  p.reloadEndTick = 0;
  p.nextShotTick = Math.max(p.nextShotTick, tick + DRAW_TICKS);
}

export const activeWeapon = (p: PlayerConn): WeaponDef => getWeapon(loadoutWeaponId(loadoutOf(p)));

/** Helmets make armor absorb more of every hit. */
export const penVs = (victim: PlayerConn, pen: number): number => (victim.hasHelmet ? pen * HELMET_PEN_MULT : pen);
