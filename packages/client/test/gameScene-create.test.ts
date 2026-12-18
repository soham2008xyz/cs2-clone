import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { FakeObject } from './phaserFakes.js';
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
const { sfx } = await import('../src/audio/sfx.js');
const { changeVolume, toggleMute, unlockAudio } = await import('../src/audio/synth.js');
const { renderMap } = await import('../src/render/mapRender.js');
const { initChat } = await import('../src/chat.js');

useCreateScene(GameScene);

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
