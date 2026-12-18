import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { PFLAG, PROTOCOL_VERSION, type GameEvent, type PlayerSnap, type RosterEntry, type SnapshotMsg, type WelcomeMsg } from '@cs2d/shared';
import { fakeFactory, fakeObject, FakeEmitter, type FakeObject } from './phaserFakes.js';

vi.mock('phaser', () => ({
  default: { Scene: class {}, BlendModes: { ADD: 1 }, Geom: { Circle: class {} } },
}));
vi.mock('../src/audio/sfx.js', () => ({ sfx: vi.fn() }));
vi.mock('../src/audio/synth.js', () => ({ toggleMute: vi.fn(), unlockAudio: vi.fn(), changeVolume: vi.fn() }));
vi.mock('../src/render/mapRender.js', () => ({ renderMap: vi.fn() }));
vi.mock('../src/chat.js', () => ({ appendChatLine: vi.fn(), initChat: vi.fn() }));
vi.mock('../src/analytics.js', () => ({ trackMatchStart: vi.fn(), trackMatchEnd: vi.fn(), trackMatchLeave: vi.fn() }));
vi.mock('../src/pause.js', () => ({ initPause: vi.fn(), teardownPause: vi.fn() }));
vi.mock('../src/scenes/BootScene.js', () => ({ playerTexture: (_s: unknown, team: string) => `player_${team}` }));

const { GameScene } = await import('../src/scenes/GameScene.js');
const { sfx } = await import('../src/audio/sfx.js');
const { changeVolume, toggleMute, unlockAudio } = await import('../src/audio/synth.js');
const { renderMap } = await import('../src/render/mapRender.js');
const { appendChatLine, initChat } = await import('../src/chat.js');
const { session } = await import('../src/session.js');
const { trackMatchStart, trackMatchLeave } = await import('../src/analytics.js');
const { initPause, teardownPause } = await import('../src/pause.js');

interface Conn {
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

interface Scene {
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

let s: Scene;
let hotkeys: Map<string, () => void>;
let connectDeferred: { resolve: () => void; reject: (e: Error) => void };

function snap(over: Partial<SnapshotMsg> = {}, players: PlayerSnap[] = []): SnapshotMsg {
  return { t: 's', k: 7, a: 3, p: players, ...over };
}
const self = (x: number, y: number, hp = 100, flags: number = PFLAG.ALIVE): PlayerSnap => [1, x, y, 0, hp, flags, 'usp'];

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('window', {});
  vi.stubGlobal('location', { port: '', hostname: 'h', protocol: 'http:', host: 'h' });
  Object.assign(session, { name: 'Me', roomCode: 'ABCD', map: 'testarena', team: 'T', botsRequested: undefined, entry: undefined });

