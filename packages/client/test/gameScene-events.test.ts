import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RosterEntry, TeamId } from '@cs2d/shared';
import { fakeObject, methodsCalled, type FakeObject } from './phaserFakes.js';
import { created, g, remote, roster, sampled, textures, useUpdateScene, type GameInternals } from './gameSceneHarness.js';

vi.mock('phaser', () => ({
  default: { Scene: class {}, BlendModes: { ADD: 1 }, Geom: { Circle: class {} } },
}));
vi.mock('../src/audio/sfx.js', () => ({ sfx: vi.fn() }));
vi.mock('../src/audio/synth.js', () => ({ toggleMute: vi.fn(), unlockAudio: vi.fn() }));
vi.mock('../src/render/mapRender.js', () => ({ renderMap: vi.fn() }));
vi.mock('../src/chat.js', () => ({ appendChatLine: vi.fn(), initChat: vi.fn() }));
vi.mock('../src/pause.js', () => ({ initPause: vi.fn(), teardownPause: vi.fn() }));
vi.mock('../src/scenes/BootScene.js', () => ({ playerTexture: (_s: unknown, team: TeamId) => `player_${team}` }));

const { GameScene, MAX_TRACERS } = await import('../src/scenes/GameScene.js');
const { sfx } = await import('../src/audio/sfx.js');

useUpdateScene(GameScene, vi.mocked(sfx));

