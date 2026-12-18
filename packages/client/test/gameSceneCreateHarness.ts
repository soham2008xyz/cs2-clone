// Shared setup for the gameScene-*.test.ts files that drive GameScene.create().
// Each test file keeps its own vi.mock calls (they hoist per file) and passes in the mocked GameScene.
import { afterEach, beforeEach, vi, type Mock } from 'vitest';
import { PFLAG, type PlayerSnap, type RosterEntry, type SnapshotMsg, type WelcomeMsg } from '@cs2d/shared';
import { session } from '../src/session.js';
import { fakeFactory, fakeObject, FakeEmitter, liveRef, type FakeObject } from './phaserFakes.js';

export interface Conn {
  send: Mock;
  disconnect: Mock;
  connect: Mock;
  onWelcome: (m: WelcomeMsg) => void;
  onRoster: (m: { players: RosterEntry[] }) => void;
  onSnapshot: (m: SnapshotMsg) => void;
  onClose: (code: number, reason: string) => void;
  onChat: (m: { from: string; text: string; team: 'T' | 'CT' | null }) => void;
  onPong: (m: { t0: number }) => void;
}

export interface Scene {
  conn: Conn;
  cameras: { main: FakeObject };
  scale: FakeEmitter & { width: number; height: number };
  create(): void;
  game: { events: FakeEmitter };
  events: FakeEmitter;
  input: {
    keyboard: { addKeys: Mock; on: Mock };
    mouse: { disableContextMenu: Mock };
    once: Mock;
    activePointer: { isDown: boolean; leftButtonDown: () => boolean };
  };
  scene: { launch: Mock };
  time: { addEvent: Mock; delayedCall: Mock; now: number };
  statusText: FakeObject;
  predictor: { pos: { x: number; y: number }; reconcile: Mock };
  myId: number;
  myTeam: 'T' | 'CT';
  alive: boolean;
  myHp: number;
  spawned: boolean;
  chatOpen: boolean;
  buyOpen: boolean;
  attackLatched: boolean;
  pendingSlot?: number;
  spectateIndex: number;
  match: unknown;
  me: unknown;
  groundItems: unknown;
  nades: unknown;
  zones: unknown;
  buffer: { push: Mock };
  lastServerTick: number;
  roster: Map<number, RosterEntry>;
  onBuy(item: string): void;
  onChatSend(text: string): void;
  onChatToggle(open: boolean): void;
  onBuyToggle(open: boolean): void;
  handleEvent: Mock;
  pollButtons(): number;
}


// Stable per-file objects; the hooks below reset them before each test.
const scene = liveRef<Scene>();
/** The GameScene under test, a fresh instance per test. */
export const s = scene.ref;
export const hotkeys = new Map<string, () => void>();
/** Settles the pending `conn.connect()` promise of the current test. */
export const connectDeferred: { resolve: () => void; reject: (e: Error) => void } = { resolve: () => {}, reject: () => {} };

export function snap(over: Partial<SnapshotMsg> = {}, players: PlayerSnap[] = []): SnapshotMsg {
  return { t: 's', k: 7, a: 3, p: players, ...over };
}
export const self = (x: number, y: number, hp = 100, flags: number = PFLAG.ALIVE): PlayerSnap => [1, x, y, 0, hp, flags, 'usp'];

/** Builds a fresh GameScene with faked Phaser collaborators before each test. */
export function useCreateScene(Ctor: new () => unknown): void {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('window', {});
    vi.stubGlobal('location', { port: '', hostname: 'h', protocol: 'http:', host: 'h' });
    Object.assign(session, { name: 'Me', roomCode: 'ABCD', map: 'testarena', team: 'T', botsRequested: undefined, entry: undefined });

    scene.set(new Ctor() as unknown as Scene);
    const factory = fakeFactory();
    hotkeys.clear();
    const noopKeys = {};
    Object.assign(s, {
      add: factory.add,
      make: { graphics: () => fakeObject() },
      cameras: { main: fakeObject() },
      scale: Object.assign(new FakeEmitter(), { width: 1600, height: 900 }),
      game: { events: new FakeEmitter() },
      events: new FakeEmitter(),
      input: {
        keyboard: {
          addKeys: vi.fn(() => noopKeys),
          on: vi.fn((evt: string, fn: () => void) => hotkeys.set(evt.replace('keydown-', ''), fn)),
        },
        mouse: { disableContextMenu: vi.fn() },
        once: vi.fn(),
        activePointer: {
          isDown: false,
          leftButtonDown() {
            return this.isDown;
          },
        },
      },
      scene: { launch: vi.fn() },
      time: { addEvent: vi.fn(() => fakeObject()), delayedCall: vi.fn(), now: 0 },
    });
    const p = new Promise<void>((resolve, reject) => Object.assign(connectDeferred, { resolve, reject }));
    s.conn = Object.assign(s.conn, { send: vi.fn(), disconnect: vi.fn(), connect: vi.fn(() => p) });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });
}
