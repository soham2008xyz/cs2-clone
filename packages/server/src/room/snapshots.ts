import {
  BTN,
  canSeeArea,
  canSeeBody,
  encode,
  MOLOTOV_RADIUS,
  PFLAG,
  PLAYER_RADIUS,
  TICK_RATE,
  type GameEvent,
  type GroundItem,
  type MatchSnap,
  type NadeSnap,
  type Occluder,
  type PlayerSnap,
  type RosterEntry,
  type SelfState,
  type SnapshotMsg,
  type TeamId,
  type Vec2,
  type ZoneSnap,
} from '@cs2d/shared';
import type { Room } from '../room.js';
import { coarse, type Sighting } from '../visibility.js';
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

/** The fuse to the whole second (rounded up, as the HUD shows it), so no client can time it to the tick. */
function phaseEnd(room: Room): number {
  const end = Math.max(0, room.phaseEndTick - room.tick);
  return room.phase === 'planted' ? Math.ceil(end / TICK_RATE) * TICK_RATE : end;
}

function matchSnap(room: Room, p: PlayerConn, bombVisible: boolean): MatchSnap {
  const m: MatchSnap = {
    ph: room.phase,
    end: phaseEnd(room),
    rn: room.roundNumber,
    st: room.score.T,
    sct: room.score.CT,
  };
  if (buyTimeOpen(room)) m.bt = 1;
  if (room.bomb.mode === 'dropped' && bombVisible) m.bomb = [room.bomb.pos.x, room.bomb.pos.y, 0];
  if (room.bomb.mode === 'planted') {
    const site = room.map.siteAt(room.bomb.pos.x, room.bomb.pos.y);
    if (site) m.bs = site;
    if (bombVisible) m.bomb = [room.bomb.pos.x, room.bomb.pos.y, 1];
    else m.bc = [coarse(room.bomb.pos.x), coarse(room.bomb.pos.y)]; // the beep still carries, from a rough spot
  }
  if (p.actionStartTick > 0) {
    m.prog = Math.min(1, (room.tick - p.actionStartTick) / actionDurationTicks(room, p));
  }
  return m;
}

function selfState(room: Room, p: PlayerConn): SelfState {
  const slot = slotOf(p);
  return {
    ammo: slot?.ammo ?? 0,
    reserve: slot?.reserve ?? 0,
    armor: p.armor,
    money: p.money,
    slot: p.activeSlot,
    weapon: activeWeapon(p).id,
    reload: p.reloadEndTick > 0 ? p.reloadEndTick - room.tick : 0,
    ...loadoutExtras(p),
    ...timerExtras(room, p),
  };
}

/** Optional loadout fields, sent only when set to keep snapshots small. */
function loadoutExtras(p: PlayerConn): Partial<SelfState> {
  const x: Partial<SelfState> = {};
  if (p.primary) x.pw = p.primary.id;
  if (p.secondary) x.sw = p.secondary.id;
  if (p.hasBomb) x.bomb = 1;
  if (p.hasKit) x.kit = 1;
  if (p.hasHelmet) x.helm = 1;
  if (p.nades.length > 0) x.nades = p.nades;
  return x;
}