describe('GameScene.handleEvent', () => {
  it('records a tracer for a gunshot and adds a muzzle flash when the texture exists', () => {
    textures.add('muzzle');
    g.handleEvent({ e: 'shot', id: 2, x: 0, y: 0, tx: 100, ty: 0, w: 'ak47' });
    expect(g.tracers).toHaveLength(1);
    expect(created.some((o) => o.factory === 'image' && (o.args as unknown[])[2] === 'muzzle')).toBe(true);
    expect(sfx).toHaveBeenCalledWith('shot_rifle', { x: 0, y: 0 }, g.listener);
  });

  it('adds no muzzle flash for knife swings', () => {
    textures.add('muzzle');
    g.handleEvent({ e: 'shot', id: 2, x: 0, y: 0, tx: 10, ty: 0, w: 'knife' });
    expect(created).toHaveLength(0);
  });

  it('reports kills to the HUD with names and our involvement', () => {
    g.handleEvent({ e: 'kill', k: 1, v: 3, w: 'ak47' });
    g.handleEvent({ e: 'kill', k: 0, v: 1, w: 'c4' });
    expect(g.game.events.payloads('hud:kill')).toEqual([
      [{ killer: 'Me', victim: 'Enemy', weapon: 'AK-47', meKiller: true, meVictim: false }],
      [{ killer: '', victim: 'Me', weapon: 'C4', meKiller: false, meVictim: true }],
    ]);
    expect(sfx).toHaveBeenCalledWith('kill');
  });

  it('shakes the camera for a nearby HE but not a distant one', () => {
    const { x, y } = g.predictor.pos;
    g.handleEvent({ e: 'he_pop', x: x + 50, y });
    g.handleEvent({ e: 'he_pop', x: x + 5000, y });
    expect(methodsCalled(g.cameras.main).filter((m) => m === 'shake')).toHaveLength(1);
    expect(sfx).toHaveBeenCalledTimes(2);
  });

  it('ends the session after the match-end banner', () => {
    vi.useFakeTimers();
    try {
      g.handleEvent({ e: 'match_end', winner: 'CT' });
      expect(g.game.events.payloads('hud:matchend')).toHaveLength(1);
      vi.advanceTimersByTime(7999);
      expect(g.conn.disconnect).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1); // wall clock only: a hidden tab never runs the scene clock
      expect(g.time.delayedCall).not.toHaveBeenCalled();
      expect(g.conn.disconnect).toHaveBeenCalled();
      expect(g.game.events.payloads('session:end')).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('GameScene.applyRoster', () => {
  it('rebuilds entities that left or switched sides and keeps the rest', () => {
    g.update(0, 0); // creates entity 1
    sampled.set(2, remote(1, 1));
    sampled.set(3, remote(2, 2));
    g.update(0, 0);
    const mate = g.entities.get(2)!;
    const enemy = g.entities.get(3)!;

    g.applyRoster(roster([1, 'Me', 'T'], [2, 'Mate', 'CT'])); // mate swapped, enemy left
    expect(g.entities.has(1)).toBe(true);
    expect(g.entities.has(2)).toBe(false);
    expect(g.entities.has(3)).toBe(false);
    expect(mate.sprite.destroyed && enemy.label.destroyed).toBe(true);
    expect(g.game.events.payloads('hud:roster')).toHaveLength(1);
  });

  const followTargets = (): unknown[] => g.cameras.main.calls.filter((c) => c.method === 'startFollow').map((c) => c.args[0]);
  const layerOf = (o: FakeObject): 'friend' | 'enemy' | 'both' | 'none' => {
    const inFriend = g.friendLayer.calls.some((c) => c.method === 'add' && c.args[0] === o);
    const inEnemy = g.enemyLayer.calls.some((c) => c.method === 'add' && c.args[0] === o);
    return inFriend && inEnemy ? 'both' : inFriend ? 'friend' : inEnemy ? 'enemy' : 'none';
  };

  it('follows the new own sprite after a side swap flips every team', () => {
    g.update(0, 0);
    const oldSprite = g.entities.get(1)!.sprite;
    expect(followTargets()).toEqual([oldSprite]);

    g.applyRoster(roster([1, 'Me', 'CT'], [2, 'Mate', 'CT'], [3, 'Enemy', 'T'])); // what Room.swapSides sends
    g.update(0, 0);
    const newSprite = g.entities.get(1)!.sprite;
    expect(newSprite).not.toBe(oldSprite);
    expect(followTargets().at(-1)).toBe(newSprite);
    expect(g.spectateTarget).toBe(1);
  });

  it('drops the spectate target when the spectated teammate is rebuilt', () => {
    g.alive = false;
    sampled.set(2, remote(100, 200));
    g.update(0, 0);
    const oldMate = g.entities.get(2)!.sprite;
    expect(followTargets().at(-1)).toBe(oldMate);

    g.applyRoster(roster([1, 'Me', 'CT'], [2, 'Mate', 'CT'], [3, 'Enemy', 'T']));
    g.update(0, 0);
    expect(followTargets().at(-1)).toBe(g.entities.get(2)!.sprite);
    expect(g.entities.get(2)!.sprite).not.toBe(oldMate);
  });

  it('puts every entity in the layer that matches the current teams after the local player switches team', () => {
    g.match = { ph: 'waiting', end: 0, rn: 0, st: 0, sct: 0 };
    g.roster = new Map(roster([1, 'Me', 'T'], [2, 'Mate', 'T'], [3, 'Enemy', 'CT'], [4, 'Other', 'CT']).map((e) => [e.id, e]));
    for (const id of [2, 3, 4]) sampled.set(id, remote(id, id));
    g.update(0, 0);

    g.applyRoster(roster([1, 'Me', 'CT'], [2, 'Mate', 'T'], [3, 'Enemy', 'CT'], [4, 'Other', 'CT'])); // only we switched
    g.update(0, 0);
    expect(g.myTeam).toBe('CT');
    for (const [id, e] of g.entities) {
      const want = id === g.myId || g.roster.get(id)!.team === g.myTeam ? 'friend' : 'enemy';
      expect(layerOf(e.sprite), `sprite ${id}`).toBe(want);
      expect(layerOf(e.label), `label ${id}`).toBe(want);
    }
    expect(followTargets().at(-1)).toBe(g.entities.get(1)!.sprite);
  });
});

describe('GameScene — connection loss', () => {
  type Ending = GameInternals & { statusText: FakeObject; endSession(msg: string): void };

  it('shows the message, then emits session:end with it after the delay — once', () => {
    const s = g as Ending;
    s.statusText = fakeObject();
    const ended = vi.fn();
    s.game.events.on('session:end', ended);

    vi.useFakeTimers();
    try {
      s.endSession('room not found');
      s.endSession('disconnected from server'); // e.g. onerror then onclose
      expect(methodsCalled(s.statusText)).toContain('setText');
      expect(vi.getTimerCount()).toBe(1);
      expect(ended).not.toHaveBeenCalled();
      vi.runAllTimers(); // wall clock, so it also fires in a hidden tab
      expect(ended).toHaveBeenCalledTimes(1);
      expect(ended).toHaveBeenCalledWith('room not found');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('GameScene.handleEvent — match flow and effects', () => {
  const banners = () => g.game.events.payloads('hud:banner').map(([b]) => b as { text: string; color: string; ttl: number });

  it('forwards hit and hurt feedback to the HUD with sound', () => {
    g.handleEvent({ e: 'hit', id: 1, target: 3, d: 27 });
    g.handleEvent({ e: 'hurt', d: 12, from: 3 });
    expect(g.game.events.payloads('hud:hitmarker')).toHaveLength(1);
    expect(g.game.events.payloads('hud:hurt')).toEqual([[12]]);
    expect(sfx).toHaveBeenCalledWith('hit');
    expect(sfx).toHaveBeenCalledWith('hurt');
  });

  it('announces a planted bomb and resets the beep clock', () => {
    g.nextBeepAt = 999;
    g.handleEvent({ e: 'planted', x: 10, y: 20 });
    expect(banners()[0].text).toBe('THE BOMB HAS BEEN PLANTED');
    expect(sfx).toHaveBeenCalledWith('plant', { x: 10, y: 20 }, g.listener);
    expect(g.nextBeepAt).toBe(0);
  });

  it('announces a defuse map-wide', () => {
    g.handleEvent({ e: 'defused' });
    expect(banners()[0].text).toBe('BOMB DEFUSED');
    expect(sfx).toHaveBeenCalledWith('defused');
  });

  it('shakes the screen and flashes on a C4 detonation', () => {
    textures.add('glow');
    g.handleEvent({ e: 'exploded', x: 50, y: 60 });
    expect(methodsCalled(g.cameras.main)).toContain('shake');
    expect(created.some((o) => o.factory === 'circle')).toBe(true);
    expect(created.some((o) => o.factory === 'image' && (o.args as unknown[])[2] === 'glow')).toBe(true);
    expect(banners()[0].text).toBe('THE BOMB HAS EXPLODED');
    expect(sfx).toHaveBeenCalledWith('c4_explosion');
    // the tween callbacks clean up the effect objects
    for (const [cfg] of g.tweens.add.mock.calls as [{ onComplete: () => void }][]) cfg.onComplete();
    expect(created.filter((o) => o.factory === 'circle' || o.factory === 'image').every((o) => o.destroyed)).toBe(true);
  });

  it('skips the glow when the texture is missing', () => {
    g.handleEvent({ e: 'exploded', x: 50, y: 60 });
    expect(created.some((o) => o.factory === 'image')).toBe(false);
  });

  it('numbers the round at the start', () => {
    g.handleEvent({ e: 'round_start', rn: 7 });
    expect(banners()[0]).toMatchObject({ text: 'ROUND 7', ttl: 2000 });
    expect(sfx).toHaveBeenCalledWith('round_start');
  });

  it.each([
    ['T', 'TERRORISTS WIN', 'round_win'],
    ['CT', 'COUNTER-TERRORISTS WIN', 'round_lose'],
  ] as const)('round won by %s shows "%s" and plays %s for a T player', (winner, text, cue) => {
    g.handleEvent({ e: 'round_end', winner, reason: 'elimination' });
    expect(banners()[0].text).toBe(text);
    expect(sfx).toHaveBeenCalledWith(cue);
  });

  it('announces the side swap', () => {
    g.handleEvent({ e: 'swap' });
    expect(banners()[0].text).toBe('SWITCHING SIDES');
  });

  it.each([
    ['T', 'TERRORISTS WIN THE MATCH'],
    ['CT', 'COUNTER-TERRORISTS WIN THE MATCH'],
  ] as const)('match won by %s is announced and the scoreboard gets the roster', (winner, text) => {
    g.handleEvent({ e: 'match_end', winner });
    expect(banners()[0].text).toBe(text);
    const [[payload]] = g.game.events.payloads('hud:matchend') as [{ winner: TeamId; roster: RosterEntry[] }][];
    expect(payload.winner).toBe(winner);
    expect(payload.roster).toHaveLength(3);
  });

  it('flashes at a flashbang pop and removes the flash afterwards', () => {
    g.handleEvent({ e: 'flash_pop', x: 5, y: 6 });
    const pop = created.find((o) => o.factory === 'circle')!;
    expect(sfx).toHaveBeenCalledWith('flash_pop', { x: 5, y: 6 }, g.listener);
    (g.tweens.add.mock.calls[0][0] as { onComplete: () => void }).onComplete();
    expect(pop.destroyed).toBe(true);
  });

  it('plays positional audio for smoke and molotov (the visuals come from zone snapshots)', () => {
    g.handleEvent({ e: 'smoke_pop', x: 1, y: 2 });
    g.handleEvent({ e: 'molotov_ignite', x: 3, y: 4 });
    expect(sfx).toHaveBeenCalledWith('smoke_pop', { x: 1, y: 2 }, g.listener);
    expect(sfx).toHaveBeenCalledWith('molly_ignite', { x: 3, y: 4 }, g.listener);
    expect(created).toHaveLength(0);
  });

  it('ignores events it has no presentation for', () => {
    g.handleEvent({ e: 'nade_throw', kind: 'he', x: 0, y: 0 });
    expect(created).toHaveLength(0);
    expect(sfx).not.toHaveBeenCalled();
  });

  it('adds a glow burst on a nearby HE pop when the texture exists', () => {
    textures.add('glow');
    g.handleEvent({ e: 'he_pop', x: 0, y: 0 });
    expect(created.some((o) => o.factory === 'image' && (o.args as unknown[])[2] === 'glow')).toBe(true);
  });

  it('credits the kill sound only to the killer', () => {
    g.handleEvent({ e: 'kill', k: 2, v: 3, w: 'ak47' });
    expect(sfx).not.toHaveBeenCalledWith('kill');
  });

  it('labels kills by grenade and unknown weapons', () => {
    g.handleEvent({ e: 'kill', k: 2, v: 3, w: 'he' });
    g.handleEvent({ e: 'kill', k: 2, v: 99, w: 'mystery' });
    const [first, second] = g.game.events.payloads('hud:kill').map(([k]) => k as { weapon: string; victim: string });
    expect(first.weapon).toBeTruthy();
    expect(second).toMatchObject({ weapon: 'mystery', victim: '#99' });
  });
});

describe('GameScene.handleEvent — hidden tab', () => {
  beforeEach(() => {
    vi.stubGlobal('document', { hidden: true });
    textures.add('muzzle').add('glow');
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('keeps tracers bounded and starts no tweens for 1000 shots', () => {
    for (let i = 0; i < 1000; i++) g.handleEvent({ e: 'shot', id: 2, x: 0, y: 0, tx: 100, ty: 0, w: 'ak47' });
    expect(g.tracers.length).toBeLessThanOrEqual(MAX_TRACERS);
    expect(g.tweens.add).not.toHaveBeenCalled();
    expect(created).toHaveLength(0);
  });

  it('creates no explosion or flash effects', () => {
    g.handleEvent({ e: 'exploded', x: 50, y: 60 });
    g.handleEvent({ e: 'he_pop', x: 0, y: 0 });
    g.handleEvent({ e: 'flash_pop', x: 5, y: 6 });
    expect(g.tweens.add).not.toHaveBeenCalled();
    expect(created).toHaveLength(0);
    const [[banner]] = g.game.events.payloads('hud:banner') as [{ text: string }][];
    expect(banner.text).toBe('THE BOMB HAS EXPLODED'); // game state still reaches the HUD
  });
});

describe('GameScene.handleEvent — tracer cap', () => {
  it('drops the oldest tracers past the cap even when the tab is visible', () => {
    for (let i = 0; i < MAX_TRACERS + 50; i++) g.handleEvent({ e: 'shot', id: 2, x: i, y: 0, tx: 100, ty: 0, w: 'knife' });
    expect(g.tracers).toHaveLength(MAX_TRACERS);
    expect(g.tracers.at(-1)!.x).toBe(MAX_TRACERS + 49);
  });
});
