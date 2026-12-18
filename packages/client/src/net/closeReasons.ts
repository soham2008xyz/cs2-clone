/** Player-facing text for websocket close codes the server sends (see server/src/app.ts). */
const CLOSE_MESSAGES: Record<number, string> = {
  1001: 'server is restarting, rejoin in a minute', // graceful shutdown (server/src/shutdown.ts)
  4001: 'this player was resumed in another tab',
  4003: 'room full',
  4004: 'room not found',
  4009: 'kicked for being idle',
  4010: 'this room needs a newer client, reload the page',
};

/** Browser-generated codes: no server involved. */
const ABNORMAL_CLOSE = 1006;

export function closeMessage(code: number, reason = ''): string {
  const known = CLOSE_MESSAGES[code];
  if (known) return known;
  if (code === ABNORMAL_CLOSE) return 'disconnected from server';
  return reason ? `disconnected: ${reason}` : 'disconnected from server';
}
