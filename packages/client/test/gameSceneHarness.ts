// Shared setup for the gameScene*.test.ts files that drive GameScene.update() and handleEvent().
// Each test file keeps its own vi.mock calls (they hoist per file) and passes in the mocked module exports.
import { beforeEach, vi, type Mock } from 'vitest';
import {
  getMap,
  PFLAG,
  type CompiledMap,
  type GameEvent,
  type GroundItem,
  type MatchSnap,
  type NadeSnap,
  type RosterEntry,
  type SelfState,
  type TeamId,
  type Vec2,
  type ZoneSnap,
} from '@cs2d/shared';
import { Predictor } from '../src/net/prediction.js';
import type { RemoteState } from '../src/net/interpolation.js';
import { fakeFactory, fakeObject, FakeEmitter, liveRef, type FakeObject } from './phaserFakes.js';

export interface EntityFake {
  sprite: FakeObject;
  label: FakeObject;
  team: TeamId;
}

/** The private surface these tests drive, with Phaser collaborators swapped for fakes. */
export interface GameInternals {
  add: FakeObject;
  textures: { exists: (key: string) => boolean };
  time: { now: number; delayedCall: Mock };
  tweens: { add: Mock };
  cameras: { main: FakeObject };
  game: { events: FakeEmitter };
  input: { activePointer: { x: number; y: number; isDown: boolean; buttons: number; leftButtonDown: () => boolean } };
  keys: Record<string, { isDown: boolean }>;
  conn: { send: Mock; disconnect: Mock };
  buffer: { sample: () => Map<number, RemoteState> };
  map: CompiledMap;
  predictor: Predictor;
  bombSprite: FakeObject;
  zoneGfx: FakeObject;
  visionGfx: FakeObject;
  tracerGfx: FakeObject;
  friendLayer: FakeObject;
  enemyLayer: FakeObject;
  shotFxMask: unknown;
  myId: number;
  myTeam: TeamId;
  spawned: boolean;
  alive: boolean;
  chatOpen: boolean;
  buyOpen: boolean;
  match: MatchSnap | null;
  me: SelfState | null;
  roster: Map<number, RosterEntry>;
  entities: Map<number, EntityFake>;
  groundItems: GroundItem[];
  nades: NadeSnap[];
  zones: ZoneSnap[];
  tracers: { x: number; y: number; tx: number; ty: number; until: number }[];
  itemSprites: Map<number, FakeObject>;
  nadeSprites: Map<number, FakeObject>;
  smokeClouds: Map<number, FakeObject[]>;
  fireFx: Map<number, { emitter: FakeObject; glow: FakeObject }>;
  spectateTarget: number;
  spectateIndex: number;
  listener: Vec2;
  nextBeepAt: number;
  update(time: number, deltaMs: number): void;
  handleEvent(ev: GameEvent): void;
  applyRoster(entries: RosterEntry[]): void;
}

export const KEY_NAMES = ['W', 'A', 'S', 'D', 'SHIFT', 'R', 'E', 'G', 'ONE', 'TWO', 'THREE', 'FOUR'];
export const ALIVE = PFLAG.ALIVE;

// Stable per-file objects; the hook below resets them before each test.
const scene = liveRef<GameInternals>();
/** The GameScene under test, a fresh instance per test. */
export const g = scene.ref;
export const created: FakeObject[] = [];
export const sampled = new Map<number, RemoteState>();
export const textures = new Set<string>();

export function roster(...entries: [number, string, TeamId][]): RosterEntry[] {
  return entries.map(([id, name, team]) => ({ id, name, team, k: 0, d: 0 }));
}

export function remote(x: number, y: number, flags: number = ALIVE): RemoteState {
  return { x, y, aim: 0, hp: 100, flags };
}

/** Builds a fresh GameScene with faked Phaser collaborators before each test. */
export function useUpdateScene(Ctor: new () => unknown, sfx: Pick<Mock, 'mockClear'>): void {
  beforeEach(() => {
    sfx.mockClear();
    scene.set(new Ctor() as unknown as GameInternals);
    created.length = 0;
    const factory = fakeFactory(created);
    textures.clear(); // NOSONAR S4158: test files fill this exported set
    sampled.clear();
    g.add = factory.add;
    g.textures = { exists: (key) => textures.has(key) }; // NOSONAR S4158: test files fill this exported set
    g.time = { now: 1000, delayedCall: vi.fn() };
    g.tweens = { add: vi.fn() };
    g.cameras = { main: fakeObject({ getWorldPoint: (x: number, y: number) => ({ x, y }) }) };
    g.game = { events: new FakeEmitter() };
    g.input = {
      activePointer: {
        x: 0,
        y: 0,
        isDown: false,
        buttons: 1, // which buttons are held while isDown; 1 = left, 2 = right
        leftButtonDown() {
          return this.isDown && (this.buttons & 1) !== 0;
        },
      },
    };
    g.keys = Object.fromEntries(KEY_NAMES.map((k) => [k, { isDown: false }]));
    g.conn = { send: vi.fn(), disconnect: vi.fn() };
    g.buffer = { sample: () => sampled };
    g.map = getMap('dust2');
    g.predictor = new Predictor(g.map);
    g.predictor.pos = { ...g.map.spawns.T[0] };
    for (const name of ['bombSprite', 'zoneGfx', 'visionGfx', 'tracerGfx', 'friendLayer', 'enemyLayer'] as const) {
      g[name] = fakeObject();
    }
    g.shotFxMask = {};
    g.myId = 1;
    g.myTeam = 'T';
    g.spawned = true;
    g.alive = true;
    g.match = { ph: 'live', end: 6000, rn: 1, st: 0, sct: 0 };
    g.roster = new Map(roster([1, 'Me', 'T'], [2, 'Mate', 'T'], [3, 'Enemy', 'CT']).map((e) => [e.id, e]));
  });

}
