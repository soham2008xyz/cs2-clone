import { describe, expect, it, vi, type Mock } from 'vitest';
import { PROTOCOL_VERSION, type GameEvent } from '@cs2d/shared';
import { fakeObject } from './phaserFakes.js';
import { connectDeferred, s, self, snap, useCreateScene } from './gameSceneCreateHarness.js';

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
const { appendChatLine } = await import('../src/chat.js');
const { session } = await import('../src/session.js');
const { trackMatchStart } = await import('../src/analytics.js');

useCreateScene(GameScene);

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
