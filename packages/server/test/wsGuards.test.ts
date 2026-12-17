import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WebSocket } from 'ws';
import { Heartbeat, IpConnectionCounter, SendBackpressure } from '../src/wsGuards.js';

/** Just enough of a ws socket for the guards: events, ping, terminate and a settable bufferedAmount. */
function fakeSocket(bufferedAmount = 0) {
  const ws = Object.assign(new EventEmitter(), {
    bufferedAmount,
    ping: vi.fn(),
    terminate: vi.fn(),
  });
  return ws as typeof ws & WebSocket;
}

describe('IpConnectionCounter', () => {
  it('allows up to the cap per address and frees a slot on release', () => {
    const c = new IpConnectionCounter(2);
    expect(c.tryAcquire('a')).toBe(true);
    expect(c.tryAcquire('a')).toBe(true);
    expect(c.tryAcquire('a')).toBe(false);
    expect(c.tryAcquire('b')).toBe(true); // other addresses are counted separately
    c.release('a');
    expect(c.tryAcquire('a')).toBe(true);
  });

  it('forgets an address once its last connection is released', () => {
    const c = new IpConnectionCounter(1);
    c.tryAcquire('a');
    c.release('a');
    c.release('a'); // an extra release must not go negative and grant a spare slot
    expect(c.size).toBe(0);
    expect(c.tryAcquire('a')).toBe(true);
    expect(c.tryAcquire('a')).toBe(false);
  });

  it('treats a cap of 0 as no limit', () => {
    const c = new IpConnectionCounter(0);
    for (let i = 0; i < 100; i++) expect(c.tryAcquire('a')).toBe(true);
  });
});

describe('Heartbeat', () => {
  afterEach(() => vi.useRealTimers());

  it('pings every client, then terminates one that did not pong before the next round', () => {
    const alive = fakeSocket();
    const dead = fakeSocket();
    const hb = new Heartbeat(() => [alive, dead], 0);
    hb.track(alive);
    hb.track(dead);

    hb.sweep();
    expect(alive.ping).toHaveBeenCalledTimes(1);
    expect(dead.ping).toHaveBeenCalledTimes(1);
    alive.emit('pong');

    hb.sweep();
    expect(alive.terminate).not.toHaveBeenCalled();
    expect(alive.ping).toHaveBeenCalledTimes(2);
    expect(dead.terminate).toHaveBeenCalledTimes(1);
  });

  it('runs on its interval until stopped', () => {
    vi.useFakeTimers();
    const ws = fakeSocket();
    const hb = new Heartbeat(() => [ws], 1000);
    hb.track(ws);
    vi.advanceTimersByTime(1000);
    expect(ws.ping).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1000);
    expect(ws.terminate).toHaveBeenCalledTimes(1);
    hb.stop();
    vi.advanceTimersByTime(5000);
    expect(ws.ping).toHaveBeenCalledTimes(1);
  });

  it('does not schedule anything when the interval is 0', () => {
    vi.useFakeTimers();
    const ws = fakeSocket();
    new Heartbeat(() => [ws], 0).track(ws);
    vi.advanceTimersByTime(60000);
    expect(ws.ping).not.toHaveBeenCalled();
  });
});

describe('SendBackpressure', () => {
  it('lets a client with a small buffer through', () => {
    const bp = new SendBackpressure({ maxBytes: 1000, kickMs: 100 }, () => 0);
    expect(bp.shouldSend(fakeSocket(999))).toBe(true);
  });

  it('skips a client over the threshold, and resumes once it drains', () => {
    let now = 0;
    const bp = new SendBackpressure({ maxBytes: 1000, kickMs: 100 }, () => now);
    const ws = fakeSocket(5000);
    expect(bp.shouldSend(ws)).toBe(false);
    now = 50;
    ws.bufferedAmount = 0;
    expect(bp.shouldSend(ws)).toBe(true);
    now = 120; // the over-limit stretch restarted, so no kick yet
    ws.bufferedAmount = 5000;
    expect(bp.shouldSend(ws)).toBe(false);
    expect(ws.terminate).not.toHaveBeenCalled();
  });

  it('terminates a client that stays over the threshold for kickMs', () => {
    let now = 0;
    const bp = new SendBackpressure({ maxBytes: 1000, kickMs: 100 }, () => now);
    const ws = fakeSocket(5000);
    bp.shouldSend(ws);
    now = 99;
    bp.shouldSend(ws);
    expect(ws.terminate).not.toHaveBeenCalled();
    now = 100;
    expect(bp.shouldSend(ws)).toBe(false);
    expect(ws.terminate).toHaveBeenCalledTimes(1);
  });

  it('never skips when maxBytes is 0, and never kicks when kickMs is 0', () => {
    expect(new SendBackpressure({ maxBytes: 0, kickMs: 1 }, () => 0).shouldSend(fakeSocket(1e9))).toBe(true);
    let now = 0;
    const bp = new SendBackpressure({ maxBytes: 10, kickMs: 0 }, () => now);
    const ws = fakeSocket(1e9);
    bp.shouldSend(ws);
    now = 1e9;
    expect(bp.shouldSend(ws)).toBe(false);
    expect(ws.terminate).not.toHaveBeenCalled();
  });
});
