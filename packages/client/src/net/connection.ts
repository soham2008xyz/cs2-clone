import {
  decode,
  encode,
  type ChatBroadcastMsg,
  type ClientMsg,
  type PongMsg,
  type RosterMsg,
  type ServerMsg,
  type SnapshotMsg,
  type WelcomeMsg,
  validateServerMsg,
} from '@cs2d/shared';

/** How long a websocket may stay in CONNECTING before we give up on the host. */
export const CONNECT_TIMEOUT_MS = 8000;

export class ConnectTimeoutError extends Error {
  constructor(url: string) {
    super(`server did not answer: ${url}`);
    this.name = 'ConnectTimeoutError';
  }
}

const SERVER_MSG_TYPES: ReadonlySet<string> = new Set(['s', 'welcome', 'roster', 'chat', 'pong']);

export class Connection {
  private ws!: WebSocket;
  onWelcome: (msg: WelcomeMsg) => void = () => {};
  onSnapshot: (msg: SnapshotMsg) => void = () => {};
  onRoster: (msg: RosterMsg) => void = () => {};
  onChat: (msg: ChatBroadcastMsg) => void = () => {};
  onPong: (msg: PongMsg) => void = () => {};
  onClose: (code: number, reason: string) => void = () => {};

  connect(url: string, timeoutMs = CONNECT_TIMEOUT_MS): Promise<void> {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(url);
      let opened = false;
      // a dead host can leave the socket in CONNECTING for a long time
      const timer = setTimeout(() => {
        this.disconnect();
        reject(new ConnectTimeoutError(url));
      }, timeoutMs);
      this.ws.onopen = () => {
        clearTimeout(timer);
        opened = true;
        resolve();
      };
      this.ws.onerror = () => {
        clearTimeout(timer);
        if (opened) return; // an open socket's failure arrives as onClose
        // the rejection is the one report of a failed handshake: drop the close that follows
        this.disconnect();
        reject(new Error(`cannot reach ${url}`));
      };
      this.ws.onclose = (ev) => this.onClose(ev.code, ev.reason);
      this.ws.onmessage = (ev) => {
        // one bad frame (or a handler choking on a newer server's data) must not
        // take the socket's message loop down with it
        try {
          this.dispatch(decode<unknown>(ev.data as string));
        } catch (err) {
          console.warn('[net] dropped a server frame:', err);
        }
      };
    });
  }

  private dispatch(raw: unknown): void {
    if (typeof raw !== 'object' || raw === null) throw new Error('frame is not a message object');
    const t = (raw as { t?: unknown }).t;
    if (typeof t !== 'string' || !SERVER_MSG_TYPES.has(t)) return; // a newer server's message: not ours to read
    const msg = validateServerMsg(raw);
    // a bad field would only throw later, in update(), out of reach of the frame's try/catch
    if (msg === null) throw new Error(`malformed '${t}' message`);
    if (msg.t === 's') this.onSnapshot(msg);
    else if (msg.t === 'welcome') this.onWelcome(msg);
    else if (msg.t === 'roster') this.onRoster(msg);
    else if (msg.t === 'chat') this.onChat(msg);
    else if (msg.t === 'pong') this.onPong(msg);
  }

  send(msg: ClientMsg): void {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(encode(msg));
  }

  disconnect(): void {
    // deliberate close: detach handlers so onClose doesn't report it as a drop
    if (this.ws) {
      this.ws.onmessage = null;
      this.ws.onclose = null;
      this.ws.onerror = null;
      this.ws.close();
    }
  }
}

export function serverUrl(roomCode: string): string {
  const room = encodeURIComponent(roomCode);
  // vite dev server: game server runs separately on :8090; otherwise same origin
  if (location.port === '5173') return `ws://${location.hostname || 'localhost'}:8090?room=${room}`;
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  return `${proto}://${location.host}?room=${room}`;
}

/**
 * Resume token from the server's `welcome`, kept per tab and room. Sending it
 * back as `join.rt` reclaims the same slot (id, team, money, K/D) while the
 * server still holds it; an unknown or expired token is ignored and the
 * server makes a fresh player.
 */
const resumeKey = (roomCode: string): string => `cs2d:rt:${roomCode.toUpperCase()}`;

export function saveResumeToken(roomCode: string, token: string | undefined): void {
  try {
    if (token) sessionStorage.setItem(resumeKey(roomCode), token);
  } catch {
    // storage blocked (private mode): resume just won't be offered
  }
}

export function loadResumeToken(roomCode: string): string | undefined {
  try {
    return sessionStorage.getItem(resumeKey(roomCode)) ?? undefined;
  } catch {
    return undefined;
  }
}
