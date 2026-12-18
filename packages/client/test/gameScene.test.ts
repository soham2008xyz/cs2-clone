import { describe, expect, it, vi } from 'vitest';
import { BTN, TICK_MS, type TeamId } from '@cs2d/shared';
import { methodsCalled } from './phaserFakes.js';
import { g, remote, sampled, textures, useUpdateScene } from './gameSceneHarness.js';

vi.mock('phaser', () => ({
  default: { Scene: class {}, BlendModes: { ADD: 1 }, Geom: { Circle: class {} } },
}));
vi.mock('../src/audio/sfx.js', () => ({ sfx: vi.fn() }));
vi.mock('../src/audio/synth.js', () => ({ toggleMute: vi.fn(), unlockAudio: vi.fn() }));
vi.mock('../src/render/mapRender.js', () => ({ renderMap: vi.fn() }));
vi.mock('../src/chat.js', () => ({ appendChatLine: vi.fn(), initChat: vi.fn() }));
vi.mock('../src/pause.js', () => ({ initPause: vi.fn(), teardownPause: vi.fn() }));
vi.mock('../src/scenes/BootScene.js', () => ({ playerTexture: (_s: unknown, team: TeamId) => `player_${team}` }));

const { GameScene } = await import('../src/scenes/GameScene.js');
const { sfx } = await import('../src/audio/sfx.js');

useUpdateScene(GameScene, vi.mocked(sfx));

describe('GameScene.update — input', () => {
  it('does nothing before the welcome / first snapshot', () => {
    g.myId = -1;
    g.update(0, TICK_MS * 3);
    expect(g.conn.send).not.toHaveBeenCalled();
  });

  it('sends one input per elapsed tick with the held buttons', () => {
    g.keys.W.isDown = true;
    g.keys.SHIFT.isDown = true;
    g.input.activePointer.isDown = true;
    g.update(0, TICK_MS * 2);
    expect(g.conn.send).toHaveBeenCalledTimes(2);
    const input = g.conn.send.mock.calls[0][0] as { b: number };
    expect(input.b).toBe(BTN.UP | BTN.WALK | BTN.ATTACK);
  });

  it('fires on the left button only', () => {
    g.input.activePointer.isDown = true;
    g.input.activePointer.buttons = 2; // right button
    g.update(0, TICK_MS);
    expect((g.conn.send.mock.calls[0][0] as { b: number }).b).toBe(0);
    g.input.activePointer.buttons = 1;
    g.update(0, TICK_MS);
    expect((g.conn.send.mock.calls[1][0] as { b: number }).b).toBe(BTN.ATTACK);
  });

  it('keeps sending inputs while holding a weapon this build does not know', () => {
    g.predictor.reconcile(g.predictor.pos, 0, true, { slot: 1, primary: 'railgun', nades: 0 });
    g.update(0, TICK_MS);
    expect(g.conn.send).toHaveBeenCalledTimes(1);
  });

  it('sends no buttons while the chat box is open', () => {
    g.chatOpen = true;
    g.keys.D.isDown = true;
    g.update(0, TICK_MS);
    expect((g.conn.send.mock.calls[0][0] as { b: number }).b).toBe(0);
  });

  it('drops ATTACK while the buy menu is open but keeps movement', () => {
    g.game.events.on('buy:toggle', (g as unknown as { onBuyToggle: (...a: unknown[]) => void }).onBuyToggle, g);
    g.game.events.emit('buy:toggle', true);
    g.keys.W.isDown = true;
    g.input.activePointer.isDown = true;
    g.update(0, TICK_MS);
    expect((g.conn.send.mock.calls[0][0] as { b: number }).b).toBe(BTN.UP);
  });

  it('keeps a click held across the menu closing from firing until released', () => {
    g.game.events.on('buy:toggle', (g as unknown as { onBuyToggle: (...a: unknown[]) => void }).onBuyToggle, g);
    g.game.events.emit('buy:toggle', true);
    g.input.activePointer.isDown = true;
    g.game.events.emit('buy:toggle', false);
    g.update(0, TICK_MS);
    expect((g.conn.send.mock.calls[0][0] as { b: number }).b).toBe(0);
    g.input.activePointer.isDown = false;
    g.update(0, TICK_MS);
    g.input.activePointer.isDown = true;
    g.update(0, TICK_MS);
    expect((g.conn.send.mock.calls[2][0] as { b: number }).b).toBe(BTN.ATTACK);
  });

  it('forwards a pending weapon-slot switch exactly once', () => {
    (g as unknown as { pendingSlot?: number }).pendingSlot = 3;
    g.update(0, TICK_MS * 2);
    const [first, second] = g.conn.send.mock.calls.map(([m]) => m as { w?: number });
    expect(first.w).toBe(3);
    expect(second.w).toBeUndefined();
  });
});

