import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { encode, type ServerMsg } from '@cs2d/shared';
import { CONNECT_TIMEOUT_MS, ConnectTimeoutError, Connection, loadResumeToken, saveResumeToken } from '../src/net/connection.js';

class FakeSocket {
  static OPEN = 1;
  static last: FakeSocket;
  readyState = 0;
  sent: string[] = [];
  closed = false;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((ev: { code: number; reason: string }) => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  constructor(public url: string) {
    FakeSocket.last = this;
  }
  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {
    this.closed = true;
  }
}

beforeEach(() => {
  vi.stubGlobal('WebSocket', FakeSocket);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

function open(conn: Connection): FakeSocket {
  const p = conn.connect('ws://x?room=ABCD');
  const sock = FakeSocket.last;
  sock.readyState = FakeSocket.OPEN;
  sock.onopen!();
  void p;
  return sock;
}

describe('Connection.connect', () => {
  it('resolves once the socket opens', async () => {
    const conn = new Connection();
    const p = conn.connect('ws://x?room=ABCD');
    expect(FakeSocket.last.url).toBe('ws://x?room=ABCD');
    FakeSocket.last.onopen!();
    await expect(p).resolves.toBeUndefined();
  });

  it('rejects naming the url when the socket errors before opening', async () => {
    const conn = new Connection();
    const p = conn.connect('ws://nope');
    FakeSocket.last.onerror!();
    await expect(p).rejects.toThrow('cannot reach ws://nope');
  });

  it('reports a failed handshake once, through the rejection, not also as a close', async () => {
    const conn = new Connection();
    const onClose = vi.fn();
    conn.onClose = onClose;
    const p = conn.connect('ws://nope');
    const sock = FakeSocket.last;
    sock.onerror!();
    sock.onclose?.({ code: 1006, reason: '' }); // browsers follow a failed handshake with a close
    await expect(p).rejects.toThrow('cannot reach');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('gives up after the connect timeout, closing the socket quietly', async () => {
    vi.useFakeTimers();
    try {
      const conn = new Connection();
      const onClose = vi.fn();
      conn.onClose = onClose;
      const p = conn.connect('ws://dead');
      const sock = FakeSocket.last;
      const settled = expect(p).rejects.toBeInstanceOf(ConnectTimeoutError);
      vi.advanceTimersByTime(CONNECT_TIMEOUT_MS - 1);
      expect(sock.closed).toBe(false);
      vi.advanceTimersByTime(1);
      await settled;
      expect(sock.closed).toBe(true);
      expect(sock.onclose).toBeNull();
      expect(onClose).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('defaults to about 8 seconds and accepts a custom timeout', async () => {
    expect(CONNECT_TIMEOUT_MS).toBe(8000);
    vi.useFakeTimers();
    try {
      const p = new Connection().connect('ws://dead', 100);
      const settled = expect(p).rejects.toThrow(/did not answer/);
      vi.advanceTimersByTime(100);
      await settled;
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not time out once the socket has opened', async () => {
    vi.useFakeTimers();
    try {
      const conn = new Connection();
      const p = conn.connect('ws://x');
      const sock = FakeSocket.last;
      sock.onopen!();
      await expect(p).resolves.toBeUndefined();
      vi.advanceTimersByTime(CONNECT_TIMEOUT_MS * 2);
      expect(sock.closed).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports the close code and reason', () => {
    const conn = new Connection();
    const onClose = vi.fn();
    conn.onClose = onClose;
    const sock = open(conn);
    sock.onclose!({ code: 4004, reason: 'room not found' });
    expect(onClose).toHaveBeenCalledWith(4004, 'room not found');
  });
});

describe('Connection message routing', () => {
  const cases: Array<[ServerMsg, keyof Connection]> = [
    [{ t: 'welcome', id: 1, map: 'dust2', tick: 0 }, 'onWelcome'],
    [{ t: 'roster', players: [] }, 'onRoster'],
    [{ t: 'chat', from: 'a', team: null, text: 'hi' }, 'onChat'],
    [{ t: 'pong', t0: 5 }, 'onPong'],
    [{ t: 's', k: 1, a: 0, p: [] } as unknown as ServerMsg, 'onSnapshot'],
  ];

  it.each(cases)('delivers %j to %s only', (msg, handler) => {
    const conn = new Connection();
    const handlers = ['onWelcome', 'onRoster', 'onChat', 'onPong', 'onSnapshot'] as const;
    const spies = Object.fromEntries(handlers.map((h) => [h, vi.fn()]));
    for (const h of handlers) (conn as unknown as Record<string, unknown>)[h] = spies[h];
    const sock = open(conn);
    sock.onmessage!({ data: encode(msg) });
    for (const h of handlers) {
      if (h === handler) expect(spies[h]).toHaveBeenCalledWith(msg);
      else expect(spies[h]).not.toHaveBeenCalled();
    }
  });

  it('ignores message types it does not know', () => {
    const conn = new Connection();
    const onWelcome = vi.fn();
    conn.onWelcome = onWelcome;
    const sock = open(conn);
    expect(() => sock.onmessage!({ data: JSON.stringify({ t: 'mystery' }) })).not.toThrow();
    expect(onWelcome).not.toHaveBeenCalled();
  });

  it('default handlers are harmless no-ops', () => {
    const conn = new Connection();
    const sock = open(conn);
    for (const msg of [{ t: 'welcome', id: 1, map: 'm', tick: 0 }, { t: 'roster', players: [] }, { t: 'chat', from: 'a', team: null, text: 'x' }, { t: 'pong', t0: 1 }, { t: 's' }]) {
      expect(() => sock.onmessage!({ data: JSON.stringify(msg) })).not.toThrow();
    }
    expect(() => sock.onclose!({ code: 1000, reason: '' })).not.toThrow();
  });
});

describe('Connection.send / disconnect', () => {
  it('sends encoded messages only while the socket is open', () => {
    const conn = new Connection();
    const sock = open(conn);
    conn.send({ t: 'ping', t0: 1 });
    expect(sock.sent).toEqual([JSON.stringify({ t: 'ping', t0: 1 })]);

    sock.readyState = 3;
    conn.send({ t: 'ping', t0: 2 });
    expect(sock.sent).toHaveLength(1);
  });

  it('detaches handlers on deliberate disconnect so it is not reported as a drop', () => {
    const conn = new Connection();
    const onClose = vi.fn();
    conn.onClose = onClose;
    const sock = open(conn);
    conn.disconnect();
    expect(sock.closed).toBe(true);
    expect(sock.onclose).toBeNull();
    expect(sock.onmessage).toBeNull();
    expect(sock.onerror).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('disconnect before connect is a no-op', () => {
    expect(() => new Connection().disconnect()).not.toThrow();
  });
});

/** Map-backed stand-in for sessionStorage (these tests run in node, not jsdom). */
function memoryStorage() {
  const m = new Map<string, string>();
  return {
    getItem: vi.fn((k: string) => m.get(k) ?? null),
    setItem: vi.fn((k: string, v: string) => void m.set(k, v)),
  };
}

describe('resume token storage', () => {
  let store: ReturnType<typeof memoryStorage>;
  beforeEach(() => {
    store = memoryStorage();
    vi.stubGlobal('sessionStorage', store);
  });

  it('keeps one token per room code, case-insensitively', () => {
    saveResumeToken('abcd', 't1');
    saveResumeToken('WXYZ', 't2');
    expect(loadResumeToken('ABCD')).toBe('t1');
    expect(loadResumeToken('wxyz')).toBe('t2');
    expect(loadResumeToken('NONE')).toBeUndefined();
  });

  it('ignores a missing token and blocked storage', () => {
    saveResumeToken('ABCD', undefined);
    expect(loadResumeToken('ABCD')).toBeUndefined();
    const boom = () => {
      throw new Error('blocked');
    };
    store.getItem.mockImplementation(boom);
    store.setItem.mockImplementation(boom);
    expect(loadResumeToken('ABCD')).toBeUndefined();
    expect(() => saveResumeToken('ABCD', 't')).not.toThrow();
  });
});

describe('Connection — malformed frames', () => {
  it('logs and skips a frame that is not JSON, and later frames still arrive', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const conn = new Connection();
      const onRoster = vi.fn();
      conn.onRoster = onRoster;
      const sock = open(conn);
      expect(() => sock.onmessage!({ data: 'not json{' })).not.toThrow();
      expect(() => sock.onmessage!({ data: 'null' })).not.toThrow();
      const roster: ServerMsg = { t: 'roster', players: [] };
      sock.onmessage!({ data: encode(roster) });
      expect(onRoster).toHaveBeenCalledWith(roster);
      expect(warn).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
    }
  });

  it('logs and skips a snapshot whose fields have the wrong type, and later frames still arrive', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const conn = new Connection();
      const onSnapshot = vi.fn();
      conn.onSnapshot = onSnapshot;
      const sock = open(conn);
      const me = { ammo: 30, reserve: 90, armor: 0, money: 800, slot: 1, weapon: 'ak47', reload: 0 };
      expect(() => sock.onmessage!({ data: '{"t":"s","k":8,"a":3,"p":[],"g":{}}' })).not.toThrow();
      expect(() => sock.onmessage!({ data: JSON.stringify({ t: 's', k: 9, a: 3, p: [], me: { ...me, pw: { toString: null } } }) })).not.toThrow();
      expect(onSnapshot).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledTimes(2);
      const good = { t: 's', k: 10, a: 3, p: [], g: [], me: { ...me, pw: 'ak47' } } as unknown as ServerMsg;
      sock.onmessage!({ data: encode(good) });
      expect(onSnapshot).toHaveBeenCalledTimes(1);
      expect(onSnapshot).toHaveBeenCalledWith(good);
    } finally {
      warn.mockRestore();
    }
  });

  it('logs and skips a frame whose handler throws', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const conn = new Connection();
      conn.onChat = () => {
        throw new Error('boom');
      };
      const sock = open(conn);
      expect(() => sock.onmessage!({ data: encode({ t: 'chat', from: 'a', text: 'b', team: null } as ServerMsg) })).not.toThrow();
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });
});