  s = new GameScene() as unknown as Scene;
  const factory = fakeFactory();
  hotkeys = new Map();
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
  const p = new Promise<void>((resolve, reject) => (connectDeferred = { resolve, reject }));
  s.conn = Object.assign(s.conn, { send: vi.fn(), disconnect: vi.fn(), connect: vi.fn(() => p) });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('GameScene.create — setup', () => {
  it('builds the world, wires input and launches the HUD', () => {
    s.create();
    expect(renderMap).toHaveBeenCalledTimes(1);
    expect(s.input.keyboard.addKeys).toHaveBeenCalledWith(expect.stringContaining('W,A,S,D'), false);
    expect(s.scene.launch).toHaveBeenCalledWith('Hud');
    expect(initChat).toHaveBeenCalledTimes(1);
    expect(s.statusText.calls.some((c) => c.method === 'setOrigin')).toBe(true);
    expect(s.conn.connect).toHaveBeenCalledWith('ws://h?room=ABCD');
    expect((window as unknown as { __scene: unknown }).__scene).toBe(s);
  });

  it('fails loudly when the scene has no keyboard plugin', () => {
    (s.input as { keyboard: unknown }).keyboard = null;
    expect(() => s.create()).toThrow('GameScene needs keyboard input enabled');
  });

  it('resets per-run input state because scene instances are reused on restart', () => {
    s.buyOpen = true;
    s.attackLatched = true;
    s.create();
    expect(s.buyOpen).toBe(false);
    expect(s.attackLatched).toBe(false);
  });

  it('forwards the chat widget callbacks onto the game event bus', () => {
    s.create();
    const [onSend, onToggle] = (initChat as Mock).mock.calls[0] as [(t: string) => void, (o: boolean) => void];
    const sent = vi.fn();
    const toggled = vi.fn();
    s.game.events.on('chat:send', sent);
    s.game.events.on('chat:toggle', toggled);
    onSend('gg');
    onToggle(true);
    expect(sent).toHaveBeenCalledWith('gg');
    expect(toggled).toHaveBeenCalledWith(true);
  });

  it('turns off the browser context menu so right-click stays in the game', () => {
    s.create();
    expect(s.input.mouse.disableContextMenu).toHaveBeenCalledTimes(1);
  });

  it('unlocks audio on the first pointer press', () => {
    s.create();
    const [evt, fn] = s.input.once.mock.calls[0] as [string, () => void];
    expect(evt).toBe('pointerdown');
    fn();
    expect(unlockAudio).toHaveBeenCalled();
  });
});

describe('GameScene.create — camera zoom (#144)', () => {
  const lastZoom = (): unknown => s.cameras.main.calls.findLast((c) => c.method === 'setZoom')?.args[0];
  const resizeTo = (width: number, height: number): void => {
    Object.assign(s.scale, { width, height });
    s.scale.emit('resize');
  };

  it('fits the 1280×720 world view to the canvas at create and on every resize', () => {
    s.create();
    expect(lastZoom()).toBe(1.25); // 1600×900
    resizeTo(1280, 720);
    expect(lastZoom()).toBe(1);
    resizeTo(3840, 2160);
    expect(lastZoom()).toBe(3); // same 1280 px of world width as the 1280×720 window
  });

  it('crops the long side of a window with another aspect ratio', () => {
    s.create();
    resizeTo(3440, 1440); // ultrawide: width decides, height is cropped
    expect(lastZoom()).toBeCloseTo(3440 / 1280);
    resizeTo(1000, 1000); // square: height decides, width is cropped
    expect(lastZoom()).toBeCloseTo(1000 / 720);
  });

  it('stops listening for resizes once the scene shuts down', () => {
    s.create();
    s.events.emit('shutdown');
    const before = s.cameras.main.calls.length;
    resizeTo(3840, 2160);
    expect(s.cameras.main.calls).toHaveLength(before);
  });
});

describe('GameScene.create — hotkeys', () => {
  beforeEach(() => s.create());

  it('selects weapon slots and cycles spectate targets', () => {
    hotkeys.get('ONE')!();
    expect(s.pendingSlot).toBe(1);
    hotkeys.get('FOUR')!();
    expect(s.pendingSlot).toBe(4);
    hotkeys.get('SPACE')!();
    expect(s.spectateIndex).toBe(1);
  });

  it('toggles mute and switches teams via the bracket keys', () => {
    vi.mocked(toggleMute).mockReturnValueOnce(true);
    hotkeys.get('M')!();
    expect(toggleMute).toHaveBeenCalled();
    expect(s.game.events.payloads('hud:mute')).toEqual([[true]]);
    hotkeys.get('OPEN_BRACKET')!();
    hotkeys.get('CLOSED_BRACKET')!();
    expect(s.conn.send).toHaveBeenNthCalledWith(1, { t: 'team', team: 'T' });
    expect(s.conn.send).toHaveBeenNthCalledWith(2, { t: 'team', team: 'CT' });
  });

  it('turns the volume down with - and up with =, telling the HUD', () => {
    vi.mocked(changeVolume).mockReturnValueOnce(0.9).mockReturnValueOnce(1);
    hotkeys.get('MINUS')!();
    expect(changeVolume).toHaveBeenLastCalledWith(-0.1);
    hotkeys.get('PLUS')!();
    expect(changeVolume).toHaveBeenLastCalledWith(0.1);
    expect(s.game.events.payloads('hud:volume')).toEqual([[0.9], [1]]);
  });

  it('ignores every hotkey while the chat box has focus', () => {
    s.game.events.emit('chat:toggle', true);
    expect(s.chatOpen).toBe(true);
    for (const fn of hotkeys.values()) fn();
    expect(s.pendingSlot).toBeUndefined();
    expect(s.spectateIndex).toBe(0);
    expect(toggleMute).not.toHaveBeenCalled();
    expect(changeVolume).not.toHaveBeenCalled();
    expect(s.conn.send).not.toHaveBeenCalled();
  });
});

describe('GameScene.create — game event bus', () => {
  beforeEach(() => s.create());

  it('relays buy and chat requests to the server', () => {
    s.game.events.emit('buy', 'ak47');
    expect(s.conn.send).toHaveBeenCalledWith({ t: 'buy', item: 'ak47' });
    expect(sfx).not.toHaveBeenCalledWith('buy'); // not until the server takes the money
    s.game.events.emit('chat:send', 'hello');
    expect(s.conn.send).toHaveBeenCalledWith({ t: 'chat', text: 'hello' });
  });

  it('latches an attack held through the buy menu closing, but only if the button is down', () => {
    s.game.events.emit('buy:toggle', true);
    expect(s.buyOpen).toBe(true);
    s.game.events.emit('buy:toggle', false);
    expect(s.attackLatched).toBe(false);

    s.input.activePointer.isDown = true;
    s.game.events.emit('buy:toggle', true);
    s.game.events.emit('buy:toggle', false);
    expect(s.attackLatched).toBe(true);
  });

  it('detaches its listeners and stops pinging on shutdown', async () => {
    connectDeferred.resolve();
    await vi.waitFor(() => expect(s.time.addEvent).toHaveBeenCalled());
    const timer = (s.time.addEvent as Mock).mock.results[0].value as FakeObject;
    s.events.emit('shutdown');
    s.game.events.emit('buy', 'ak47');
    s.game.events.emit('chat:send', 'x');
    s.game.events.emit('chat:toggle', true);
    s.game.events.emit('buy:toggle', true);
    expect(s.conn.send.mock.calls.some((c) => (c[0] as { t: string }).t === 'buy')).toBe(false);
    expect(s.chatOpen).toBe(false);
    expect(s.buyOpen).toBe(false);
    expect(timer.calls.some((c) => c.method === 'destroy')).toBe(true);
  });

  it('drops the dev-only window handle on shutdown so the old scene can be freed', () => {
    const w = window as unknown as { __scene?: unknown };
    expect(w.__scene).toBe(s);
    s.events.emit('shutdown');
    expect(w.__scene).toBeUndefined();
  });
});

describe('GameScene.create — connection lifecycle', () => {
  it('joins with the session identity once connected and starts pinging', async () => {
    s.create();
    connectDeferred.resolve();
    await vi.waitFor(() => expect(s.conn.send).toHaveBeenCalledWith({ t: 'join', name: 'Me', team: 'T', pv: PROTOCOL_VERSION }));
    expect(s.conn.send).toHaveBeenCalledTimes(1);

    const cfg = (s.time.addEvent as Mock).mock.calls[0][0] as { delay: number; loop: boolean; callback: () => void };
    expect(cfg).toMatchObject({ delay: 2000, loop: true });
    cfg.callback();
    expect(s.conn.send).toHaveBeenLastCalledWith({ t: 'ping', t0: expect.any(Number) });
  });

  it('asks for bots right after joining when the menu requested them', async () => {
    session.botsRequested = { perTeam: 3, difficulty: 'hard' };
    s.create();
    connectDeferred.resolve();
    await vi.waitFor(() => expect(s.conn.send).toHaveBeenCalledTimes(2));
    expect(s.conn.send).toHaveBeenNthCalledWith(2, { t: 'bots', perTeam: 3, difficulty: 'hard' });
  });

  it('ends the session with a hint when the server cannot be reached', async () => {
    s.create();
    connectDeferred.reject(new Error('nope'));
    await vi.waitFor(() => expect(s.statusText.text).toMatch(/cannot reach server/));
    expect(s.conn.send).not.toHaveBeenCalled();
  });

  it('turns a server close into the player-facing message', () => {
    s.create();
    s.conn.onClose(4003, 'whatever');
    expect(s.statusText.text).toBe('room full');
  });

  it('shows chat lines in the sender team colour and answers pongs with the round trip', () => {
    s.create();
    s.conn.onChat({ from: 'Ann', text: 'rush b', team: 'CT' });
    expect(appendChatLine).toHaveBeenCalledWith('Ann', 'rush b', expect.any(String), '[CT] ');

    vi.spyOn(performance, 'now').mockReturnValue(1000);
    s.conn.onPong({ t0: 940 });
    expect(s.game.events.payloads('hud:ping')).toEqual([[60]]);
  });

  it('rebuilds every entity when our own team changes, so teammates move out of the fogged enemy layer', () => {
    s.create();
    s.myId = 1;
    s.myTeam = 'T';
    const mate = { sprite: fakeObject(), label: fakeObject(), team: 'CT' as const };
    const meEnt = { sprite: fakeObject(), label: fakeObject(), team: 'CT' as const };
    (s as unknown as { entities: Map<number, unknown> }).entities = new Map<number, unknown>([
      [1, meEnt],
      [2, mate],
    ]);
    s.conn.onRoster({
      players: [
        { id: 1, name: 'Me', team: 'CT', k: 0, d: 0 },
        { id: 2, name: 'Mate', team: 'CT', k: 0, d: 0 },
      ],
    });
    expect(s.myTeam).toBe('CT');
    expect((s as unknown as { entities: Map<number, unknown> }).entities.size).toBe(0);
    expect(mate.sprite.calls.some((c) => c.method === 'destroy')).toBe(true);
  });

  it('applies roster updates', () => {
    s.create();
    s.conn.onRoster({ players: [{ id: 1, name: 'Me', team: 'T', k: 0, d: 0 }] });
    expect(s.game.events.payloads('hud:roster')).toHaveLength(1);
  });
});

describe('GameScene.create — welcome', () => {
  it('records our id and clears the connecting banner', () => {
    s.create();
    s.conn.onWelcome({ t: 'welcome', id: 9, map: 'testarena', tick: 0 });
    expect(s.myId).toBe(9);
    expect(s.statusText.visible).toBe(false);
  });

  it('stores the resume token and sends it back on the next join to this room', async () => {
    const m = new Map<string, string>();
    vi.stubGlobal('sessionStorage', { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => m.set(k, v) });
    try {
      s.create();
      s.conn.onWelcome({ t: 'welcome', id: 9, map: 'testarena', tick: 0, rt: 'tok-1' });
      expect(m.get('cs2d:rt:ABCD')).toBe('tok-1');
      s.create();
      connectDeferred.resolve();
      await vi.waitFor(() => expect(s.conn.send).toHaveBeenCalledWith({ t: 'join', name: 'Me', team: 'T', pv: PROTOCOL_VERSION, rt: 'tok-1' }));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('accepts a welcome with our protocol version, or none from an older server', () => {
    s.create();
    s.conn.onWelcome({ t: 'welcome', id: 9, map: 'testarena', tick: 0, pv: PROTOCOL_VERSION });
    expect(s.myId).toBe(9);
    s.create();
    s.conn.onWelcome({ t: 'welcome', id: 4, map: 'testarena', tick: 0 });
    expect(s.myId).toBe(4);
  });

  it('leaves with a reload hint when the server speaks another protocol version', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      s.create();
      s.conn.onWelcome({ t: 'welcome', id: 9, map: 'testarena', tick: 0, pv: PROTOCOL_VERSION + 1 });
      expect(s.myId).toBe(-1);
      expect(s.conn.disconnect).toHaveBeenCalled();
      expect(s.statusText.text).toBe('This room needs a newer client — reload the page');
      vi.runAllTimers();
      expect(s.game.events.payloads('session:end')).toEqual([['This room needs a newer client — reload the page']]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('saves the resume token even when it restarts for a map mismatch', () => {
    const m = new Map<string, string>();
    vi.stubGlobal('sessionStorage', { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => m.set(k, v) });
    try {
      s.create();
      s.conn.onWelcome({ t: 'welcome', id: 9, map: 'dust2', tick: 0, rt: 'tok-2' });
      expect(s.game.events.payloads('session:restart')).toHaveLength(1);
      expect(m.get('cs2d:rt:ABCD')).toBe('tok-2');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('rebuilds the game when the room runs a different map than the menu assumed', () => {
    s.create();
    s.conn.onWelcome({ t: 'welcome', id: 9, map: 'dust2', tick: 0 });
    expect(session.map).toBe('dust2');
    expect(s.conn.disconnect).toHaveBeenCalled();
    expect(s.game.events.payloads('session:restart')).toHaveLength(1);
    expect(s.myId).not.toBe(9);
  });

  it('reports match_start only once admitted, with the confirmed map, and only once per menu entry', () => {
    vi.mocked(trackMatchStart).mockClear();
    session.entry = 'join_code';
    s.create();
    s.conn.onWelcome({ t: 'welcome', id: 9, map: 'dust2', tick: 0 }); // wrong map guess: restart, not admitted yet
    expect(trackMatchStart).not.toHaveBeenCalled();
    s.create();
    s.conn.onWelcome({ t: 'welcome', id: 9, map: 'dust2', tick: 0 });
    expect(trackMatchStart).toHaveBeenCalledExactlyOnceWith('join_code', 'dust2', 'online');
    expect(session.entry).toBeUndefined();
    s.conn.onWelcome({ t: 'welcome', id: 9, map: 'dust2', tick: 0 });
    expect(trackMatchStart).toHaveBeenCalledTimes(1);
  });

  it('does not report a start when the player never left the menu for it', () => {
    vi.mocked(trackMatchStart).mockClear();
    s.create();
    s.conn.onWelcome({ t: 'welcome', id: 9, map: 'testarena', tick: 0 });
    expect(trackMatchStart).not.toHaveBeenCalled();
  });
});

describe('GameScene.create — snapshots', () => {
  beforeEach(() => {
    s.create();
    s.conn.onWelcome({ t: 'welcome', id: 1, map: 'testarena', tick: 0 });
    s.handleEvent = vi.fn();
    s.predictor.reconcile = vi.fn();
  });

  it('buffers the snapshot and stores the shared world state', () => {
    const m = { ph: 'live', end: 100, rn: 2, st: 1, sct: 0 };
    const me = { ammo: 10, reserve: 20, armor: 0, money: 800, slot: 2, weapon: 'usp', reload: 0 };
    const msg = snap({ m: m as never, g: [[1, 'ak47', 5, 5]], n: [[2, 'he', 1, 1]], z: [[3, 'smoke', 1, 1, 50, 100]], me }, [self(100, 100)]);
    const push = vi.spyOn(s.buffer, 'push');
    s.conn.onSnapshot(msg);
    expect(push).toHaveBeenCalledWith(msg);
    expect(s.lastServerTick).toBe(7);
    expect(s.match).toBe(m);
    expect(s.me).toBe(me);
    expect(s.groundItems).toHaveLength(1);
    expect(s.nades).toHaveLength(1);
    expect(s.zones).toHaveLength(1);
  });

  it('defaults absent optional sections to empty', () => {
    s.conn.onSnapshot(snap({}, [self(100, 100)]));
    expect(s.match).toBeNull();
    expect(s.groundItems).toEqual([]);
    expect(s.nades).toEqual([]);
    expect(s.zones).toEqual([]);
  });

  it('snaps hard to the server on the first snapshot', () => {
    s.conn.onSnapshot(snap({}, [self(300, 400)]));
    expect(s.spawned).toBe(true);
    expect(s.predictor.pos).toEqual({ x: 300, y: 400 });
    expect(s.predictor.reconcile).toHaveBeenCalledWith({ x: 300, y: 400 }, 3, false, undefined);
  });

  it('reconciles smoothly afterwards, and moves only while alive and out of freeze', () => {
    s.conn.onSnapshot(snap({ m: { ph: 'live', end: 1, rn: 1, st: 0, sct: 0 } }, [self(300, 400)]));
    s.predictor.pos = { x: 300, y: 400 };
    s.predictor.reconcile.mockClear();

    s.conn.onSnapshot(snap({ m: { ph: 'live', end: 1, rn: 1, st: 0, sct: 0 } }, [self(305, 400)]));
    expect(s.predictor.reconcile).toHaveBeenLastCalledWith({ x: 305, y: 400 }, 3, true, undefined);

    s.conn.onSnapshot(snap({ m: { ph: 'freeze', end: 1, rn: 1, st: 0, sct: 0 } }, [self(305, 400)]));
    expect(s.predictor.reconcile).toHaveBeenLastCalledWith({ x: 305, y: 400 }, 3, false, undefined);

    s.conn.onSnapshot(snap({ m: { ph: 'live', end: 1, rn: 1, st: 0, sct: 0 } }, [self(305, 400, 0, 0)]));
    expect(s.predictor.reconcile).toHaveBeenLastCalledWith({ x: 305, y: 400 }, 3, false, undefined);
    expect(s.alive).toBe(false);
  });

  it('hands the server loadout from SelfState to the predictor (#149)', () => {
    s.conn.onSnapshot(snap({}, [self(300, 400)]));
    s.predictor.pos = { x: 300, y: 400 };
    const me = { ammo: 30, reserve: 90, armor: 0, money: 0, slot: 1, weapon: 'ak47', reload: 0, pw: 'ak47', sw: 'glock', nades: ['flash'] };
    s.conn.onSnapshot(snap({ m: { ph: 'live', end: 1, rn: 1, st: 0, sct: 0 }, me }, [self(305, 400)]));
    expect(s.predictor.reconcile).toHaveBeenLastCalledWith({ x: 305, y: 400 }, 3, true, { slot: 1, primary: 'ak47', secondary: 'glock', nades: 1, cd: 0 });
  });

  it('treats a >200px jump (round-start respawn) as a teleport', () => {
    s.conn.onSnapshot(snap({}, [self(300, 400)]));
    s.predictor.pos = { x: 300, y: 400 };
    s.predictor.reconcile.mockClear();
    s.conn.onSnapshot(snap({}, [self(900, 900)]));
    expect(s.predictor.pos).toEqual({ x: 900, y: 900 });
    expect(s.predictor.reconcile).toHaveBeenCalledWith({ x: 900, y: 900 }, 3, false, undefined);
  });

  it('does not snap on an x of 0 (not yet placed) once spawned', () => {
    s.conn.onSnapshot(snap({}, [self(300, 400)]));
    s.predictor.pos = { x: 300, y: 400 };
    s.predictor.reconcile.mockClear();
    s.conn.onSnapshot(snap({}, [self(0, 0)]));
    expect(s.predictor.reconcile).toHaveBeenCalledWith({ x: 0, y: 0 }, 3, true, undefined);
  });

  it('publishes our vitals to the HUD', () => {
    const me = { ammo: 1, reserve: 2, armor: 3, money: 4, slot: 1, weapon: 'usp', reload: 0 };
    s.conn.onSnapshot(snap({ me }, [self(100, 100, 77)]));
    const [payload] = s.game.events.payloads('hud:self')[0];
    expect(payload).toMatchObject({ hp: 77, alive: true, me, team: 'T' });
  });

  it('emits nothing for the HUD when we are not in the snapshot', () => {
    s.conn.onSnapshot(snap({}, [[2, 1, 1, 0, 100, PFLAG.ALIVE, 'usp']]));
    expect(s.game.events.payloads('hud:self')).toHaveLength(0);
  });

  it('plays the buy sound only when the money drops after a buy request', () => {
    const me = (money: number) => ({ ammo: 1, reserve: 2, armor: 0, money, slot: 1, weapon: 'usp', reload: 0 });
    s.conn.onSnapshot(snap({ me: me(800) }, [self(100, 100)]));
    s.game.events.emit('buy', 'kevlar');
    s.conn.onSnapshot(snap({ me: me(800) }, [self(100, 100)])); // not taken yet (or refused)
    expect(sfx).not.toHaveBeenCalledWith('buy');
    s.conn.onSnapshot(snap({ me: me(150) }, [self(100, 100)]));
    expect(sfx).toHaveBeenCalledWith('buy');

    vi.mocked(sfx).mockClear();
    s.time.now = 5000; // long after the request: a later drop (halftime reset) is not a purchase
    s.conn.onSnapshot(snap({ me: me(100) }, [self(100, 100)]));
    expect(sfx).not.toHaveBeenCalled();
  });

  it('plays the reload cue only on the rising edge', () => {
    const me = (reload: number) => ({ ammo: 1, reserve: 2, armor: 0, money: 0, slot: 1, weapon: 'usp', reload });
    s.conn.onSnapshot(snap({ me: me(30) }, [self(100, 100)]));
    s.conn.onSnapshot(snap({ me: me(20) }, [self(100, 100)]));
    expect(sfx).toHaveBeenCalledTimes(1);
    expect(sfx).toHaveBeenCalledWith('reload');
    s.conn.onSnapshot(snap({ me: me(0) }, [self(100, 100)]));
    s.conn.onSnapshot(snap({ me: me(30) }, [self(100, 100)]));
    expect(sfx).toHaveBeenCalledTimes(2);
  });

  it('dispatches every event in the snapshot', () => {
    const evs: GameEvent[] = [{ e: 'defused' }, { e: 'swap' }];
    s.conn.onSnapshot(snap({ ev: evs }, [self(100, 100)]));
    expect(s.handleEvent.mock.calls.map((c) => c[0])).toEqual(evs);
  });
});

describe('GameScene.create — version skew', () => {
  it('skips an event that throws and still handles the rest of the batch', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      s.create();
      s.conn.onWelcome({ t: 'welcome', id: 1, map: 'testarena', tick: 0 });
      s.predictor.reconcile = vi.fn();
      const real = s.handleEvent.bind(s);
      s.handleEvent = vi.fn((ev: GameEvent) => {
        if (ev.e === 'defused') throw new Error('boom');
        real(ev);
      });
      s.conn.onSnapshot(snap({ ev: [{ e: 'defused' }, { e: 'match_end', winner: 'CT' }] }, [self(100, 100)]));
      expect(s.game.events.payloads('hud:matchend')).toHaveLength(1);
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('skips a null event without throwing in the log line, then handles match_end', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      s.create();
      s.conn.onWelcome({ t: 'welcome', id: 1, map: 'testarena', tick: 0 });
      s.predictor.reconcile = vi.fn();
      const evs = [null, { e: 'match_end', winner: 'CT' }] as unknown as GameEvent[];
      s.conn.onSnapshot(snap({ ev: evs }, [self(100, 100)]));
      expect(s.game.events.payloads('hud:matchend')).toHaveLength(1);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  it('plays a shot from a weapon this build does not know, then handles match_end', () => {
    s.create();
    s.conn.onWelcome({ t: 'welcome', id: 1, map: 'testarena', tick: 0 });
    s.predictor.reconcile = vi.fn();
    const evs = [
      { e: 'shot', id: 2, x: 0, y: 0, tx: 10, ty: 0, w: 'railgun' },
      { e: 'match_end', winner: 'CT' },
    ] as unknown as GameEvent[];
    s.conn.onSnapshot(snap({ ev: evs }, [self(100, 100)]));
    expect(sfx).toHaveBeenCalledWith('shot_rifle', { x: 0, y: 0 }, expect.anything());
    expect(s.game.events.payloads('hud:matchend')).toHaveLength(1);
  });

  it('sends the player back to the menu with a reload hint for a map this build does not know', () => {
    session.map = 'nuke2099';
    expect(() => s.create()).not.toThrow();
    expect(s.game.events.payloads('session:end')).toEqual([['This room needs a newer client — reload the page']]);
    expect(s.conn.connect).not.toHaveBeenCalled();
  });
});

describe('GameScene — reconnect on a dropped connection', () => {
  // wall-clock timers: a hidden tab never runs the scene clock
  let timeouts: Mock;
  const lastDelayed = (): [number, () => void] => {
    const [cb, delay] = timeouts.mock.calls.at(-1) as [() => void, number];
    return [delay, cb];
  };
  let joinField: { value: string };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    timeouts = vi.spyOn(globalThis, 'setTimeout') as unknown as Mock;
    joinField = { value: '' };
    vi.stubGlobal('document', { getElementById: (id: string) => (id === 'menu-join-code' ? joinField : null) });
  });

  async function joined(): Promise<void> {
    s.create();
    connectDeferred.resolve();
    await vi.waitFor(() => expect(s.conn.send).toHaveBeenCalled());
    s.conn.send.mockClear();
  }

  it('retries the same room after an unexpected close, showing Reconnecting…', async () => {
    await joined();
    s.conn.onClose(1006, '');
    expect(s.statusText.text).toMatch(/^Reconnecting…/);
    const [delay, retry] = lastDelayed();
    expect(delay).toBeGreaterThan(0);
    expect(s.game.events.emitted.some((e) => e.event === 'session:end')).toBe(false);

    s.conn.connect.mockReturnValueOnce(Promise.resolve());
    retry();
    expect(s.conn.connect).toHaveBeenCalledTimes(2);
    expect(s.conn.connect).toHaveBeenLastCalledWith('ws://h?room=ABCD');
    await vi.waitFor(() => expect(s.conn.send).toHaveBeenCalledWith({ t: 'join', name: 'Me', team: 'T', pv: PROTOCOL_VERSION }));
  });

  it('does not ask for bots again when it rejoins', async () => {
    session.botsRequested = { perTeam: 5, difficulty: 'normal' };
    await joined();
    s.conn.onClose(1006, '');
    s.conn.connect.mockReturnValueOnce(Promise.resolve());
    lastDelayed()[1]();
    await vi.waitFor(() => expect(s.conn.send).toHaveBeenCalled());
    expect(s.conn.send).toHaveBeenCalledTimes(1);
    expect(s.conn.send).toHaveBeenCalledWith(expect.objectContaining({ t: 'join' }));
  });

  it.each([4004, 4003, 1008])('does not retry a %i close', async (code) => {
    await joined();
    s.conn.onClose(code, 'nope');
    expect(s.statusText.text).not.toMatch(/Reconnecting/);
    expect(lastDelayed()[0]).toBe(3000); // the session-end timer, not a retry
    vi.advanceTimersByTime(2999);
    expect(s.game.events.emitted.some((e) => e.event === 'session:end')).toBe(false);
    vi.advanceTimersByTime(1);
    expect(s.game.events.emitted.some((e) => e.event === 'session:end')).toBe(true);
    expect(s.conn.connect).toHaveBeenCalledTimes(1);
    expect(joinField.value).toBe('');
  });

  it('gives up after a bounded number of retries and prefills the join field', async () => {
    await joined();
    s.conn.connect.mockImplementation(() => Promise.reject(new Error('down')));
    s.conn.onClose(1006, '');
    const delays: number[] = [];
    for (let i = 0; i < 3; i++) {
      const [delay, retry] = lastDelayed();
      delays.push(delay);
      const before = timeouts.mock.calls.length;
      retry();
      await vi.waitFor(() => expect(timeouts.mock.calls).toHaveLength(before + 1));
    }
    expect(delays[1]).toBeGreaterThan(delays[0]);
    expect(delays[2]).toBeGreaterThan(delays[1]);
    expect(s.conn.connect).toHaveBeenCalledTimes(4);
    expect(s.statusText.text).toBe('disconnected from server');
    expect(joinField.value).toBe('ABCD');
    const [delay, done] = lastDelayed();
    expect(delay).toBe(3000);
    expect(s.game.events.emitted.some((e) => e.event === 'session:end')).toBe(false);
    done();
    expect(s.game.events.emitted.find((e) => e.event === 'session:end')?.args).toEqual(['disconnected from server']);
  });

  it('a drop while a retry is already pending replaces it instead of adding a second timer', async () => {
    await joined();
    s.conn.onClose(1006, '');
    s.conn.onClose(1006, '');
    expect(vi.getTimerCount()).toBe(1);
  });

  it('a successful rejoin restores the full retry budget', async () => {
    await joined();
    s.conn.onClose(1006, '');
    s.conn.connect.mockReturnValueOnce(Promise.resolve());
    lastDelayed()[1]();
    await vi.waitFor(() => expect(s.conn.send).toHaveBeenCalled());
    s.conn.onWelcome({ t: 'welcome', id: 9, map: 'testarena', tick: 0 });
    expect(s.myId).toBe(9);
    const first = lastDelayed()[0];
    s.conn.onClose(1006, '');
    expect(lastDelayed()[0]).toBe(first);
    expect(s.spawned).toBe(false);
  });

  it('times out with a clear message when the server never answers the first connect', async () => {
    const { ConnectTimeoutError } = await import('../src/net/connection.js');
    s.create();
    connectDeferred.reject(new ConnectTimeoutError('ws://h?room=ABCD'));
    await vi.waitFor(() => expect(s.statusText.text).toMatch(/did not answer/));
  });
});

describe('GameScene — pause panel and leaving', () => {
  const handlers = () => (initPause as Mock).mock.calls.at(-1)![0] as { onLeave: () => void; onOpen: () => void; onClose: () => void };

  it('Leave match closes the socket, reports a quit and returns to the menu', () => {
    s.create();
    const ended = vi.fn();
    s.game.events.on('session:end', ended);
    handlers().onLeave();
    expect(s.conn.disconnect).toHaveBeenCalledTimes(1);
    expect(trackMatchLeave).toHaveBeenCalledWith('quit');
    expect(ended).toHaveBeenCalledTimes(1);
    expect(ended.mock.calls[0]).toEqual([]);
    expect(teardownPause).toHaveBeenCalled();
  });

  it('leaving while reconnecting cancels the pending retry', async () => {
    vi.stubGlobal('document', { getElementById: () => null });
    s.create();
    connectDeferred.resolve();
    await vi.waitFor(() => expect(s.conn.send).toHaveBeenCalled());
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    s.conn.onClose(1006, '');
    expect(vi.getTimerCount()).toBe(1);
    handlers().onLeave();
    expect(vi.getTimerCount()).toBe(0);
    vi.runAllTimers();
    expect(s.conn.connect).toHaveBeenCalledTimes(1);
    expect(s.game.events.emitted.filter((e) => e.event === 'session:end')).toHaveLength(1);
  });

  it('ignores hotkeys and sends no buttons while the panel is open', () => {
    s.create();
    handlers().onOpen();
    hotkeys.get('ONE')!();
    expect(s.pendingSlot).toBeUndefined();
    expect(s.pollButtons()).toBe(0);
    handlers().onClose();
    hotkeys.get('ONE')!();
    expect(s.pendingSlot).toBe(1);
  });

  it('keeps a click held through closing the panel from turning into a shot', () => {
    s.create();
    handlers().onOpen();
    s.input.activePointer.isDown = true;
    handlers().onClose();
    expect(s.attackLatched).toBe(true);
  });

  it('hides the panel when the session ends', () => {
    s.create();
    s.conn.onClose(4004, '');
    expect(teardownPause).toHaveBeenCalled();
  });
});
