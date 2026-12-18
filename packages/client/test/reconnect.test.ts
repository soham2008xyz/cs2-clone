import { PROTOCOL_VERSION } from '@cs2d/shared';
import { describe, expect, it } from 'vitest';
import { joinMessage, MAX_RECONNECT_ATTEMPTS, reconnectDelay, shouldReconnect } from '../src/net/reconnect.js';

describe('shouldReconnect', () => {
  it.each([4001, 4003, 4004, 4009, 4010, 1008])('gives up on deliberate server close %i', (code) => {
    expect(shouldReconnect(code)).toBe(false);
  });

  it.each([1006, 1001, 1011, 1000])('retries an unexpected close %i', (code) => {
    expect(shouldReconnect(code)).toBe(true);
  });
});

describe('reconnectDelay', () => {
  it('backs off with each attempt', () => {
    const delays = Array.from({ length: MAX_RECONNECT_ATTEMPTS }, (_, i) => reconnectDelay(i)!);
    expect(delays).toHaveLength(3);
    for (let i = 1; i < delays.length; i++) expect(delays[i]).toBeGreaterThan(delays[i - 1]);
    expect(delays[0]).toBeGreaterThan(0);
  });

  it('returns null once the attempts are used up', () => {
    expect(reconnectDelay(MAX_RECONNECT_ATTEMPTS)).toBeNull();
    expect(reconnectDelay(MAX_RECONNECT_ATTEMPTS + 5)).toBeNull();
    expect(reconnectDelay(-1)).toBeNull();
  });
});

describe('joinMessage', () => {
  it('builds the join message from the session identity', () => {
    expect(joinMessage({ name: 'Me', team: 'CT' })).toEqual({ t: 'join', name: 'Me', team: 'CT', pv: PROTOCOL_VERSION });
    expect(joinMessage({ name: 'Me' })).toEqual({ t: 'join', name: 'Me', team: undefined, pv: PROTOCOL_VERSION });
  });

  it('adds the resume token when there is one', () => {
    expect(joinMessage({ name: 'Me', team: 'T' }, 'tok')).toEqual({ t: 'join', name: 'Me', team: 'T', pv: PROTOCOL_VERSION, rt: 'tok' });
    expect(joinMessage({ name: 'Me', team: 'T' }, undefined)).toEqual({ t: 'join', name: 'Me', team: 'T', pv: PROTOCOL_VERSION });
  });
});
