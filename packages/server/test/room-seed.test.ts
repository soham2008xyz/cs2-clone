import { describe, expect, it } from 'vitest';
import { Room } from '../src/room.js';

describe('room RNG seeding', () => {
  it('gives two default rooms different first draws', () => {
    const a = new Room('testarena');
    const b = new Room('testarena');
    expect(a.rng()).not.toBe(b.rng());
    expect(a.spreadRng()).not.toBe(b.spreadRng());
  });

  it('repeats both streams for the same explicit seed', () => {
    const a = new Room('testarena', {}, undefined, undefined, 0, 1234);
    const b = new Room('testarena', {}, undefined, undefined, 0, 1234);
    const draw = (r: Room) => [r.rng(), r.rng(), r.spreadRng(), r.spreadRng()];
    expect(draw(a)).toEqual(draw(b));
  });

  it('keeps the spread stream apart from the event stream', () => {
    const r = new Room('testarena', {}, undefined, undefined, 0, 1234);
    const events = Array.from({ length: 8 }, () => r.rng());
    const spread = Array.from({ length: 8 }, () => r.spreadRng());
    expect(spread).not.toEqual(events);
  });
});
