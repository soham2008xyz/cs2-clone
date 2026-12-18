import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PFLAG, type GameEvent } from '@cs2d/shared';
import { s, self, snap, useCreateScene } from './gameSceneCreateHarness.js';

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

useCreateScene(GameScene);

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
