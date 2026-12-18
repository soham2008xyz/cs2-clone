import Phaser from 'phaser';
import {
  getMap,
  listMaps,
  type CompiledMap,
  type GameEvent,
  type GroundItem,
  type MatchSnap,
  type NadeSnap,
  type RosterEntry,
  type SelfState,
  type TeamId,
  type ZoneSnap,
} from '@cs2d/shared';
import { cameraZoom } from '../render/cameraZoom.js';
import { Connection } from '../net/connection.js';
import { Predictor } from '../net/prediction.js';
import { SnapshotBuffer } from '../net/interpolation.js';
import { renderMap } from '../render/mapRender.js';
import { VisionCache } from '../render/visionCache.js';
import { session } from '../session.js';
import { endSession, openConnection, RELOAD_MESSAGE, wireConnection } from './gameScene/connection.js';
import { applyRoster, updateCamera, updateOwnEntity, updateRemoteEntities, type Entity } from './gameScene/entities.js';
import { handleEvent } from './gameScene/events.js';
import { attackHeld, pollButtons, sendInputs, setupInput } from './gameScene/input.js';
import { setupLayers, setupOverlays } from './gameScene/setup.js';
import { drawTracers, drawVision, renderBomb, renderZones, syncGroundItems, syncNades } from './gameScene/world.js';

export { MAX_TRACERS } from './gameScene/events.js';

/** How long after a buy request a money drop still counts as that purchase (plays the buy sound). */
const BUY_CONFIRM_MS = 1000;

interface Tracer {
  x: number;
  y: number;
  tx: number;
  ty: number;
  until: number;
}

type KeyName = 'W' | 'A' | 'S' | 'D' | 'SHIFT' | 'R' | 'E' | 'G' | 'ONE' | 'TWO' | 'THREE' | 'FOUR';

/**
 * The world, input and networking glue. The scene owns the state; the rules for each area
 * live in ./gameScene/ as functions that take the scene. Fields without `private` are
 * shared with those modules, not meant for other callers.
 */
export class GameScene extends Phaser.Scene {
  map!: CompiledMap;
  readonly conn = new Connection();
  predictor!: Predictor;
  readonly buffer = new SnapshotBuffer();
  myId = -1;
  myTeam: TeamId = 'T';
  myHp = 100;
  me: SelfState | null = null;
  spawned = false;
  alive = true;
  lastServerTick = 0;
  roster = new Map<number, RosterEntry>();
  entities = new Map<number, Entity>();
  enemyLayer!: Phaser.GameObjects.Container;
  friendLayer!: Phaser.GameObjects.Container;
  visionGfx!: Phaser.GameObjects.Graphics;
  readonly visionCache = new VisionCache();
  darkness!: Phaser.GameObjects.Graphics;
  tracerGfx!: Phaser.GameObjects.Graphics;
  shotFxMask!: Phaser.Display.Masks.GeometryMask;
  tracers: Tracer[] = [];
  /** Wall-clock timer, not the scene clock: it must fire in a hidden tab too. */
  sessionEndTimer: ReturnType<typeof setTimeout> | null = null;
  keys!: Record<KeyName, Phaser.Input.Keyboard.Key>;
  pendingSlot: number | undefined;
  accumulator = 0;
  statusText!: Phaser.GameObjects.Text;
  match: MatchSnap | null = null;
  bombSprite!: Phaser.GameObjects.Sprite;
  readonly itemSprites = new Map<number, Phaser.GameObjects.Sprite>();
  groundItems: GroundItem[] = [];
  readonly nadeSprites = new Map<number, Phaser.GameObjects.Arc>();
  nades: NadeSnap[] = [];
  zones: ZoneSnap[] = [];
  zoneGfx!: Phaser.GameObjects.Graphics;
  readonly smokeClouds = new Map<number, Phaser.GameObjects.Image[]>();
  readonly fireFx = new Map<number, { emitter: Phaser.GameObjects.Particles.ParticleEmitter; glow: Phaser.GameObjects.Image }>();
  spectateIndex = 0;
  spectateTarget = -1;
  chatOpen = false;
  ending = false;
  paused = false;
  /** Retries used since the last welcome; see net/reconnect.ts. */
  reconnectAttempt = 0;
  /** Wall-clock timer, like sessionEndTimer, so a hidden tab still retries. */
  reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  buyOpen = false;
  /** Set when the buy menu closes under a held click, so that click never turns into a shot. */
  attackLatched = false;
  pingTimer?: Phaser.Time.TimerEvent;
  listener = { x: 0, y: 0 }; // positional-audio ear (camera subject)
  nextBeepAt = 0;
  wasReloading = false;
  /** Until when a money drop counts as a purchase we asked for (scene time, ms). */
  buyPendingUntil = 0;

  constructor() {
    super('Game');
  }

  /** Zoom so a fixed world extent fills the canvas, whatever the window size (#144). */
  readonly fitCamera = (): void => {
    this.cameras.main.setZoom(cameraZoom(this.scale.width, this.scale.height));
  };

  create(): void {
    if (import.meta.env.DEV) (window as unknown as { __scene?: GameScene }).__scene = this; // dev-only debug handle
    this.buyOpen = false; // scene instances are reused on restart
    this.attackLatched = false;
    this.buyPendingUntil = 0;
    this.paused = false;
    this.reconnectAttempt = 0;
    if (!listMaps().includes(session.map)) {
      // a server built after this page loaded can host a map we don't ship
      this.game.events.emit('session:end', RELOAD_MESSAGE);
      return;
    }
    this.map = getMap(session.map);
    this.predictor = new Predictor(this.map);
    renderMap(this, this.map);
    setupLayers(this);
    setupInput(this);
    setupOverlays(this);
    this.scene.launch('Hud');
    wireConnection(this);
    openConnection(this, true);
  }

  update(_time: number, deltaMs: number): void {
    if (this.myId === -1 || !this.spawned) return;

    sendInputs(this, deltaMs);
    const me = updateOwnEntity(this);
    const sampled = this.buffer.sample();
    updateRemoteEntities(this, sampled);
    const visionOrigin = updateCamera(this, me, sampled);
    this.listener = { x: visionOrigin.x, y: visionOrigin.y };

    renderBomb(this);
    syncGroundItems(this);
    syncNades(this);
    const smokeOccluders = renderZones(this);
    drawVision(this, visionOrigin, smokeOccluders);
    drawTracers(this);
  }

  /** One server event; the snapshot handler calls this per event so a bad one is skipped alone. */
  handleEvent(ev: GameEvent): void {
    handleEvent(this, ev);
  }

  applyRoster(entries: RosterEntry[]): void {
    applyRoster(this, entries);
  }

  /** Buttons currently held (nothing while typing in chat, no attack while buying). */
  pollButtons(): number {
    return pollButtons(this);
  }

  /** Shows why the session ended, then hands the player back to the menu (once). */
  endSession(message: string): void {
    endSession(this, message);
  }

  nameOf(id: number): string {
    return this.roster.get(id)?.name ?? `#${id}`;
  }

  readonly onChatSend = (text: string): void => {
    this.conn.send({ t: 'chat', text });
  };

  readonly onChatToggle = (open: boolean): void => {
    this.chatOpen = open;
  };

  readonly onBuyToggle = (open: boolean): void => {
    this.buyOpen = open;
    if (!open && attackHeld(this)) this.attackLatched = true;
  };

  readonly onBuy = (item: string): void => {
    this.conn.send({ t: 'buy', item });
    // the sound waits for the server to take the money, so a refused buy stays silent
    this.buyPendingUntil = this.time.now + BUY_CONFIRM_MS;
  };
}
