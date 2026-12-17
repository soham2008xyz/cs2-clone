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
