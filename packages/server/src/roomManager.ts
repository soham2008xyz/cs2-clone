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

/** Thrown by create() when the creator's IP already holds its cap of rooms no human has joined. */
export class IdleRoomCapError extends Error {
  readonly retryAfterSec: number;

  constructor(retryAfterSec: number) {
    super('too many empty rooms');
    this.retryAfterSec = retryAfterSec;
    this.name = 'IdleRoomCapError';
  }
}

/** Grace period before an empty/bot-only room is reaped (covers create→join latency). */
const REAP_GRACE_MS = 60000;

export interface IdleRoomLimits {
  maxIdleRoomsPerIp?: number; // live rooms per creator IP that no human has joined yet (0 = no cap)
  emptyRoomGraceMs?: number; // reap grace for rooms no human has joined (0 = use REAP_GRACE_MS)
  now?: () => number;
}

/** Owns every live Room instance, keyed by a short join code. */
export class RoomManager {
  private readonly rooms = new Map<string, { room: Room; meta: RoomMeta; createdAt: number; creatorIp: string | undefined }>();

  private readonly maxRooms: number;
  private readonly sendLimits: SendBufferLimits | undefined;
  private readonly maxIdleRoomsPerIp: number;
  private readonly emptyRoomGraceMs: number;
  private readonly now: () => number;
  private readonly afkRounds: number;

  constructor(maxRooms = Infinity, sendLimits?: SendBufferLimits, idle: IdleRoomLimits = {}, afkRounds = 0) {
    this.maxRooms = maxRooms;
    this.sendLimits = sendLimits;
    this.maxIdleRoomsPerIp = idle.maxIdleRoomsPerIp ?? 0;
    const grace = idle.emptyRoomGraceMs ?? 0;
    this.emptyRoomGraceMs = grace > 0 ? grace : REAP_GRACE_MS; // 0 = off: same grace as joined rooms
    this.now = idle.now ?? (() => Date.now());
    this.afkRounds = afkRounds;
  }

  codes(): string[] {
    return [...this.rooms.keys()];
  }

  get size(): number {
    return this.rooms.size;
  }

  /**
   * Throws IdleRoomCapError when `creatorIp` already holds its cap of rooms no
   * human has joined, and RoomCapError at the global cap (both checked after
   * dropping any rooms that are already reapable).
   */
  create(map: string, backfillBots: boolean, timings: Partial<RoomTimings> = {}, botDifficulty: BotDifficulty = 'normal', creatorIp?: string): RoomMeta {
    if (creatorIp !== undefined) this.checkIdleCap(creatorIp);
    if (this.rooms.size >= this.maxRooms) this.reap();
    if (this.rooms.size >= this.maxRooms) throw new RoomCapError();
    let code = genCode();
    while (this.rooms.has(code)) code = genCode();
    const room = new Room(map, timings, undefined, this.sendLimits, this.afkRounds);
    if (backfillBots) {
      // a dropped human's slot is held for the reconnect window; a bot takes it only once that runs out
      // the bot goes to the smaller side, which is not always the leaver's
      room.onSlotExpired = () => {
        if (room.phase !== 'waiting' && !room.isFull) room.addBot(undefined, botDifficulty);
      };
    }
    room.start();
    const meta: RoomMeta = { code, map, backfillBots, botDifficulty };
    this.rooms.set(code, { room, meta, createdAt: this.now(), creatorIp });
    return meta;
  }

  /** Throws IdleRoomCapError if `ip` holds its cap of never-joined rooms, after reaping any that are due. */
  private checkIdleCap(ip: string): void {
    if (this.maxIdleRoomsPerIp <= 0) return;
    let idle = this.idleRoomsOf(ip);
    if (idle.length >= this.maxIdleRoomsPerIp) {
      this.reap();
      idle = this.idleRoomsOf(ip);
    }
    if (idle.length >= this.maxIdleRoomsPerIp) {
      const oldest = Math.min(...idle.map((e) => e.createdAt));
      throw new IdleRoomCapError(Math.max(1, Math.ceil((oldest + this.emptyRoomGraceMs - this.now()) / 1000)));
    }
  }

  /** Live rooms made from `ip` that no human has joined yet. */
  private idleRoomsOf(ip: string): { createdAt: number }[] {
    return [...this.rooms.values()].filter((e) => e.creatorIp === ip && !e.room.hadHuman);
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
   * created rooms alive until their creator's websocket join lands; rooms no human has ever joined get the
   * shorter emptyRoomGraceMs.
   */
  reap(): void {
    for (const [code, { room, createdAt }] of this.rooms) {
      const hasHuman = [...room.players.values()].some((p) => p.ws !== null || p.disconnectedAtTick !== undefined);
      const grace = room.hadHuman ? REAP_GRACE_MS : this.emptyRoomGraceMs;
      if (!hasHuman && this.now() - createdAt > grace) {
        room.stop();
        this.rooms.delete(code);
      }
    }
  }
}
