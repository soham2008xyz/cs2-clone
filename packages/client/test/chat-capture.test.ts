// @vitest-environment jsdom
// Regression test for #127: Phaser's key capture called preventDefault on the
// game keys at window level, so chat could not type w/a/s/d/r/e/g/1-4. This
// runs GameScene.create against Phaser's real KeyboardManager + KeyboardPlugin
// and the real DOM chat overlay.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeFactory, fakeObject, FakeEmitter } from './phaserFakes.js';

vi.mock('phaser', () => ({
  default: { Scene: class {}, BlendModes: { ADD: 1 }, Geom: { Circle: class {} } },
}));
vi.mock('../src/audio/sfx.js', () => ({ sfx: vi.fn() }));
vi.mock('../src/audio/synth.js', () => ({ toggleMute: vi.fn(), unlockAudio: vi.fn() }));
vi.mock('../src/render/mapRender.js', () => ({ renderMap: vi.fn() }));
vi.mock('../src/analytics.js', () => ({ trackMatchStart: vi.fn(), trackMatchEnd: vi.fn() }));
vi.mock('../src/scenes/BootScene.js', () => ({ playerTexture: (_s: unknown, team: string) => `player_${team}` }));

const { GameScene } = await import('../src/scenes/GameScene.js');
const { teardownChat } = await import('../src/chat.js');
const { session } = await import('../src/session.js');

// Phaser's keyboard classes are plain CommonJS; load the real ones (the bare
// 'phaser' import is mocked above because the full build needs a canvas).
// The path goes through a variable because Phaser ships no types for src/.
type Ctor = new (arg: unknown) => Record<string, unknown> & { boot(): void; destroy(): void };
const phaserSrc = async (path: string): Promise<Ctor> =>
  ((await import(/* @vite-ignore */ `phaser/src/input/keyboard/${path}`)) as { default: Ctor }).default;
const KeyboardManager = await phaserSrc('KeyboardManager.js');
const KeyboardPlugin = await phaserSrc('KeyboardPlugin.js');

let manager: InstanceType<Ctor>;
let scene: { create(): void; chatOpen: boolean; conn: Record<string, unknown> };
let input: HTMLInputElement;

/** Mirrors what Phaser's InputManager and InputPlugin hand the keyboard classes. */
function realKeyboard(): unknown {
  const gameEvents = new FakeEmitter();
  manager = new KeyboardManager({
    config: { inputKeyboard: true, inputKeyboardEventTarget: window, inputKeyboardCapture: [] },
    events: new FakeEmitter(),
    game: { events: gameEvents },
  });
  manager.boot();
  const pluginEvents = new FakeEmitter();
  const sysEvents = new FakeEmitter();
  const plugin = new KeyboardPlugin({
    systems: { game: { events: gameEvents } },
    scene: { sys: { settings: { input: {} }, events: sysEvents, canInput: () => true } },
    manager: { keyboard: manager, events: new FakeEmitter() },
    pluginEvents,
  });
  pluginEvents.emit('boot');
  pluginEvents.emit('start');
  return plugin;
}

const keydown = (target: EventTarget, key: string, keyCode: number): KeyboardEvent => {
  const ev = new KeyboardEvent('keydown', { key, keyCode, bubbles: true, cancelable: true });
  target.dispatchEvent(ev);
  return ev;
};

beforeEach(() => {
  document.body.innerHTML = '<div id="chat-log"></div><input id="chat-input" style="display:none" />';
  input = document.getElementById('chat-input') as HTMLInputElement;
  Object.assign(session, { name: 'Me', roomCode: 'ABCD', map: 'testarena', team: 'T', botsRequested: undefined, entry: undefined });

  scene = new GameScene() as unknown as typeof scene;
  const factory = fakeFactory();
  Object.assign(scene, {
    add: factory.add,
    make: { graphics: () => fakeObject() },
    cameras: { main: fakeObject() },
    scale: Object.assign(new FakeEmitter(), { width: 1600, height: 900 }),
    game: { events: new FakeEmitter() },
    events: new FakeEmitter(),
    input: { keyboard: realKeyboard(), once: vi.fn(), activePointer: { isDown: false } },
    scene: { launch: vi.fn() },
    time: { addEvent: vi.fn(() => fakeObject()), delayedCall: vi.fn(), now: 0 },
  });
  scene.conn = Object.assign(scene.conn, { send: vi.fn(), disconnect: vi.fn(), connect: vi.fn(() => new Promise(() => {})) });
  scene.create();
});

afterEach(() => {
  teardownChat();
  manager.destroy();
});

describe('chat vs Phaser key capture (#127)', () => {
  // every key GameScene registers with addKeys, as the browser reports it
  const gameKeys: [string, number][] = [
    ['w', 87], ['a', 65], ['s', 83], ['d', 68],
    ['r', 82], ['e', 69], ['g', 71],
    ['1', 49], ['2', 50], ['3', 51], ['4', 52],
  ];

  it.each(gameKeys)('typing "%s" into the open chat is not defaultPrevented', (key, code) => {
    keydown(window, 'Enter', 13);
    expect(scene.chatOpen).toBe(true);
    expect(document.activeElement).toBe(input);
    expect(keydown(input, key, code).defaultPrevented).toBe(false);
  });

  it('the game keys stay registered with Phaser', () => {
    expect(scene.chatOpen).toBe(false);
    expect((scene as unknown as { keys: Record<string, unknown> }).keys).toHaveProperty('W');
    expect((scene as unknown as { keys: Record<string, unknown> }).keys).toHaveProperty('FOUR');
  });
});
