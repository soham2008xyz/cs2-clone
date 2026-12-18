import { PROTOCOL_VERSION, type JoinMsg } from '@cs2d/shared';
import type { SessionConfig } from '../session.js';

/** Waits before each retry of a dropped connection; its length is the retry budget. */
const RECONNECT_DELAYS_MS = [1000, 2000, 4000];
export const MAX_RECONNECT_ATTEMPTS = RECONNECT_DELAYS_MS.length;

/** Server closes that are deliberate (see server/src/app.ts): retrying would just fail again. */
const FINAL_CLOSE_CODES = new Set([
  4001, // resumed elsewhere: another tab took this slot, retrying would just take it back
  4003, // room full
  4004, // room not found
  4009, // kicked as AFK; rejoining would take the slot right back
  4010, // protocol mismatch: only a page reload fetches a client the server accepts
  1008, // rate limit exceeded
]);

export function shouldReconnect(code: number): boolean {
  return !FINAL_CLOSE_CODES.has(code);
}

/** Delay before retry number `attempt` (0-based), or null once the budget is spent. */
export function reconnectDelay(attempt: number): number | null {
  if (attempt < 0) return null;
  return RECONNECT_DELAYS_MS.at(attempt) ?? null;
}

/**
 * The join message for both the first connect and every rejoin. `rt` is the resume
 * token from the last `welcome` in this room: the server uses it to hand back the
 * held slot (same id, team, money, K/D) instead of seating a fresh player.
 */
export function joinMessage(identity: Pick<SessionConfig, 'name' | 'team'>, rt?: string): JoinMsg {
  const msg: JoinMsg = { t: 'join', name: identity.name, team: identity.team, pv: PROTOCOL_VERSION };
  if (rt) msg.rt = rt;
  return msg;
}
