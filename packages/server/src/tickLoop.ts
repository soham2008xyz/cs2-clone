import { TICK_RATE } from '@cs2d/shared';

/** Time source and timer for the tick loop. Injectable so tests can drive time by hand. */
export interface TickClock {
  /** Monotonic milliseconds. */
  now(): number;
  // eslint-disable-next-line no-unused-vars -- parameter names in a type signature
  setInterval(fn: () => void, ms: number): unknown;
  // eslint-disable-next-line no-unused-vars -- parameter names in a type signature
  clearInterval(handle: unknown): void;
}

export const systemClock: TickClock = {
  now: () => performance.now(),
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (handle) => {
    clearInterval(handle as ReturnType<typeof setInterval>);
  },
};

const logTickError = (err: unknown): void => {
  console.error('[room] tick failed:', err); // one bad tick must not kill every room
};

/** How often the loop checks the clock. Well under one tick (16.7 ms) so ticks stay evenly spaced. */
export const POLL_MS = 4;
/** Most time the loop will make up after a stall (250 ms = 15 ticks); anything beyond is dropped. */
export const MAX_CATCHUP_MS = 250;

/**
 * Fixed-timestep loop: runs `tick` exactly TICK_RATE times per second of clock time, whatever the
 * timer's own jitter, and makes up late ticks after a short stall (capped by MAX_CATCHUP_MS).
 *
 * Time is kept in "ms × TICK_RATE" units so one tick costs exactly 1000 units, with no float drift
 * from 1000 / 60.
 */
export class FixedStepLoop {
  private readonly tick: () => void;
  private readonly clock: TickClock;
  private readonly pollMs: number;
  // eslint-disable-next-line no-unused-vars -- parameter names in a type signature
  private readonly onError: (err: unknown) => void;
  private handle: unknown = null;
  private last = 0;
  private acc = 0;

  constructor(
    tick: () => void,
    clock: TickClock = systemClock,
    pollMs = POLL_MS,
    // eslint-disable-next-line no-unused-vars -- parameter names in a type signature
    onError: (err: unknown) => void = logTickError,
  ) {
    this.tick = tick;
    this.clock = clock;
    this.pollMs = pollMs;
    this.onError = onError;
  }

  get running(): boolean {
    return this.handle !== null;
  }

  start(): void {
    if (this.handle !== null) return;
    this.last = this.clock.now();
    this.acc = 0;
    this.handle = this.clock.setInterval(() => {
      this.poll();
    }, this.pollMs);
  }

  stop(): void {
    if (this.handle === null) return;
    this.clock.clearInterval(this.handle);
    this.handle = null;
  }

  private poll(): void {
    const now = this.clock.now();
    const elapsed = Math.max(0, now - this.last); // a clock that steps back adds nothing
    this.last = now;
    this.acc = Math.min(this.acc + elapsed * TICK_RATE, MAX_CATCHUP_MS * TICK_RATE);
    while (this.acc >= 1000 && this.handle !== null) {
      this.acc -= 1000;
      try {
        this.tick();
      } catch (err) {
        this.onError(err); // one bad tick must not kill every room
      }
    }
  }
}
