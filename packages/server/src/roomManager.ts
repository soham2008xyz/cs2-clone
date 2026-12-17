import { randomInt } from 'node:crypto';
import type { BotDifficulty } from './bots/bot.js';
import { Room, type RoomTimings } from './room.js';
import type { SendBufferLimits } from './wsGuards.js';

export interface RoomMeta {
  code: string;
  map: string;
  backfillBots: boolean;
  botDifficulty: BotDifficulty;
}

const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // excludes ambiguous chars (0/O, 1/I)

function genCode(len = 4): string {
  let s = '';
  for (let i = 0; i < len; i++) s += CODE_CHARS[randomInt(CODE_CHARS.length)];
  return s;
}

export interface RoomListing {
  code: string;
  map: string;
  players: number;
  phase: string;
  full: boolean;
}

/** Default cap on live rooms; each one runs a 60 Hz tick loop. */
export const DEFAULT_MAX_ROOMS = 50;

/** Thrown by create() when the server already hosts the maximum number of rooms. */
export class RoomCapError extends Error {
  constructor() {
    super('too many rooms');
    this.name = 'RoomCapError';
  }
}

/** Grace period before an empty/bot-only room is reaped (covers create→join latency). */
const REAP_GRACE_MS = 60000;

/** Owns every live Room instance, keyed by a short join code. */
export class RoomManager {
  private readonly rooms = new Map<string, { room: Room; meta: RoomMeta; createdAt: number }>();

  private readonly maxRooms: number;
  private readonly sendLimits: SendBufferLimits | undefined;
  private readonly afkRounds: number;

  constructor(maxRooms = Infinity, sendLimits?: SendBufferLimits, afkRounds = 0) {
    this.maxRooms = maxRooms;
    this.sendLimits = sendLimits;
    this.afkRounds = afkRounds;
  }

  codes(): string[] {
    return [...this.rooms.keys()];
  }

  get size(): number {
    return this.rooms.size;
  }

  /** Throws RoomCapError at the cap (after dropping any rooms that are already reapable). */
  create(map: string, backfillBots: boolean, timings: Partial<RoomTimings> = {}, botDifficulty: BotDifficulty = 'normal'): RoomMeta {
    if (this.rooms.size >= this.maxRooms) this.reap();
    if (this.rooms.size >= this.maxRooms) throw new RoomCapError();
    let code = genCode();
    while (this.rooms.has(code)) code = genCode();
    const room = new Room(map, timings, undefined, this.sendLimits, this.afkRounds);
    if (backfillBots) {
      // a dropped human's slot is held for the reconnect window; a bot takes it only once that runs out
      room.onSlotExpired = (team) => {
        if (room.phase !== 'waiting' && !room.isFull) room.addBot(team, botDifficulty);
      };
    }
    room.start();
    const meta: RoomMeta = { code, map, backfillBots, botDifficulty };
    this.rooms.set(code, { room, meta, createdAt: Date.now() });
    return meta;
  }

  get(code: string): { room: Room; meta: RoomMeta } | undefined {
    return this.rooms.get(code.toUpperCase());
  }

  list(): RoomListing[] {
    return [...this.rooms.values()]
      .filter(({ room }) => room.players.size > 0)
      .map(({ room, meta }) => ({ code: meta.code, map: meta.map, players: room.players.size, phase: room.phase, full: !room.hasHumanSlot }));
  }

  /**
   * Stops and drops rooms with no human connections (empty or bots-only, e.g.
   * after backfill replaced every leaver). Slots held for a resume count as human. The grace window keeps freshly
   * created rooms alive until their creator's websocket join lands.
   */
  reap(): void {
    for (const [code, { room, createdAt }] of this.rooms) {
      const hasHuman = [...room.players.values()].some((p) => p.ws !== null || p.disconnectedAtTick !== undefined);
      if (!hasHuman && Date.now() - createdAt > REAP_GRACE_MS) {
        room.stop();
        this.rooms.delete(code);
      }
    }
  }
}
