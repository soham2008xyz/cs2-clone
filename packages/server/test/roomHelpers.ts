// Shared setup for the room*.test.ts files split out of room.test.ts.
import type { WebSocket } from 'ws';
import { BTN, TICK_RATE, type GameEvent, type SnapshotMsg, type TeamId } from '@cs2d/shared';
import { Room, type PlayerConn } from '../src/room.js';

// Fast timings (seconds); sec() rounds to ticks: freeze=3, plant=6, defuse=12, roundEnd=6, bomb=60.
export const FAST = { freeze: 0.05, round: 5, bomb: 1, plant: 0.1, defuse: 0.2, defuseKit: 0.1, roundEnd: 0.1 };

/** Private internals the tests poke at (TS `private` is compile-time only). */
interface NadeLike {
  id: number;
  kind: string;
  pos: { x: number; y: number };
  vel: { x: number; y: number };
  fuseTick: number;
  bornTick: number;
  ownerId: number;
  ownerTeam: TeamId;
}

export interface RoomInternals {
  step(): void;
  startRound(): void;
  streaks: { T: number; CT: number };
  fires: Map<number, { id: number; kind: string; pos: { x: number; y: number }; untilTick: number; ownerId: number; ownerTeam: TeamId }>;
  activeNades: Map<number, NadeLike>;
  smokes: Map<number, unknown>;
  groundItems: Map<number, { weaponId: string; pos: { x: number; y: number }; ammo: number; reserve: number; blockedFor: number }>;
  bomb: { mode: string; pos: { x: number; y: number }; carrierId: number; explodeTick: number };
  phaseEndTick: number;
  roundNumber: number;
  afterRoundEnd(): void;
}

/** switchSlot's draw delay: a grenade drawn this many ticks ago can be thrown. */
export const DRAW_TICKS = Math.round(0.25 * TICK_RATE);

export const guts = (r: Room): RoomInternals => r as unknown as RoomInternals;
export const step = (r: Room, n = 1): void => {
  for (let i = 0; i < n; i++) guts(r).step();
};
export const stepUntil = (r: Room, cond: () => boolean, cap = 800): void => {
  for (let i = 0; i < cap && !cond(); i++) guts(r).step();
  if (!cond()) throw new Error('stepUntil: condition not reached');
};

/** Fake websocket that records every server message (for event assertions). */
export function fakeWs(): { msgs: Record<string, unknown>[]; ws: WebSocket } {
  const msgs: Record<string, unknown>[] = [];
  return { msgs, ws: { send: (raw: string) => msgs.push(JSON.parse(raw)) } as unknown as WebSocket };
}

export const killEvents = (msgs: Record<string, unknown>[]): Extract<GameEvent, { e: 'kill' }>[] =>
  msgs
    .filter((m): m is Record<string, unknown> & SnapshotMsg => m.t === 's')
    .flatMap((m) => m.ev ?? [])
    .filter((ev): ev is Extract<GameEvent, { e: 'kill' }> => ev.e === 'kill');

/** Per-room input feeder with automatic sequence numbers. */
export function feeder(room: Room) {
  const seqs = new Map<number, number>();
  return (id: number, b: number, extra: { a?: number; w?: number } = {}): void => {
    const s = (seqs.get(id) ?? 0) + 1;
    seqs.set(id, s);
    room.handleInput(id, { t: 'i', s, b, a: extra.a ?? 0, ...(extra.w !== undefined ? { w: extra.w } : {}) });
  };
}

export function liveRoom(): { room: Room; send: ReturnType<typeof feeder> } {
  const room = new Room('testarena', FAST);
  return { room, send: feeder(room) };
}

export const plantBomb = (room: Room, send: ReturnType<typeof feeder>, t: PlayerConn): void => {
  t.pos = { ...room.map.siteCenters.A! };
  stepUntil(
    room,
    () => {
      send(t.id, BTN.USE);
      return room.phase === 'planted';
    },
    60,
  );
};
