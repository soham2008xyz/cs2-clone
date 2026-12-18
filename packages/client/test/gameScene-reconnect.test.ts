import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { PROTOCOL_VERSION } from '@cs2d/shared';
import { connectDeferred, hotkeys, s, useCreateScene } from './gameSceneCreateHarness.js';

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
const { session } = await import('../src/session.js');
const { trackMatchLeave } = await import('../src/analytics.js');
const { initPause, teardownPause } = await import('../src/pause.js');

useCreateScene(GameScene);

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
