import { describe, expect, it } from 'vitest';
import { loadLimitsConfig } from '../src/limitsConfig.js';

describe('loadLimitsConfig', () => {
  it('uses defaults and trusts no proxy outside Render', () => {
    expect(loadLimitsConfig({})).toEqual({
      maxRooms: 50,
      createBurst: 10,
      createPerMin: 6,
      maxIdleRoomsPerIp: 3,
      emptyRoomGraceMs: 20000,
      trustedProxyHops: 0,
      heartbeatMs: 10000,
      joinTimeoutMs: 10000,
      maxConnsPerIp: 8,
      sendBufferBytes: 256 * 1024,
      sendBufferKickMs: 5000,
      afkRounds: 2,
    });
  });

  it('trusts one proxy hop on Render', () => {
    expect(loadLimitsConfig({ RENDER: 'true' }).trustedProxyHops).toBe(1);
  });

  it('lets env vars override every value, and ignores bad ones', () => {
    expect(
      loadLimitsConfig({
        CS2D_MAX_ROOMS: '7',
        CS2D_CREATE_BURST: '2',
        CS2D_CREATE_PER_MIN: '3',
        CS2D_MAX_IDLE_ROOMS_PER_IP: '10',
        CS2D_EMPTY_ROOM_GRACE_MS: '11',
        CS2D_TRUSTED_PROXY_HOPS: '2',
        CS2D_HEARTBEAT_MS: '4',
        CS2D_JOIN_TIMEOUT_MS: '5',
        CS2D_MAX_CONNS_PER_IP: '6',
        CS2D_SEND_BUFFER_BYTES: '8',
        CS2D_SEND_BUFFER_KICK_MS: '9',
        CS2D_AFK_ROUNDS: '0',
        RENDER: 'true',
      }),
    ).toEqual({
      maxRooms: 7,
      createBurst: 2,
      createPerMin: 3,
      maxIdleRoomsPerIp: 10,
      emptyRoomGraceMs: 11,
      trustedProxyHops: 2,
      heartbeatMs: 4,
      joinTimeoutMs: 5,
      maxConnsPerIp: 6,
      sendBufferBytes: 8,
      sendBufferKickMs: 9,
      afkRounds: 0,
    });
    expect(loadLimitsConfig({ CS2D_MAX_ROOMS: 'lots' }).maxRooms).toBe(50);
  });
});
