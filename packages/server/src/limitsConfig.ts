import { DEFAULT_MAX_ROOMS } from './roomManager.js';
import { envInt } from './serverUtils.js';

export interface LimitsConfig {
  maxRooms: number;
  createBurst: number; // rooms one IP can create back to back
  createPerMin: number; // sustained rooms per minute per IP
  maxIdleRoomsPerIp: number; // live rooms one IP created that no human has joined (0 = no cap)
  emptyRoomGraceMs: number; // reap grace for rooms no human has joined (0 = same as joined rooms, 60 s)
  trustedProxyHops: number;
  heartbeatMs: number; // ping interval; a socket that misses one round's pong is terminated (0 = off)
  joinTimeoutMs: number; // close a socket that has not sent `join` by then (0 = off)
  maxConnsPerIp: number; // open websockets per address (0 = no cap)
  sendBufferBytes: number; // skip snapshots while a socket's send queue is over this (0 = off)
  sendBufferKickMs: number; // terminate a socket that stays over sendBufferBytes this long (0 = never)
  afkRounds: number; // full live rounds with no input change before a human is kicked (0 = off)
}

/**
 * Reads the room, rate and connection caps from env. Render terminates TLS at
 * its proxy, which appends the peer address to x-forwarded-for; elsewhere the
 * header is forgeable, so no hops are trusted unless configured.
 */
export function loadLimitsConfig(env: Record<string, string | undefined>): LimitsConfig {
  return {
    maxRooms: envInt(env, 'CS2D_MAX_ROOMS', DEFAULT_MAX_ROOMS),
    createBurst: envInt(env, 'CS2D_CREATE_BURST', 10),
    createPerMin: envInt(env, 'CS2D_CREATE_PER_MIN', 6),
    maxIdleRoomsPerIp: envInt(env, 'CS2D_MAX_IDLE_ROOMS_PER_IP', 3),
    emptyRoomGraceMs: envInt(env, 'CS2D_EMPTY_ROOM_GRACE_MS', 20000),
    trustedProxyHops: envInt(env, 'CS2D_TRUSTED_PROXY_HOPS', env.RENDER ? 1 : 0),
    heartbeatMs: envInt(env, 'CS2D_HEARTBEAT_MS', 10000),
    joinTimeoutMs: envInt(env, 'CS2D_JOIN_TIMEOUT_MS', 10000),
    maxConnsPerIp: envInt(env, 'CS2D_MAX_CONNS_PER_IP', 8),
    sendBufferBytes: envInt(env, 'CS2D_SEND_BUFFER_BYTES', 256 * 1024),
    sendBufferKickMs: envInt(env, 'CS2D_SEND_BUFFER_KICK_MS', 5000),
    afkRounds: envInt(env, 'CS2D_AFK_ROUNDS', 2),
  };
}