describe('GameScene.update — entities and camera', () => {
  it('places self at the predicted position and remote players at their sampled state', () => {
    sampled.set(2, remote(100, 200));
    sampled.set(3, remote(300, 400, 0)); // dead enemy
    g.update(0, 0);
    expect(g.entities.get(1)?.sprite.x).toBe(g.predictor.pos.x);
    expect(g.entities.get(2)?.sprite).toMatchObject({ x: 100, y: 200, visible: true });
    expect(g.entities.get(3)?.sprite.visible).toBe(false);
    expect(g.friendLayer.calls.filter((c) => c.method === 'add')).toHaveLength(4); // self + mate: sprite + label
    expect(g.enemyLayer.calls.filter((c) => c.method === 'add')).toHaveLength(2);
  });

  it('tags each name label with the player team', () => {
    sampled.set(2, remote(100, 200));
    sampled.set(3, remote(300, 400));
    g.update(0, 0);
    expect(g.entities.get(2)?.label.text).toBe('[T] Mate');
    expect(g.entities.get(3)?.label.text).toBe('[CT] Enemy');
  });

  it('hides a remote entity once it drops out of the snapshot instead of freezing it', () => {
    sampled.set(3, remote(300, 400));
    g.update(0, 0);
    expect(g.entities.get(3)?.sprite).toMatchObject({ x: 300, y: 400, visible: true });
    sampled.delete(3); // server stopped sending the enemy: no longer in sight
    g.update(0, 0);
    expect(g.entities.get(3)?.sprite.visible).toBe(false);
    expect(g.entities.get(3)?.label.visible).toBe(false);
    sampled.set(3, remote(310, 410)); // back in sight
    g.update(0, 0);
    expect(g.entities.get(3)?.sprite).toMatchObject({ x: 310, y: 410, visible: true });
  });

  it('skips sampled players missing from the roster', () => {
    sampled.set(99, remote(1, 1));
    g.update(0, 0);
    expect(g.entities.has(99)).toBe(false);
  });

  it('follows self while alive and announces it once', () => {
    g.update(0, 0);
    g.update(0, 0);
    expect(methodsCalled(g.cameras.main).filter((m) => m === 'startFollow')).toHaveLength(1);
    expect(g.spectateTarget).toBe(1);
    expect(g.game.events.payloads('hud:spectate')).toEqual([[null]]);
    expect(g.listener).toEqual(g.predictor.pos);
  });

  it('spectates a living teammate when dead and uses their position for vision', () => {
    g.alive = false;
    sampled.set(2, remote(100, 200));
    sampled.set(3, remote(300, 400));
    g.update(0, 0);
    expect(g.spectateTarget).toBe(2);
    expect(g.game.events.payloads('hud:spectate')).toEqual([['Mate']]);
    expect(g.listener).toEqual({ x: 100, y: 200 });
  });

  it('keeps own position for vision when dead with no living teammate', () => {
    g.alive = false;
    sampled.set(2, remote(100, 200, 0));
    g.update(0, 0);
    expect(g.spectateTarget).not.toBe(2);
    expect(g.listener).toEqual(g.predictor.pos);
  });

  it('goes back to the own entity once the spectated teammate dies and no one is left', () => {
    g.alive = false;
    sampled.set(2, remote(100, 200));
    g.update(0, 0);
    expect(g.spectateTarget).toBe(2);

    sampled.set(2, remote(100, 200, 0)); // the last teammate dies
    g.update(0, 0);
    const own = g.entities.get(1)!.sprite;
    const follows = g.cameras.main.calls.filter((c) => c.method === 'startFollow');
    expect(follows.at(-1)!.args[0]).toBe(own);
    expect({ x: own.x, y: own.y }).toEqual(g.listener);
    expect(g.listener).toEqual(g.predictor.pos);
    expect(g.spectateTarget).toBe(1);
    expect(g.game.events.payloads('hud:spectate').at(-1)).toEqual([null]);
  });

  it('keeps following self during warmup even while dead', () => {
    g.alive = false;
    g.match = { ph: 'waiting', end: 0, rn: 0, st: 0, sct: 0 };
    g.update(0, 0);
    expect(g.spectateTarget).toBe(1);
  });

  it('draws the vision polygon from the camera subject', () => {
    g.update(0, 0);
    expect(methodsCalled(g.visionGfx)).toEqual(expect.arrayContaining(['clear', 'beginPath', 'moveTo', 'lineTo', 'closePath', 'fillPath']));
  });
});

