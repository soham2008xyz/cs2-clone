import type { ServerHandle } from './app.js';

/** "Going away": the server is stopping. The client maps it to a restart message (client/src/net/closeReasons.ts). */
export const SHUTDOWN_CLOSE_CODE = 1001;
export const SHUTDOWN_REASON = 'server restarting';
export const SHUTDOWN_CHAT = 'Server restarting. Rejoin in a minute.';

export interface ShutdownOptions {
  /** Upper bound on the whole shutdown; past it we give up waiting and return anyway. */
  timeoutMs?: number;
  /** How long to wait for clients to ack the close frame before the hard close. */
  drainMs?: number;
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms).unref());

/**
 * Tells every player the server is restarting, closes their sockets with 1001, then runs the
 * handle's `close()`. Resolves `true` on a clean close, `false` if `timeoutMs` ran out first.
 */
export async function shutdown(handle: ServerHandle, options: ShutdownOptions = {}): Promise<boolean> {
  const { timeoutMs = 5000, drainMs = 1000 } = options;

  for (const code of handle.manager.codes()) {
    handle.manager.get(code)?.room.broadcastChat('Server', null, SHUTDOWN_CHAT);
  }
  // A clean close lets the frame reach the client; close() below terminates whatever is left.
  const drained = [...handle.wss.clients].map(
    (ws) =>
      new Promise<void>((resolve) => {
        ws.once('close', () => {
          resolve();
        });
        ws.close(SHUTDOWN_CLOSE_CODE, SHUTDOWN_REASON);
      }),
  );
  const closed = Promise.race([Promise.all(drained), wait(drainMs)]).then(() => handle.close());
  return Promise.race([closed.then(() => true), wait(timeoutMs).then(() => false)]);
}

interface SignalTarget {
  on(signal: NodeJS.Signals, listener: (signal: NodeJS.Signals) => void): unknown;
  exit(code: number): void;
}

/** Runs `shutdown()` on the first SIGTERM/SIGINT and exits 0; a second signal exits 1 at once. */
export function handleShutdownSignals(handle: ServerHandle, proc: SignalTarget = process, options?: ShutdownOptions): void {
  let stopping = false;
  const onSignal = (signal: NodeJS.Signals): void => {
    if (stopping) {
      console.warn(`[server] ${signal} again, exiting now`);
      proc.exit(1);
      return;
    }
    stopping = true;
    console.log(`[server] ${signal} received, shutting down`);
    shutdown(handle, options).then(
      (clean) => {
        if (!clean) console.warn('[server] shutdown timed out, exiting anyway');
        proc.exit(0);
      },
      (err: unknown) => {
        console.error('[server] shutdown failed:', err);
        proc.exit(1);
      },
    );
  };
  proc.on('SIGTERM', onSignal);
  proc.on('SIGINT', onSignal);
}
