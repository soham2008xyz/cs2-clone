import {
  BTN,
  canSeeBody,
  encode,
  MOLOTOV_RADIUS,
  PFLAG,
  type GameEvent,
  type GroundItem,
  type MatchSnap,
  type NadeSnap,
  type Occluder,
  type PlayerSnap,
  type RosterEntry,
  type SelfState,
  type SnapshotMsg,
  type Vec2,
  type ZoneSnap,
} from '@cs2d/shared';
import type { Room } from '../room.js';
import type { Sighting } from '../visibility.js';
import { actionDurationTicks } from './bomb.js';
import { buyingAllowed, buyTimeOpen } from './buy.js';
import { smokeRadius } from './grenades.js';
import { activeWeapon, slotOf, type ActiveNade, type GroundWeapon, type PlayerConn, type QueuedEvent } from './types.js';

const MAX_HELD_EVENTS = 512; // a slow reader is dropped after a few seconds anyway; this bounds memory until then

// ── snapshots and roster ────────────────────────────────────────────────────

function snapPlayers(room: Room): Map<number, PlayerSnap> {
  const snaps = new Map<number, PlayerSnap>();
  for (const p of room.players.values()) {
    let flags = 0;
    if (p.alive) flags |= PFLAG.ALIVE;
    if ((p.buttons & BTN.WALK) !== 0) flags |= PFLAG.WALKING;
    if (p.reloadEndTick > 0) flags |= PFLAG.RELOADING;
    if (p.hasBomb) flags |= PFLAG.HAS_BOMB;
    if (p.actionStartTick > 0) flags |= p.team === 'T' ? PFLAG.PLANTING : PFLAG.DEFUSING;
    snaps.set(p.id, [
      p.id,
      Math.round(p.pos.x * 10) / 10,
      Math.round(p.pos.y * 10) / 10,
      Math.round(p.aim * 1000) / 1000,
      Math.max(0, Math.ceil(p.hp)), // fire leaves fractional hp; a sliver still shows 1
      flags,
      activeWeapon(p).id,
    ]);
  }
  return snaps;
}

function matchSnap(room: Room, p: PlayerConn, bombVisible: boolean): MatchSnap {
  const m: MatchSnap = {
    ph: room.phase,
    end: Math.max(0, room.phaseEndTick - room.tick),
    rn: room.roundNumber,
    st: room.score.T,
    sct: room.score.CT,
  };
  if (buyTimeOpen(room)) m.bt = 1;
  if (room.bomb.mode === 'dropped' && bombVisible) m.bomb = [room.bomb.pos.x, room.bomb.pos.y, 0];
  if (room.bomb.mode === 'planted') m.bomb = [room.bomb.pos.x, room.bomb.pos.y, 1];
  if (p.actionStartTick > 0) {
    m.prog = Math.min(1, (room.tick - p.actionStartTick) / actionDurationTicks(room, p));
  }
  return m;
}

function selfState(room: Room, p: PlayerConn): SelfState {
  const slot = slotOf(p);
  const s: SelfState = {
    ammo: slot?.ammo ?? 0,
    reserve: slot?.reserve ?? 0,
    armor: p.armor,
    money: p.money,
    slot: p.activeSlot,
    weapon: activeWeapon(p).id,
    reload: p.reloadEndTick > 0 ? p.reloadEndTick - room.tick : 0,
  };
  if (p.primary) s.pw = p.primary.id;
  if (p.secondary) s.sw = p.secondary.id;
  const cd = p.nextShotTick - (room.tick + 1); // the next input runs on the next tick
  if (cd > 0) s.cd = cd;
  if (p.hasBomb) s.bomb = 1;
  if (p.hasKit) s.kit = 1;
  if (p.hasHelmet) s.helm = 1;
  if (buyingAllowed(room, p)) s.buy = 1;
  if (p.nades.length > 0) s.nades = p.nades;
  if (p.blindUntilTick > room.tick) s.blind = p.blindUntilTick - room.tick;
  return s;
}

/**
 * Where a recipient's eyes are. Alive: their own position. Dead: the teammate
 * they spectate (`sp` from the client), else the first living teammate.
 * Never the whole team, or a dead client could read every teammate's view.
 */
function vantagesFor(room: Room, p: PlayerConn): Vec2[] {
  if (p.alive) return [p.pos];
  const mates = [...room.players.values()].filter((q) => q.alive && q.team === p.team);
  const target = mates.find((q) => q.id === p.spectateId) ?? mates.at(0);
  return [target?.pos ?? p.pos];
}

function zoneSnaps(room: Room): ZoneSnap[] {
  return [
    ...[...room.smokes.values()].map(
      (s): ZoneSnap => [s.id, 'smoke', Math.round(s.pos.x), Math.round(s.pos.y), Math.round(smokeRadius(room, s)), Math.max(0, s.untilTick - room.tick)],
    ),
    ...[...room.fires.values()].map(
      (f): ZoneSnap => [f.id, 'fire', Math.round(f.pos.x), Math.round(f.pos.y), MOLOTOV_RADIUS, Math.max(0, f.untilTick - room.tick)],
    ),
  ];
}

/** The recipient's team and itself always; enemies only while seen (or in their grace window) and alive. */
function visiblePlayersFor(room: Room, p: PlayerConn, snaps: Map<number, PlayerSnap>, seen: Map<number, Sighting<PlayerSnap>>): PlayerSnap[] {
  const players: PlayerSnap[] = [];
  for (const q of room.players.values()) {
    if (q.team === p.team || q.id === p.id) {
      const own = snaps.get(q.id); // snaps holds every player
      if (own) players.push(own);
      continue;
    }
    const sighting = seen.get(q.id);
    if (sighting && (sighting.snap[5] & PFLAG.ALIVE) !== 0) players.push(sighting.snap);
  }
  return players;
}