/** Optional timing fields (fire cooldown, buy window, flash), sent only when active. */
function timerExtras(room: Room, p: PlayerConn): Partial<SelfState> {
  const x: Partial<SelfState> = {};
  const cd = p.nextShotTick - (room.tick + 1); // the next input runs on the next tick
  if (cd > 0) x.cd = cd;
  if (buyingAllowed(room, p)) x.buy = 1;
  if (p.blindUntilTick > room.tick) x.blind = p.blindUntilTick - room.tick;
  return x;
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

/** A smoke or fire patch, with what the per-recipient check needs. */
interface ZoneInfo {
  snap: ZoneSnap;
  pos: Vec2;
  radius: number;
  team?: TeamId;
}

function allZones(room: Room): ZoneInfo[] {
  const zones: ZoneInfo[] = [];
  for (const s of room.smokes.values()) {
    const radius = smokeRadius(room, s);
    const snap: ZoneSnap = [s.id, 'smoke', Math.round(s.pos.x), Math.round(s.pos.y), Math.round(radius), Math.max(0, s.untilTick - room.tick)];
    zones.push({ snap, pos: s.pos, radius, team: s.ownerTeam });
  }
  for (const f of room.fires.values()) {
    const snap: ZoneSnap = [f.id, 'fire', Math.round(f.pos.x), Math.round(f.pos.y), MOLOTOV_RADIUS, Math.max(0, f.untilTick - room.tick)];
    zones.push({ snap, pos: f.pos, radius: MOLOTOV_RADIUS, team: f.ownerTeam });
  }
  return zones;
}

/** Zones of the recipient's team, plus any it can see some part of (once seen, kept until it ends). */
function visibleZonesFor(room: Room, p: PlayerConn, vantages: Vec2[], zones: ZoneInfo[], smokes: Occluder[]): ZoneSnap[] {
  const out: ZoneSnap[] = [];
  for (const z of zones) {
    const key = `zone:${z.snap[0]}`;
    if (z.team === p.team || room.known.has(p.id, key)) {
      out.push(z.snap);
    } else if (canSeeArea(vantages, z.pos, z.radius, room.map, smokes, z.snap[1] === 'smoke')) {
      room.known.add(p.id, key);
      out.push(z.snap);
    }
  }
  return out;
}

/** May `p` see where the bomb is? Carried: no position is sent anyway. */
function bombVisibleTo(room: Room, p: PlayerConn, vantages: Vec2[], smokes: Occluder[]): boolean {
  switch (room.bomb.mode) {
    case 'dropped':
      return p.team === 'T' || canSeeBody(vantages, room.bomb.pos, room.map, smokes);
    case 'planted':
      return plantedBombKnown(room, p, vantages, smokes);
    default:
      return true;
  }
}

/** Ts always know where their bomb is; a CT once a vantage has seen it (kept for the round). */
function plantedBombKnown(room: Room, p: PlayerConn, vantages: Vec2[], smokes: Occluder[]): boolean {
  if (p.team === 'T' || room.known.has(p.id, 'bomb')) return true;
  if (!canSeeArea(vantages, room.bomb.pos, PLAYER_RADIUS, room.map, smokes)) return false;
  room.known.add(p.id, 'bomb');
  return true;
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

/**
 * Events addressed to the recipient (or to everyone), minus shots and throws by enemies it cannot see.
 * A positional world event (`sight`) out of view becomes its `hidden` form: a coarse sound, or nothing.
 */
function eventsFor(room: Room, p: PlayerConn, events: QueuedEvent[], seen: Map<number, Sighting<PlayerSnap>>, vantages: Vec2[], smokes: Occluder[]): GameEvent[] {
  const ev: GameEvent[] = [];
  for (const e of events) {
    if (e.to !== undefined && e.to !== p.id) continue;
    if (fromHiddenEnemy(room, p, e, seen)) continue;
    pushSighted(ev, room, p, e, vantages, smokes);
  }
  return ev;
}

/** A shot or throw by an enemy the recipient cannot see. */
function fromHiddenEnemy(room: Room, p: PlayerConn, e: QueuedEvent, seen: Map<number, Sighting<PlayerSnap>>): boolean {
  if (e.src === undefined) return false;
  const src = room.players.get(e.src);
  return src !== undefined && src.team !== p.team && !seen.get(src.id)?.live;
}

/** Push the event itself, or for a positional world event out of the recipient's view, its hidden form (if any). */
function pushSighted(ev: GameEvent[], room: Room, p: PlayerConn, e: QueuedEvent, vantages: Vec2[], smokes: Occluder[]): void {
  const sight = e.sight;
  if (!sight || sight.team === p.team || canSeeArea(vantages, sight.pos, sight.radius, room.map, smokes, sight.ownSmoke)) ev.push(e.ev);
  else if (sight.hidden) ev.push(sight.hidden);
}

/** What every recipient's snapshot this tick is cut from. */
interface SnapshotFrame {
  snaps: Map<number, PlayerSnap>;
  smokes: Occluder[];
  allItems: [number, GroundWeapon][];
  allNades: ActiveNade[];
  zones: ZoneInfo[];
  events: QueuedEvent[];
}

/** Send each client only what it could see: its team, plus enemies in sight (fog of war enforced server-side). */
export function broadcastSnapshot(room: Room): void {
  const frame: SnapshotFrame = {
    snaps: snapPlayers(room),
    smokes: room.smokeOccluders, // one occluder list for every check this snapshot
    allItems: [...room.groundItems.entries()],
    allNades: [...room.activeNades.values()],
    zones: allZones(room),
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
  const zones = visibleZonesFor(room, p, vantages, frame.zones, smokes);
  const bombVisible = bombVisibleTo(room, p, vantages, smokes);
  const ev = eventsFor(room, p, pending ? [...pending, ...events] : events, seen, vantages, smokes);
  return {
    t: 's',
    k: room.tick,
    a: p.lastSeq,
    p: visiblePlayersFor(room, p, snaps, seen),
    m: matchSnap(room, p, bombVisible),
    ...(items.length ? { g: items } : {}),
    ...(nades.length ? { n: nades } : {}),
    ...(zones.length ? { z: zones } : {}),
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
