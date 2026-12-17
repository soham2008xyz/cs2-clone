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
} from '@cs2d/shared';

/** How long a websocket may stay in CONNECTING before we give up on the host. */
export const CONNECT_TIMEOUT_MS = 8000;

export class ConnectTimeoutError extends Error {
  constructor(url: string) {
    super(`server did not answer: ${url}`);
    this.name = 'ConnectTimeoutError';
  }
}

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
        const msg = decode<ServerMsg>(ev.data as string);
        if (msg.t === 's') this.onSnapshot(msg);
        else if (msg.t === 'welcome') this.onWelcome(msg);
        else if (msg.t === 'roster') this.onRoster(msg);
        else if (msg.t === 'chat') this.onChat(msg);
        else if (msg.t === 'pong') this.onPong(msg);
      };
    });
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
