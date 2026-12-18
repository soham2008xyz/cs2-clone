import type { InputMsg } from '@cs2d/shared';
import type { Room } from '../room.js';
import type { PlayerConn } from './types.js';

/** Aim changes below this (radians) are not activity for AFK purposes. */
const AFK_AIM_EPSILON = 0.001;
/** Close code for a human kicked as AFK; the socket's close (disconnectPlayer) frees the slot at once. */
export const AFK_CLOSE_CODE = 4009;

// ── AFK detection ───────────────────────────────────────────────────────────

/** As a round goes live: connected humans who are alive start it as idle. Dead or spectating rounds never count. */
export function markAfkCandidates(room: Room): void {
  for (const p of room.players.values()) {
    if (!p.ws || !p.alive) continue;
    const state = room.afk.get(p) ?? { rounds: 0, idleThisRound: false };
    state.idleThisRound = true;
    room.afk.set(p, state);
  }
}

/**
 * Called as a live round ends. Humans who were alive when it went live and changed no input
 * since get one more idle round; at `afkRounds` the socket closes, and disconnectPlayer frees the slot.
 */
export function countAfkRound(room: Room): void {
  if (room.afkRounds <= 0) return;
  for (const p of room.players.values()) {
    const state = room.afk.get(p);
    if (!p.ws || !state?.idleThisRound) continue;
    state.idleThisRound = false;
    if (++state.rounds < room.afkRounds) continue;
    state.rounds = 0;
    room.afkKicked.add(p);
    p.resumeToken = undefined; // a kick is not a dropped connection: no resume
    p.ws.close(AFK_CLOSE_CODE, 'afk');
  }
}

/**
 * Clients send an input every tick; only a change in buttons, slot or aim is activity. Aim counts only
 * while alive in live play: the client derives it from the camera, which moves on its own while
 * spectating or settling on a new spawn. Call before the input is applied to `p`.
 */
export function noteActivity(room: Room, p: PlayerConn, input: InputMsg): void {
  const aimPlaying = p.alive && (room.phase === 'live' || room.phase === 'planted');
  if (input.b !== p.buttons || input.w || (aimPlaying && Math.abs(input.a - p.aim) > AFK_AIM_EPSILON)) {
    const state = room.afk.get(p);
    if (state) Object.assign(state, { rounds: 0, idleThisRound: false });
  }
}