describe('GameScene.update — bomb', () => {
  it('hides the bomb when none is on the ground', () => {
    g.update(0, 0);
    expect(g.bombSprite.visible).toBe(false);
  });

  it('shows a dropped bomb untinted', () => {
    g.match = { ph: 'live', end: 6000, rn: 1, st: 0, sct: 0, bomb: [50, 60, 0] };
    g.update(0, 0);
    expect(g.bombSprite).toMatchObject({ visible: true, x: 50, y: 60, tint: undefined });
    expect(sfx).not.toHaveBeenCalled();
  });

  it('blinks a planted bomb and schedules the next beep from the timer', () => {
    g.match = { ph: 'planted', end: 40 * 60, rn: 1, st: 0, sct: 0, bomb: [50, 60, 1] };
    g.update(0, 0);
    expect(g.bombSprite.tint).toBeTypeOf('number');
    expect(sfx).toHaveBeenCalledWith('bomb_beep', { x: 50, y: 60 }, g.listener);
    expect(g.nextBeepAt).toBe(1000 + 1000); // 40s left -> slowest 1s interval

    vi.mocked(sfx).mockClear();
    g.update(0, 0); // same instant: no second beep yet
    expect(sfx).not.toHaveBeenCalled();
  });

  it('silences a planted bomb once the round has ended (#140)', () => {
    // Ts won by elimination: bomb still planted, `end` is now the short round-end countdown
    g.match = { ph: 'round_end', end: 5 * 60, rn: 1, st: 1, sct: 0, bomb: [50, 60, 1] };
    g.update(0, 0);
    expect(g.bombSprite).toMatchObject({ visible: true, x: 50, y: 60, tint: undefined });
    expect(sfx).not.toHaveBeenCalledWith('bomb_beep', expect.anything(), expect.anything());
  });
});

describe('GameScene.update — ground items, grenades, zones', () => {
  it('creates, moves and prunes ground weapon sprites', () => {
    g.groundItems = [[7, 'ak47', 10, 20]];
    g.update(0, 0);
    const sprite = g.itemSprites.get(7)!;
    g.groundItems = [[7, 'ak47', 15, 25]];
    g.update(0, 0);
    expect(g.itemSprites.get(7)).toBe(sprite);
    expect(sprite).toMatchObject({ x: 15, y: 25 });

    g.groundItems = [];
    g.update(0, 0);
    expect(g.itemSprites.size).toBe(0);
    expect(sprite.destroyed).toBe(true);
  });

  it('colors in-flight grenades by kind and prunes them after they land', () => {
    g.nades = [
      [1, 'flash', 0, 0],
      [2, 'molotov', 0, 0],
    ];
    g.update(0, 0);
    expect(g.nadeSprites.get(1)?.fillColor).toBe(0xdddddd);
    expect(g.nadeSprites.get(2)?.fillColor).toBe(0x8b3a1a);

    const dot = g.nadeSprites.get(1)!;
    g.nades = [];
    g.update(0, 0);
    expect(g.nadeSprites.size).toBe(0);
    expect(dot.destroyed).toBe(true);
  });

  it('renders textured smoke and fire effects, then tears them down', () => {
    for (const key of ['smokepuff', 'flame', 'glow']) textures.add(key);
    g.zones = [
      [1, 'smoke', 100, 100, 80, 600],
      [2, 'fire', 200, 200, 60, 600],
    ];
    g.update(0, 0);
    expect(g.smokeClouds.get(1)).toHaveLength(7);
    expect(g.fireFx.has(2)).toBe(true);
    expect(methodsCalled(g.zoneGfx)).toEqual(['clear']); // no vector fallback drawn

    const puffs = g.smokeClouds.get(1)!;
    const fire = g.fireFx.get(2)!;
    g.zones = [];
    g.update(0, 0);
    expect(g.smokeClouds.size).toBe(0);
    expect(g.fireFx.size).toBe(0);
    expect(puffs.every((p) => p.destroyed)).toBe(true);
    expect(fire.emitter.destroyed && fire.glow.destroyed).toBe(true);
  });

  it('falls back to vector circles when particle textures are missing', () => {
    g.zones = [
      [1, 'smoke', 100, 100, 80, 600],
      [2, 'fire', 200, 200, 60, 600],
    ];
    g.update(0, 0);
    expect(g.smokeClouds.size).toBe(0);
    expect(g.fireFx.size).toBe(0);
    expect(methodsCalled(g.zoneGfx).filter((m) => m === 'fillCircle')).toHaveLength(3); // smoke 1 + fire 2
  });
});

describe('GameScene.update — tracers', () => {
  it('draws live tracers and drops expired ones', () => {
    g.tracers = [
      { x: 0, y: 0, tx: 10, ty: 10, until: 1050 },
      { x: 0, y: 0, tx: 20, ty: 20, until: 900 },
    ];
    g.update(0, 0);
    expect(g.tracers).toHaveLength(1);
    expect(methodsCalled(g.tracerGfx).filter((m) => m === 'lineBetween')).toHaveLength(1);
  });
});