function visibleItemsFor(room: Room, vantages: Vec2[], allItems: readonly [number, { weaponId: string; pos: Vec2 }][], smokes: Occluder[]): GroundItem[] {
  const items: GroundItem[] = [];
  for (const [id, it] of allItems) {
    if (canSeeBody(vantages, it.pos, room.map, smokes)) items.push([id, it.weaponId, Math.round(it.pos.x), Math.round(it.pos.y)]);
  }
  return items;
}

function visibleNadesFor(room: Room, p: PlayerConn, vantages: Vec2[], allNades: ActiveNade[], smokes: Occluder[]): NadeSnap[] {
  const nades: NadeSnap[] = [];
  for (const n of allNades) {
    if (n.ownerTeam === p.team || canSeeBody(vantages, n.pos, room.map, smokes)) {
      nades.push([n.id, n.kind, Math.round(n.pos.x), Math.round(n.pos.y)]);
    }
  }
  return nades;
}

/** Events addressed to the recipient (or to everyone), minus shots and throws by enemies it cannot see. */
function eventsFor(room: Room, p: PlayerConn, events: QueuedEvent[], seen: Map<number, Sighting<PlayerSnap>>): GameEvent[] {
  const ev: GameEvent[] = [];
  for (const e of events) {
    if (e.to !== undefined && e.to !== p.id) continue;
    if (e.src !== undefined) {
      const src = room.players.get(e.src);
      if (src && src.team !== p.team && !seen.get(src.id)?.live) continue; // hidden enemy's shot or throw
    }
    ev.push(e.ev);
  }
  return ev;
}

/** What every recipient's snapshot this tick is cut from. */
interface SnapshotFrame {
  snaps: Map<number, PlayerSnap>;
  smokes: Occluder[];
  allItems: [number, GroundWeapon][];
  allNades: ActiveNade[];
  zones: ZoneSnap[];
  events: QueuedEvent[];
}

/** Send each client only what it could see: its team, plus enemies in sight (fog of war enforced server-side). */
export function broadcastSnapshot(room: Room): void {
  const frame: SnapshotFrame = {
    snaps: snapPlayers(room),
    smokes: room.smokeOccluders, // one occluder list for every check this snapshot
    allItems: [...room.groundItems.entries()],
    allNades: [...room.activeNades.values()],
    zones: zoneSnaps(room),
    events: room.events,
  };
  room.events = [];
  for (const p of room.players.values()) {
    if (!p.ws) continue;
    if (room.backpressure.shouldSend(p.ws)) p.ws.send(encode(snapshotFor(room, p, frame)));
    else holdEvents(room, p, frame.events);
  }
}

/** Slow reader: skip it, as the next snapshot is full state; keep its one-shot events (capped) for then. */
function holdEvents(room: Room, p: PlayerConn, events: QueuedEvent[]): void {
  const held = [...(room.heldEvents.get(p) ?? []), ...events];
  room.heldEvents.set(p, held.slice(-MAX_HELD_EVENTS));
}

/** Enemies of `p` with their snaps, for the visibility check. */
function enemiesOf(room: Room, p: PlayerConn, snaps: Map<number, PlayerSnap>): { id: number; pos: Vec2; snap: PlayerSnap }[] {
  const enemies: { id: number; pos: Vec2; snap: PlayerSnap }[] = [];
  for (const q of room.players.values()) {
    const snap = snaps.get(q.id); // snaps holds every player
    if (q.team !== p.team && snap) enemies.push({ id: q.id, pos: q.pos, snap });
  }
  return enemies;
}

function snapshotFor(room: Room, p: PlayerConn, frame: SnapshotFrame): SnapshotMsg {
  const { snaps, smokes, events } = frame;
  const pending = room.heldEvents.get(p);
  room.heldEvents.delete(p);
  const vantages = vantagesFor(room, p);
  const seen = room.visibility.visible(p.id, vantages, enemiesOf(room, p, snaps), room.map, smokes, room.tick);

  const items = visibleItemsFor(room, vantages, frame.allItems, smokes);
  const nades = visibleNadesFor(room, p, vantages, frame.allNades, smokes);
  const bombVisible = room.bomb.mode !== 'dropped' || p.team === 'T' || canSeeBody(vantages, room.bomb.pos, room.map, smokes);
  const ev = eventsFor(room, p, pending ? [...pending, ...events] : events, seen);
  return {
    t: 's',
    k: room.tick,
    a: p.lastSeq,
    p: visiblePlayersFor(room, p, snaps, seen),
    m: matchSnap(room, p, bombVisible),
    ...(items.length ? { g: items } : {}),
    ...(nades.length ? { n: nades } : {}),
    ...(frame.zones.length ? { z: frame.zones } : {}),
    me: selfState(room, p),
    ...(ev.length ? { ev } : {}),
  };
}

export function broadcastRoster(room: Room): void {
  const roster: RosterEntry[] = [...room.players.values()].map((p) => ({
    id: p.id,
    name: p.name,
    team: p.team,
    k: p.kills,
    d: p.deaths,
    ...(p.ws === null && p.disconnectedAtTick === undefined ? { bot: 1 as const } : {}),
    ...(p.disconnectedAtTick === undefined ? {} : { dc: 1 as const }),
  }));
  for (const p of room.players.values()) {
    p.ws?.send(encode({ t: 'roster', players: roster }));
  }
}
