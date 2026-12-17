import type { WebSocket } from 'ws';

/** Open websockets per client address. A cap of 0 means no limit. */
export class IpConnectionCounter {
  private readonly counts = new Map<string, number>();
  private readonly maxPerIp: number;

  constructor(maxPerIp: number) {
    this.maxPerIp = maxPerIp;
  }

  /** Number of addresses holding at least one connection. */
  get size(): number {
    return this.counts.size;
  }

  /** Claims a slot for `ip`; false when it already holds the maximum. */
  tryAcquire(ip: string): boolean {
    const n = this.counts.get(ip) ?? 0;
    if (this.maxPerIp > 0 && n >= this.maxPerIp) return false;
    this.counts.set(ip, n + 1);
    return true;
  }

  release(ip: string): void {
    const n = this.counts.get(ip) ?? 0;
    if (n <= 1) this.counts.delete(ip);
    else this.counts.set(ip, n - 1);
  }
}

/**
 * The `ws` ping/pong pattern: each round pings every client and terminates any
 * that did not pong since the previous round. Catches half-open TCP links that
 * never fire `close`. An interval of 0 schedules nothing (call sweep() by hand).
 */
export class Heartbeat {
  private readonly awaitingPong = new WeakSet<WebSocket>();
  private readonly timer: ReturnType<typeof setInterval> | null;
  private readonly clients: () => Iterable<WebSocket>;

  constructor(clients: () => Iterable<WebSocket>, intervalMs: number) {
    this.clients = clients;
    const sweep = (): void => {
      this.sweep();
    };
    this.timer = intervalMs > 0 ? setInterval(sweep, intervalMs) : null;
  }

  track(ws: WebSocket): void {
    ws.on('pong', () => this.awaitingPong.delete(ws));
  }

  sweep(): void {
    for (const ws of this.clients()) {
      if (this.awaitingPong.has(ws)) {
        ws.terminate();
        continue;
      }
      this.awaitingPong.add(ws);
      ws.ping();
    }
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }
}

export interface SendBufferLimits {
  /** Skip snapshots while more than this many bytes wait in the socket's send queue; 0 = never skip. */
  maxBytes: number;
  /** Terminate a client that stays over `maxBytes` this long; 0 = never terminate. */
  kickMs: number;
}

/**
 * Backpressure for snapshots. Each snapshot is full state, so skipping some
 * for a slow reader is safe; a reader that never catches up is dropped so its
 * queue cannot grow server memory without bound.
 */
export class SendBackpressure {
  private readonly overSince = new WeakMap<WebSocket, number>();
  private readonly limits: SendBufferLimits;
  private readonly now: () => number;

  constructor(limits: SendBufferLimits, now: () => number = Date.now) {
    this.limits = limits;
    this.now = now;
  }

  shouldSend(ws: WebSocket): boolean {
    if (this.limits.maxBytes <= 0 || ws.bufferedAmount <= this.limits.maxBytes) {
      this.overSince.delete(ws);
      return true;
    }
    const t = this.now();
    const since = this.overSince.get(ws);
    if (since === undefined) this.overSince.set(ws, t);
    else if (this.limits.kickMs > 0 && t - since >= this.limits.kickMs) ws.terminate();
    return false;
  }
}
