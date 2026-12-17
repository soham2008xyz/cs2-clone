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
  type Vec2,
  type ZoneSnap,
} from '@cs2d/shared';
import type { Room } from '../room.js';
import type { Sighting } from '../visibility.js';
import { actionDurationTicks } from './bomb.js';
import { buyingAllowed } from './buy.js';
import { smokeRadius } from './grenades.js';
import { activeWeapon, slotOf, type ActiveNade, type PlayerConn, type QueuedEvent } from './types.js';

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
  const target = mates.find((q) => q.id === p.spectateId) ?? mates[0];
  return [target ? target.pos : p.pos];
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
      players.push(snaps.get(q.id)!);
      continue;
    }
    const sighting = seen.get(q.id);
    if (sighting && (sighting.snap[5] & PFLAG.ALIVE) !== 0) players.push(sighting.snap);
  }
  return players;
}

function visibleItemsFor(room: Room, vantages: Vec2[], allItems: ReadonlyArray<[number, { weaponId: string; pos: Vec2 }]>, smokes: Occluder[]): GroundItem[] {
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

/** Send each client only what it could see: its team, plus enemies in sight (fog of war enforced server-side). */
export function broadcastSnapshot(room: Room): void {
  const snaps = snapPlayers(room);
  const smokes = room.smokeOccluders; // one occluder list for every check this snapshot
  const allItems = [...room.groundItems.entries()];
  const allNades = [...room.activeNades.values()];
  const zones = zoneSnaps(room);
  const events = room.events;
  room.events = [];
  for (const p of room.players.values()) {
    if (!p.ws) continue;
    if (!room.backpressure.shouldSend(p.ws)) {
      // slow reader: skip, the next snapshot is full state; keep its one-shot events (capped) for then
      const held = [...(room.heldEvents.get(p) ?? []), ...events];
      room.heldEvents.set(p, held.slice(-MAX_HELD_EVENTS));
      continue;
    }
    const pending = room.heldEvents.get(p);
    room.heldEvents.delete(p);
    const vantages = vantagesFor(room, p);
    const enemies = [...room.players.values()]
      .filter((q) => q.team !== p.team)
      .map((q) => ({ id: q.id, pos: q.pos, snap: snaps.get(q.id)! }));
    const seen = room.visibility.visible(p.id, vantages, enemies, room.map, smokes, room.tick);

    const players = visiblePlayersFor(room, p, snaps, seen);
    const items = visibleItemsFor(room, vantages, allItems, smokes);
    const nades = visibleNadesFor(room, p, vantages, allNades, smokes);
    const bombVisible = room.bomb.mode !== 'dropped' || p.team === 'T' || canSeeBody(vantages, room.bomb.pos, room.map, smokes);
    const ev = eventsFor(room, p, pending ? [...pending, ...events] : events, seen);
    p.ws.send(
      encode({
        t: 's',
        k: room.tick,
        a: p.lastSeq,
        p: players,
        m: matchSnap(room, p, bombVisible),
        ...(items.length ? { g: items } : {}),
        ...(nades.length ? { n: nades } : {}),
        ...(zones.length ? { z: zones } : {}),
        me: selfState(room, p),
        ...(ev.length ? { ev } : {}),
      }),
    );
  }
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
