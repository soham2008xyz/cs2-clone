import { describe, expect, it } from 'vitest';
import { TICK_RATE } from '@cs2d/shared';
import { FixedStepLoop, MAX_CATCHUP_MS, POLL_MS, type TickClock } from '../src/tickLoop.js';
import { Room } from '../src/room.js';

/** Manual clock: time moves only when the test says so, and timers fire only from `advance`. */
class FakeClock implements TickClock {
  t = 1000;
  private readonly timers = new Map<number, { fn: () => void; ms: number; next: number }>();
  private nextHandle = 1;

  now(): number {
    return this.t;
  }

  setInterval(fn: () => void, ms: number): number {
    const h = this.nextHandle++;
    this.timers.set(h, { fn, ms, next: this.t + ms });
    return h;
  }

  clearInterval(handle: unknown): void {
    this.timers.delete(handle as number);
  }

  get active(): number {
    return this.timers.size;
  }

  /** Move time forward, firing every interval when it comes due (like a healthy event loop). */
  advance(ms: number): void {
    const end = this.t + ms;
    for (;;) {
      let due: { fn: () => void; ms: number; next: number } | null = null;
      for (const timer of this.timers.values()) if (timer.next <= end && (!due || timer.next < due.next)) due = timer;
      if (!due) break;
      this.t = due.next;
      due.next += due.ms;
      due.fn();
    }
    this.t = end;
  }

  /** The event loop was blocked: time jumps and timers fire once afterwards, not once per missed slot. */
  stall(ms: number): void {
    this.t += ms;
    for (const timer of this.timers.values()) timer.next = this.t;
    this.advance(0);
  }
}

const setup = (): { clock: FakeClock; loop: FixedStepLoop; ticks: () => number } => {
  const clock = new FakeClock();
  let n = 0;
  const loop = new FixedStepLoop(() => n++, clock);
  loop.start();
  return { clock, loop, ticks: () => n };
};

describe('FixedStepLoop', () => {
  it('runs exactly 600 ticks in 10 s of time', () => {
    const { clock, ticks } = setup();
    clock.advance(10_000);
    expect(ticks()).toBe(10 * TICK_RATE);
  });

  it('keeps the long-run rate exact even when the poll timer drifts', () => {
    const clock = new FakeClock();
    let n = 0;
    const loop = new FixedStepLoop(() => n++, clock, 7); // poll period unrelated to the tick period
    loop.start();
    clock.advance(10_000);
    expect(n).toBeGreaterThanOrEqual(599);
    expect(n).toBeLessThanOrEqual(600);
  });

  it('catches up 6 ticks after a 100 ms stall', () => {
    const { clock, ticks } = setup();
    clock.advance(1000);
    const before = ticks();
    clock.stall(100);
    expect(ticks() - before).toBe(6);
    clock.advance(1000);
    expect(ticks()).toBe(Math.round(2.1 * TICK_RATE));
  });

  it('caps catch-up after a 5 s stall instead of bursting 300 ticks', () => {
    const { clock, ticks } = setup();
    clock.advance(1000);
    const before = ticks();
    clock.stall(5000);
    const burst = ticks() - before;
    expect(burst).toBe(Math.floor((MAX_CATCHUP_MS * TICK_RATE) / 1000));
    expect(burst).toBeLessThan(5 * TICK_RATE);
    // after the stall it ticks at the normal rate again
    clock.advance(1000);
    expect(ticks() - before - burst).toBe(TICK_RATE);
  });

  it('start is idempotent and stop clears the timer', () => {
    const { clock, loop, ticks } = setup();
    loop.start();
    expect(clock.active).toBe(1);
    expect(loop.running).toBe(true);
    clock.advance(500);
    loop.stop();
    expect(clock.active).toBe(0);
    expect(loop.running).toBe(false);
    const n = ticks();
    clock.advance(500);
    expect(ticks()).toBe(n);
  });

  it('does not count time spent stopped as debt on restart', () => {
    const { clock, loop, ticks } = setup();
    clock.advance(500);
    loop.stop();
    clock.t += 10_000;
    loop.start();
    clock.advance(500);
    expect(ticks()).toBe(TICK_RATE);
  });

  it('keeps running when a tick throws', () => {
    const clock = new FakeClock();
    let n = 0;
    const errors: unknown[] = [];
    const loop = new FixedStepLoop(
      () => {
        n++;
        if (n === 3) throw new Error('boom');
      },
      clock,
      POLL_MS,
      (err) => errors.push(err),
    );
    loop.start();
    clock.advance(1000);
    expect(n).toBe(TICK_RATE);
    expect(errors).toHaveLength(1);
  });

  it('ignores a clock that goes backwards', () => {
    const { clock, ticks } = setup();
    clock.advance(1000);
    clock.t -= 500;
    clock.stall(0); // a poll sees the earlier time
    clock.advance(1000);
    expect(ticks()).toBe(2 * TICK_RATE);
  });
});

describe('Room tick loop', () => {
  it('drives Room.step at 60 Hz from an injected clock', () => {
    const clock = new FakeClock();
    const room = new Room('testarena', {}, clock);
    room.start();
    clock.advance(10_000);
    room.stop();
    expect(room.tick).toBe(10 * TICK_RATE);
    expect(clock.active).toBe(0);
  });
});
