import Phaser from 'phaser';
import {
  BTN,
  getMap,
  listMaps,
  GRENADES,
  loadoutFromSelf,
  PFLAG,
  PROTOCOL_VERSION,
  TICK_MS,
  TICK_RATE,
  WEAPONS,
  type GrenadeKind,
  type CompiledMap,
  type GameEvent,
  type GroundItem,
  type MatchSnap,
  type NadeSnap,
  type Occluder,
  type PlayerSnap,
  type RosterEntry,
  type SelfState,
  type SnapshotMsg,
  type TeamId,
  type Vec2,
  type WelcomeMsg,
  type ZoneSnap,
} from '@cs2d/shared';
import { playerTexture } from './BootScene.js';
import { nadeColor, teamChatColor, teamTag } from './presentation.js';
import { cameraZoom } from '../render/cameraZoom.js';
import { sfx } from '../audio/sfx.js';
import { changeVolume, toggleMute, unlockAudio } from '../audio/synth.js';
import { appendChatLine, initChat } from '../chat.js';
import { closeMessage } from '../net/closeReasons.js';
import { ConnectTimeoutError, Connection, loadResumeToken, saveResumeToken, serverUrl } from '../net/connection.js';
import { joinMessage, MAX_RECONNECT_ATTEMPTS, reconnectDelay, shouldReconnect } from '../net/reconnect.js';
import { Predictor } from '../net/prediction.js';
import { SnapshotBuffer, type RemoteState } from '../net/interpolation.js';
import { renderMap } from '../render/mapRender.js';
import { VisionCache } from '../render/visionCache.js';
import { session } from '../session.js';
import { trackMatchEnd, trackMatchLeave, trackMatchStart } from '../analytics.js';
import { initPause, teardownPause } from '../pause.js';

/** How long the disconnect message stays up before the player returns to the menu. */
const SESSION_END_DELAY_MS = 3000;
/** Shown when this page is older or newer than the server it reached. */
const RELOAD_MESSAGE = 'This room needs a newer client — reload the page';
/** How long after a buy request a money drop still counts as that purchase (plays the buy sound). */
const BUY_CONFIRM_MS = 1000;
/** Volume change per press of - or =. */
const VOLUME_STEP = 0.1;
const MATCH_END_DELAY_MS = 8000;
/** Most tracers kept at once; drawTracers prunes the rest, but only while the scene updates. */
export const MAX_TRACERS = 200;

/** A hidden tab pauses Phaser, so effects made there would only pile up until it returns. */
function tabHidden(): boolean {
  return typeof document !== 'undefined' && document.hidden;
}
/** Close code the browser reports when a socket drops without a close frame. */
const ABNORMAL_CLOSE = 1006;

/** Puts the room code back in the menu's join field so a manual rejoin is one click. */
function prefillJoinCode(code: string): void {
  const field = typeof document === 'undefined' ? null : document.getElementById('menu-join-code');
  if (field && 'value' in field) field.value = code;
}

interface Entity {
  sprite: Phaser.GameObjects.Sprite;
  label: Phaser.GameObjects.Text;
  team: TeamId;
}

type SampledStates = Map<number, RemoteState>;

interface Tracer {
  x: number;
  y: number;
  tx: number;
  ty: number;
  until: number;
}

/** Killfeed label for any kill-event weapon id: guns, grenades, or the C4. */
function weaponDisplayName(id: string): string {
  if (id === 'c4') return 'C4';
  return WEAPONS[id]?.name ?? GRENADES[id as GrenadeKind]?.name ?? id;
}

export class GameScene extends Phaser.Scene {
  map!: CompiledMap;
  private readonly conn = new Connection();
  private predictor!: Predictor;
  private readonly buffer = new SnapshotBuffer();
  myId = -1;
  myTeam: TeamId = 'T';
  private myHp = 100;
  private me: SelfState | null = null;
  private spawned = false;
  private alive = true;
  private lastServerTick = 0;
  roster = new Map<number, RosterEntry>();
  entities = new Map<number, Entity>();
  private enemyLayer!: Phaser.GameObjects.Container;
  private friendLayer!: Phaser.GameObjects.Container;
  private visionGfx!: Phaser.GameObjects.Graphics;
  private readonly visionCache = new VisionCache();
  private darkness!: Phaser.GameObjects.Graphics;
  private tracerGfx!: Phaser.GameObjects.Graphics;
  private shotFxMask!: Phaser.Display.Masks.GeometryMask;
  private tracers: Tracer[] = [];
  /** Wall-clock timer, not the scene clock: it must fire in a hidden tab too. */
  private sessionEndTimer: ReturnType<typeof setTimeout> | null = null;
  private keys!: Record<'W' | 'A' | 'S' | 'D' | 'SHIFT' | 'R' | 'E' | 'G' | 'ONE' | 'TWO' | 'THREE' | 'FOUR', Phaser.Input.Keyboard.Key>;
  private pendingSlot: number | undefined;
  private accumulator = 0;
  private statusText!: Phaser.GameObjects.Text;
  private match: MatchSnap | null = null;
  private bombSprite!: Phaser.GameObjects.Sprite;
  private readonly itemSprites = new Map<number, Phaser.GameObjects.Sprite>();
  private groundItems: GroundItem[] = [];
  private readonly nadeSprites = new Map<number, Phaser.GameObjects.Arc>();
  private nades: NadeSnap[] = [];
  private zones: ZoneSnap[] = [];
  private zoneGfx!: Phaser.GameObjects.Graphics;
  private readonly smokeClouds = new Map<number, Phaser.GameObjects.Image[]>();
  private readonly fireFx = new Map<number, { emitter: Phaser.GameObjects.Particles.ParticleEmitter; glow: Phaser.GameObjects.Image }>();
  private spectateIndex = 0;
  private spectateTarget = -1;
  private chatOpen = false;
  private ending = false;
  private paused = false;
  /** Retries used since the last welcome; see net/reconnect.ts. */
  private reconnectAttempt = 0;
  /** Wall-clock timer, like sessionEndTimer, so a hidden tab still retries. */
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private buyOpen = false;
  /** Set when the buy menu closes under a held click, so that click never turns into a shot. */
  private attackLatched = false;
  private pingTimer?: Phaser.Time.TimerEvent;
  private listener = { x: 0, y: 0 }; // positional-audio ear (camera subject)
  private nextBeepAt = 0;
  private wasReloading = false;
  /** Until when a money drop counts as a purchase we asked for (scene time, ms). */
  private buyPendingUntil = 0;

  constructor() {
    super('Game');
  }

  /** Zoom so a fixed world extent fills the canvas, whatever the window size (#144). */
  private readonly fitCamera = (): void => {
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
    this.setupLayers();
    this.setupInput();
    this.setupOverlays();
    this.scene.launch('Hud');
    this.wireConnection();
    this.openConnection(true);
  }

  /** Entity layers, the fog-of-war masks and the camera. */
  private setupLayers(): void {
    this.friendLayer = this.add.container(0, 0).setDepth(10);
    this.enemyLayer = this.add.container(0, 0).setDepth(10);
    this.tracerGfx = this.add.graphics().setDepth(15);

    // fog of war: enemies clipped to the visibility polygon; the world outside
    // it is dimmed with the inverse of the same mask
    this.visionGfx = this.make.graphics({ x: 0, y: 0 }, false);
    const mask = this.visionGfx.createGeometryMask();
    this.enemyLayer.setMask(mask);
    this.darkness = this.add.graphics().setDepth(20);
    this.darkness.fillStyle(0x000000, 0.55);
    this.darkness.fillRect(0, 0, this.map.widthPx, this.map.heightPx);
    // Phaser 4.x removed GeometryMask.setInvertAlpha — pinned to 3.90.x (package.json)
    // until this inverse mask is ported; don't bump phaser without re-checking this line.
    const darkMask = this.visionGfx.createGeometryMask();
    darkMask.setInvertAlpha(true);
    this.darkness.setMask(darkMask);
    // enemy tracers/muzzle flashes should only be visible where they cross our
    // own vision — otherwise they'd leak approximate enemy positions through fog
    this.shotFxMask = this.visionGfx.createGeometryMask();
    this.tracerGfx.setMask(this.shotFxMask);

    this.cameras.main.setBounds(0, 0, this.map.widthPx, this.map.heightPx);
    this.fitCamera();
    this.scale.on('resize', this.fitCamera);
    this.cameras.main.centerOn(this.map.widthPx / 2, this.map.heightPx / 2);
  }

  /** Movement keys, hotkeys and the game-wide events this scene listens to (dropped again on shutdown). */
  private setupInput(): void {
    const keyboard = this.input.keyboard;
    if (!keyboard) throw new Error('GameScene needs keyboard input enabled');
    // enableCapture = false: Phaser's capture calls preventDefault on these keys
    // at window level, which stops them reaching the chat input (#127). None of
    // them has a browser default the game needs to block.
    this.keys = keyboard.addKeys('W,A,S,D,SHIFT,R,E,G,ONE,TWO,THREE,FOUR', false) as GameScene['keys'];
    // discrete hotkeys must not fire while the chat input has focus
    const hotkey = (key: string, fn: () => void): void => {
      keyboard.on(`keydown-${key}`, () => {
        if (!this.chatOpen && !this.paused) fn();
      });
    };
    hotkey('ONE', () => (this.pendingSlot = 1));
    hotkey('TWO', () => (this.pendingSlot = 2));
    hotkey('THREE', () => (this.pendingSlot = 3));
    hotkey('FOUR', () => (this.pendingSlot = 4));
    hotkey('SPACE', () => this.spectateIndex++);
    hotkey('M', () => this.game.events.emit('hud:mute', toggleMute()));
    hotkey('MINUS', () => this.game.events.emit('hud:volume', changeVolume(-VOLUME_STEP)));
    hotkey('PLUS', () => this.game.events.emit('hud:volume', changeVolume(VOLUME_STEP))); // the =/+ key
    this.input.mouse?.disableContextMenu(); // right-click must not open the browser menu over the game
    this.input.once('pointerdown', unlockAudio); // browsers gate audio behind a gesture
    hotkey('OPEN_BRACKET', () => {
      this.conn.send({ t: 'team', team: 'T' });
    });
    hotkey('CLOSED_BRACKET', () => {
      this.conn.send({ t: 'team', team: 'CT' });
    });
    this.game.events.on('buy', this.onBuy);
    this.game.events.on('chat:send', this.onChatSend);
    this.game.events.on('chat:toggle', this.onChatToggle);
    this.game.events.on('buy:toggle', this.onBuyToggle);
    this.events.once('shutdown', () => {
      this.scale.off('resize', this.fitCamera);
      this.game.events.off('buy', this.onBuy);
      this.game.events.off('chat:send', this.onChatSend);
      this.game.events.off('chat:toggle', this.onChatToggle);
      this.game.events.off('buy:toggle', this.onBuyToggle);
      this.pingTimer?.destroy();
      this.clearReconnectTimer();
      this.clearSessionEndTimer();
      teardownPause();
      const w = window as unknown as { __scene?: GameScene };
      if (w.__scene === this) delete w.__scene;
    });
  }

  /** Pause panel, chat overlay, bomb sprite, zone layer and the status line. */
  private setupOverlays(): void {
    initPause({
      onLeave: () => {
        this.leaveMatch();
      },
      onOpen: () => {
        this.paused = true;
      },
      onClose: () => {
        this.onPauseClose();
      },
    });
    initChat(
      (text) => this.game.events.emit('chat:send', text),
      (open) => this.game.events.emit('chat:toggle', open),
    );

    this.bombSprite = this.add.sprite(-100, -100, 'bomb').setDepth(8).setVisible(false);
    this.zoneGfx = this.add.graphics().setDepth(6);

    this.statusText = this.add
      .text(this.map.widthPx / 2, this.map.heightPx / 2, 'connecting…', {
        fontFamily: 'monospace',
        fontSize: '20px',
        color: '#ffffff',
        backgroundColor: '#00000088',
        padding: { x: 12, y: 8 },
      })
      .setOrigin(0.5)
      .setDepth(200);
  }

  /** Points the connection's message handlers at this scene. */
  private wireConnection(): void {
    this.conn.onWelcome = (msg) => {
      this.applyWelcome(msg);
    };
    this.conn.onRoster = (msg) => {
      this.applyRoster(msg.players);
    };
    this.conn.onSnapshot = (msg) => {
      this.applySnapshot(msg);
    };
    this.conn.onClose = (code, reason) => {
      this.onConnectionLost(code, reason);
    };
    this.conn.onChat = (msg) => {
      appendChatLine(msg.from, msg.text, teamChatColor(msg.team), teamTag(msg.team));
    };
    this.conn.onPong = (msg) => {
      this.game.events.emit('hud:ping', Math.round(performance.now() - msg.t0));
    };
  }

  private applyWelcome(msg: WelcomeMsg): void {
    saveResumeToken(session.roomCode, msg.rt); // before any restart, so the rebuilt scene reclaims this slot
    if ((msg.pv ?? 1) !== PROTOCOL_VERSION) {
      // this page was built for another server: a reload fetches the matching client
      this.conn.disconnect();
      this.endSession(RELOAD_MESSAGE);
      return;
    }
    if (msg.map !== session.map) {
      // joined a room running a different map than the menu assumed:
      // fix the session and rebuild the whole game against the right map
      session.map = msg.map;
      this.conn.disconnect();
      this.game.events.emit('session:restart');
      return;
    }
    this.myId = msg.id;
    this.reconnectAttempt = 0; // admitted again: a later drop gets the full retry budget
    this.statusText.setVisible(false);
    if (session.entry) {
      // only now is the player admitted and the map authoritative; report each menu entry once
      trackMatchStart(session.entry, msg.map, session.botsRequested ? 'bots' : 'online');
      session.entry = undefined;
    }
  }

  private applySnapshot(msg: SnapshotMsg): void {
    this.buffer.push(msg);
    this.lastServerTick = msg.k;
    if (msg.me) this.applySelfState(msg.me);
    else this.wasReloading = false; // no private state: no reload in progress
    this.match = msg.m ?? null;
    this.groundItems = msg.g ?? [];
    this.nades = msg.n ?? [];
    this.zones = msg.z ?? [];
    const self = msg.p.find(([id]) => id === this.myId);
    if (self) this.applySelf(msg, self);
    this.handleEvents(msg.ev ?? []);
  }

  /** Our private state: plays the buy and reload sounds as money drops and a reload starts. */
  private applySelfState(me: SelfState): void {
    if (this.me && me.money < this.me.money && this.time.now < this.buyPendingUntil) sfx('buy');
    this.me = me;
    const reloading = me.reload > 0;
    if (reloading && !this.wasReloading) sfx('reload');
    this.wasReloading = reloading;
  }

  /** Our own entry in a snapshot: reconcile prediction and update the HUD. */
  private applySelf(msg: SnapshotMsg, self: PlayerSnap): void {
    this.myHp = self[4];
    this.alive = (self[5] & PFLAG.ALIVE) !== 0;
    const pos = { x: self[1], y: self[2] };
    const loadout = msg.me && loadoutFromSelf(msg.me);
    // first snapshot or teleport (round start respawn): snap hard
    const teleported = self[1] !== 0 && Math.hypot(pos.x - this.predictor.pos.x, pos.y - this.predictor.pos.y) > 200;
    if (!this.spawned || teleported) {
      this.predictor.pos = { ...pos };
      this.predictor.reconcile(pos, msg.a, false, loadout);
      this.spawned = true;
    } else {
      this.predictor.reconcile(pos, msg.a, this.alive && this.match?.ph !== 'freeze', loadout);
    }
    this.game.events.emit('hud:self', { hp: this.myHp, alive: this.alive, me: this.me, team: this.myTeam, match: this.match });
  }

  /** Connects to the session's room and joins; `first` is false for a retry after a drop. */
  private openConnection(first: boolean): void {
    this.conn
      .connect(serverUrl(session.roomCode))
      .then(() => {
        if (this.ending) return;
        this.conn.send(joinMessage(session, loadResumeToken(session.roomCode)));
        // the room keeps its bots across our drop; asking again would add more
        if (first && session.botsRequested) this.conn.send({ t: 'bots', ...session.botsRequested });
        this.pingTimer = this.time.addEvent({
          delay: 2000,
          loop: true,
          callback: () => {
            this.conn.send({ t: 'ping', t0: performance.now() });
          },
        });
      })
      .catch((err: unknown) => {
        if (!first) {
          this.onConnectionLost(ABNORMAL_CLOSE, '');
          return;
        }
        this.endSession(
          err instanceof ConnectTimeoutError
            ? 'server did not answer — check your connection and try again'
            : 'cannot reach server — start it with: npm run dev:server',
        );
      });
  }

  /** Socket closed (or a rejoin failed): retry the same room with backoff unless the close was final. */
  private onConnectionLost(code: number, reason: string): void {
    this.pingTimer?.destroy();
    if (this.ending) return;
    const retryable = shouldReconnect(code);
    const delay = retryable ? reconnectDelay(this.reconnectAttempt) : null;
    if (delay === null) {
      if (retryable) prefillJoinCode(session.roomCode); // out of retries: make a manual rejoin one click
      this.endSession(closeMessage(code, reason));
      return;
    }
    this.clearReconnectTimer(); // never two retries in flight
    this.reconnectAttempt++;
    // the server hands out a fresh player on rejoin: start prediction over
    this.predictor = new Predictor(this.map);
    this.spawned = false;
    this.statusText.setText(`Reconnecting… (${this.reconnectAttempt}/${MAX_RECONNECT_ATTEMPTS})`).setVisible(true);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.openConnection(false);
    }, delay);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
  }

  /** Esc → Leave match: close the socket on purpose and go straight back to the menu. */
  private leaveMatch(): void {
    if (this.ending) return;
    this.ending = true;
    this.clearReconnectTimer();
    this.clearSessionEndTimer();
    this.pingTimer?.destroy();
    teardownPause();
    this.conn.disconnect();
    trackMatchLeave('quit');
    this.game.events.emit('session:end');
  }

  private onPauseClose(): void {
    this.paused = false;
    // a click held while closing the panel must not turn into a shot
    if (this.attackHeld()) this.attackLatched = true;
  }

  /** Shows why the session ended, then hands the player back to the menu (once). */
  private endSession(message: string): void {
    if (this.ending) return;
    this.ending = true;
    teardownPause();
    this.statusText.setText(message).setVisible(true);
    this.pingTimer?.destroy();
    this.scheduleSessionEnd(SESSION_END_DELAY_MS, () => this.game.events.emit('session:end', message));
  }

  private scheduleSessionEnd(delay: number, done: () => void): void {
    this.clearSessionEndTimer();
    this.sessionEndTimer = setTimeout(() => {
      this.sessionEndTimer = null;
      done();
    }, delay);
  }

  private clearSessionEndTimer(): void {
    if (this.sessionEndTimer !== null) clearTimeout(this.sessionEndTimer);
    this.sessionEndTimer = null;
  }

  /** Only the left button fires: right and middle clicks do nothing. */
  private attackHeld(): boolean {
    const p = this.input.activePointer;
    return p.isDown && p.leftButtonDown();
  }

  private readonly onChatSend = (text: string): void => {
    this.conn.send({ t: 'chat', text });
  };

  private readonly onChatToggle = (open: boolean): void => {
    this.chatOpen = open;
  };

  private readonly onBuyToggle = (open: boolean): void => {
    this.buyOpen = open;
    if (!open && this.attackHeld()) this.attackLatched = true;
  };

  private nameOf(id: number): string {
    return this.roster.get(id)?.name ?? `#${id}`;
  }

  /** Runs each event on its own, so one this build can't handle doesn't drop the rest of the batch. */
  private handleEvents(events: GameEvent[]): void {
    for (const ev of events) {
      try {
        this.handleEvent(ev);
      } catch (err) {
        // the event may be malformed (even null): the log line must not throw too
        const label = typeof ev === 'object' && ev !== null ? String(ev.e) : String(ev);
        console.warn('[net] skipped event %s:', label, err);
      }
    }
  }

  private handleEvent(ev: GameEvent): void {
    if (!this.handleCombatEvent(ev) && !this.handleRoundEvent(ev)) this.handleNadeEvent(ev);
  }

  private banner(text: string, color: string, ttl: number): void {
    this.game.events.emit('hud:banner', { text, color, ttl });
  }

  /** Shots, kills and damage. Returns false for any other event. */
  private handleCombatEvent(ev: GameEvent): boolean {
    switch (ev.e) {
      case 'shot':
        this.onShot(ev);
        return true;
      case 'kill':
        this.onKillEvent(ev);
        return true;
      case 'hit':
        this.game.events.emit('hud:hitmarker');
        sfx('hit');
        return true;
      case 'hurt':
        this.game.events.emit('hud:hurt', ev.d);
        sfx('hurt');
        return true;
      default:
        return false;
    }
  }

  /** The bomb, rounds and the match. Returns false for any other event. */
  private handleRoundEvent(ev: GameEvent): boolean {
    switch (ev.e) {
      case 'exploded':
        this.onExploded(ev.x, ev.y);
        return true;
      case 'planted':
        this.onPlanted(ev);
        return true;
      case 'defused':
        this.banner('BOMB DEFUSED', '#7db8ff', 3500);
        sfx('defused');
        return true;
      case 'round_start':
        this.banner(`ROUND ${ev.rn}`, '#ffffff', 2000);
        sfx('round_start');
        return true;
      case 'round_end':
        this.onRoundEnd(ev.winner);
        return true;
      case 'swap':
        this.banner('SWITCHING SIDES', '#ffffff', 4000);
        return true;
      case 'match_end':
        this.onMatchEnd(ev.winner);
        return true;
      default:
        return false;
    }
  }

  /** Grenades going off. Smoke and fire render from the zone snapshot, so they only make a sound here. */
  private handleNadeEvent(ev: GameEvent): void {
    switch (ev.e) {
      case 'he_pop':
        if (ev.h) sfx('he_boom', { x: ev.x, y: ev.y }, this.listener); // heard only: coarse spot, draw nothing
        else this.onHePop(ev.x, ev.y);
        break;
      case 'flash_pop':
        this.onFlashPop(ev);
        break;
      case 'smoke_pop':
        sfx('smoke_pop', { x: ev.x, y: ev.y }, this.listener);
        break;
      case 'molotov_ignite':
        sfx('molly_ignite', { x: ev.x, y: ev.y }, this.listener);
        break;
    }
  }

  private onExploded(x: number, y: number): void {
    if (!tabHidden()) this.onBombFx(x, y);
    this.banner('THE BOMB HAS EXPLODED', '#ffb066', 3500);
    sfx('c4_explosion'); // heard map-wide
  }

  private onRoundEnd(winner: TeamId): void {
    const tWin = winner === 'T';
    this.banner(tWin ? 'TERRORISTS WIN' : 'COUNTER-TERRORISTS WIN', tWin ? '#ffd280' : '#9cc4ff', 5000);
    sfx(winner === this.myTeam ? 'round_win' : 'round_lose');
  }

  private onPlanted(ev: Extract<GameEvent, { e: 'planted' }>): void {
    this.game.events.emit('hud:banner', { text: ev.s ? `BOMB PLANTED AT SITE ${ev.s}` : 'THE BOMB HAS BEEN PLANTED', color: '#ff8866', ttl: 3500 });
    // CTs who cannot see the bomb get only the site, so the plant sound has no position to come from
    if (ev.x !== undefined && ev.y !== undefined) sfx('plant', { x: ev.x, y: ev.y }, this.listener);
    this.nextBeepAt = 0;
  }

  private onMatchEnd(winner: TeamId): void {
    const label = winner === 'T' ? 'TERRORISTS WIN THE MATCH' : 'COUNTER-TERRORISTS WIN THE MATCH';
    this.game.events.emit('hud:banner', { text: label, color: '#ffe680', ttl: 8000 });
    this.game.events.emit('hud:matchend', { winner, roster: [...this.roster.values()] });
    trackMatchEnd(winner === this.myTeam ? 'win' : 'loss', session.map);
    this.scheduleSessionEnd(MATCH_END_DELAY_MS, () => {
      this.conn.disconnect();
      this.game.events.emit('session:end');
    });
  }

  private onFlashPop(ev: Extract<GameEvent, { e: 'flash_pop' }>): void {
    if (!ev.h && !tabHidden()) {
      // heard only (h): the spot is coarse, so draw nothing
      const pop = this.add.circle(ev.x, ev.y, 10, 0xffffff, 0.95).setDepth(30);
      this.tweens.add({ targets: pop, radius: 40, alpha: 0, duration: 250, onComplete: () => pop.destroy() });
    }
    sfx('flash_pop', { x: ev.x, y: ev.y }, this.listener);
  }

  private onShot(ev: Extract<GameEvent, { e: 'shot' }>): void {
    // a newer server can send a weapon this build doesn't know: sound it as a rifle
    const cls = WEAPONS[ev.w]?.cls ?? 'rifle';
    sfx(`shot_${cls}`, { x: ev.x, y: ev.y }, this.listener);
    if (tabHidden()) return;
    this.tracers.push({ x: ev.x, y: ev.y, tx: ev.tx, ty: ev.ty, until: this.time.now + 70 });
    if (this.tracers.length > MAX_TRACERS) this.tracers.splice(0, this.tracers.length - MAX_TRACERS);
    if (cls === 'knife' || !this.textures.exists('muzzle')) return;
    const ang = Math.atan2(ev.ty - ev.y, ev.tx - ev.x);
    const m = this.add
      .image(ev.x + Math.cos(ang) * 20, ev.y + Math.sin(ang) * 20, 'muzzle')
      .setDepth(16)
      .setRotation(ang)
      .setDisplaySize(30, 30)
      .setBlendMode(Phaser.BlendModes.ADD)
      .setAlpha(0.9)
      .setMask(this.shotFxMask);
    this.tweens.add({ targets: m, alpha: 0, duration: 60, onComplete: () => m.destroy() });
  }

  private onKillEvent(ev: Extract<GameEvent, { e: 'kill' }>): void {
    if (ev.k === this.myId) sfx('kill');
    this.game.events.emit('hud:kill', {
      killer: ev.k === 0 ? '' : this.nameOf(ev.k), // 0 = world (C4, unowned fire)
      victim: this.nameOf(ev.v),
      weapon: weaponDisplayName(ev.w),
      meKiller: ev.k !== 0 && ev.k === this.myId,
      meVictim: ev.v === this.myId,
    });
  }

  /** Screen shake + flash at the bomb site. */
  private onBombFx(x: number, y: number): void {
    this.cameras.main.shake(400, 0.01);
    const boom = this.add.circle(x, y, 40, 0xffcc66, 0.9).setDepth(30);
    this.tweens.add({ targets: boom, radius: 320, alpha: 0, duration: 550, onComplete: () => boom.destroy() });
    this.explosionGlow(x, y, 680);
  }

  private onHePop(x: number, y: number): void {
    sfx('he_boom', { x, y }, this.listener);
    if (tabHidden()) return;
    const boom = this.add.circle(x, y, 20, 0xffcc66, 0.85).setDepth(30);
    this.tweens.add({ targets: boom, radius: 130, alpha: 0, duration: 350, onComplete: () => boom.destroy() });
    if (Math.hypot(x - this.predictor.pos.x, y - this.predictor.pos.y) < 250) this.cameras.main.shake(180, 0.006);
    this.explosionGlow(x, y, 260);
  }

  private readonly onBuy = (item: string): void => {
    this.conn.send({ t: 'buy', item });
    // the sound waits for the server to take the money, so a refused buy stays silent
    this.buyPendingUntil = this.time.now + BUY_CONFIRM_MS;
  };

  /** Additive glow burst for HE / C4 detonations. */
  private explosionGlow(x: number, y: number, size: number): void {
    if (!this.textures.exists('glow')) return;
    const g = this.add
      .image(x, y, 'glow')
      .setDepth(29)
      .setBlendMode(Phaser.BlendModes.ADD)
      .setDisplaySize(size * 0.4, size * 0.4)
      .setAlpha(0.95);
    this.tweens.add({
      targets: g,
      displayWidth: size,
      displayHeight: size,
      alpha: 0,
      duration: 420,
      onComplete: () => g.destroy(),
    });
  }

  /** Cluster of drifting textured puffs; sized by the (blooming) radius, fading near expiry. */
  private updateSmokeCloud(zid: number, x: number, y: number, radius: number, ticksLeft: number): void {
    const PUFFS = 7;
    let puffs = this.smokeClouds.get(zid);
    if (!puffs) {
      puffs = Array.from({ length: PUFFS }, () => this.add.image(x, y, 'smokepuff').setDepth(6).setAlpha(0).setTint(0xd8d8d8));
      this.smokeClouds.set(zid, puffs);
    }
    const fade = Math.min(1, ticksLeft / 90); // dissipate over the last 1.5s
    puffs.forEach((img, i) => {
      const ang = (i / PUFFS) * Math.PI * 2 + zid * 1.7;
      const rr = i === 0 ? 0 : radius * 0.45;
      img.setPosition(x + Math.cos(ang) * rr, y + Math.sin(ang) * rr);
      img.setDisplaySize(radius * 1.5, radius * 1.5);
      img.setRotation(ang + this.time.now / 4000);
      img.setAlpha(0.75 * fade);
    });
  }

  /** Flame particle emitter over an additive ground glow. */
  private updateFireFx(zid: number, x: number, y: number, radius: number): void {
    let fx = this.fireFx.get(zid);
    if (!fx) {
      const glow = this.add.image(x, y, 'glow').setDepth(6).setBlendMode(Phaser.BlendModes.ADD).setTint(0xff7722);
      const emitter = this.add
        .particles(x, y, 'flame', {
          speed: { min: 5, max: 25 },
          lifespan: { min: 300, max: 600 },
          alpha: { start: 0.75, end: 0 },
          scale: { start: 0.05, end: 0.11 },
          blendMode: 'ADD',
          frequency: 30,
          emitZone: { type: 'random', source: new Phaser.Geom.Circle(0, 0, radius * 0.85), quantity: 1 },
        })
        .setDepth(7);
      fx = { emitter, glow };
      this.fireFx.set(zid, fx);
    }
    const flicker = 0.75 + 0.15 * Math.sin(this.time.now / 90 + x);
    fx.glow.setDisplaySize(radius * 2.6, radius * 2.6).setAlpha(0.5 * flicker);
  }

  private applyRoster(entries: RosterEntry[]): void {
    this.roster = new Map(entries.map((e) => [e.id, e]));
    const prevTeam = this.myTeam;
    const mine = this.roster.get(this.myId);
    if (mine) this.myTeam = mine.team;
    // our side decides every entity's layer (friend vs fog-masked enemy), so a change rebuilds them all
    const rebuildAll = this.myTeam !== prevTeam;
    for (const [id, e] of this.entities) {
      const entry = this.roster.get(id);
      // gone, or side-swapped: rebuild the entity with the right texture/layer
      if (rebuildAll || entry?.team !== e.team) {
        e.sprite.destroy();
        e.label.destroy();
        this.entities.delete(id);
        // the camera follows this sprite: let updateCamera re-follow the rebuilt one
        if (id === this.spectateTarget) this.spectateTarget = -1;
      }
    }
    this.game.events.emit('hud:roster', entries);
  }

  private ensureEntity(id: number): Entity | null {
    let e = this.entities.get(id);
    if (e) return e;
    const info = this.roster.get(id);
    if (!info) return null;
    const sprite = this.add.sprite(-100, -100, playerTexture(this, info.team));
    const label = this.add
      .text(-100, -100, teamTag(info.team) + info.name, { fontFamily: 'monospace', fontSize: '11px', color: '#ffffffcc' })
      .setOrigin(0.5, 1.6)
      .setShadow(1, 1, '#000', 2);
    const friendly = id === this.myId || info.team === this.myTeam;
    const layer = friendly ? this.friendLayer : this.enemyLayer;
    layer.add(sprite);
    layer.add(label);
    e = { sprite, label, team: info.team };
    this.entities.set(id, e);
    return e;
  }

  update(_time: number, deltaMs: number): void {
    if (this.myId === -1 || !this.spawned) return;

    this.sendInputs(deltaMs);
    const me = this.updateOwnEntity();
    const sampled = this.buffer.sample();
    this.updateRemoteEntities(sampled);
    const visionOrigin = this.updateCamera(me, sampled);
    this.listener = { x: visionOrigin.x, y: visionOrigin.y };

    this.renderBomb();
    this.syncGroundItems();
    this.syncNades();
    const smokeOccluders = this.renderZones();
    this.drawVision(visionOrigin, smokeOccluders);
    this.drawTracers();
  }

  /** Buttons currently held (nothing while typing in chat, no attack while buying). */
  private pollButtons(): number {
    if (this.chatOpen || this.paused) return 0;
    // clicks belong to the buy menu while it is open; a click held across its close stays muted
    const firing = this.attackHeld();
    if (!firing) this.attackLatched = false;
    const attack = firing && !this.buyOpen && !this.attackLatched;
    const held: [boolean, number][] = [
      [this.keys.W.isDown, BTN.UP],
      [this.keys.S.isDown, BTN.DOWN],
      [this.keys.A.isDown, BTN.LEFT],
      [this.keys.D.isDown, BTN.RIGHT],
      [this.keys.SHIFT.isDown, BTN.WALK],
      [this.keys.R.isDown, BTN.RELOAD],
      [this.keys.E.isDown, BTN.USE],
      [this.keys.G.isDown, BTN.DROP],
      [attack, BTN.ATTACK],
    ];
    let buttons = 0;
    for (const [down, bit] of held) if (down) buttons |= bit;
    return buttons;
  }

  /** Angle from our predicted position to the mouse cursor in world space. */
  private pointerAim(): number {
    const pointer = this.input.activePointer;
    const world = this.cameras.main.getWorldPoint(pointer.x, pointer.y);
    return Math.atan2(world.y - this.predictor.pos.y, world.x - this.predictor.pos.x);
  }

  /** Fixed-timestep input loop: predict locally and send one input per tick. */
  private sendInputs(deltaMs: number): void {
    this.accumulator += Math.min(deltaMs, 250);
    while (this.accumulator >= TICK_MS) {
      this.accumulator -= TICK_MS;
      const aim = this.pointerAim();
      const buttons = this.pollButtons();
      const canMove = this.alive && this.match?.ph !== 'freeze';
      const input = this.predictor.buildInput(buttons, aim, this.lastServerTick, this.pendingSlot, this.alive || this.spectateTarget < 0 || this.spectateTarget === this.myId ? undefined : this.spectateTarget);
      this.pendingSlot = undefined;
      this.predictor.applyLocal(input, canMove);
      this.conn.send(input);
    }
  }

  private updateOwnEntity(): Entity | null {
    const me = this.ensureEntity(this.myId);
    if (me) {
      me.sprite.setVisible(this.alive);
      me.label.setVisible(this.alive);
      me.sprite.setPosition(this.predictor.pos.x, this.predictor.pos.y);
      me.sprite.setRotation(this.pointerAim());
      me.label.setPosition(this.predictor.pos.x, this.predictor.pos.y);
    }
    return me;
  }

  private updateRemoteEntities(sampled: SampledStates): void {
    // the server omits what we can't see: hide those entities instead of freezing them
    for (const [id, e] of this.entities) {
      if (id === this.myId || sampled.has(id)) continue;
      e.sprite.setVisible(false);
      e.label.setVisible(false);
    }
    for (const [id, state] of sampled) {
      if (id === this.myId) continue;
      const e = this.ensureEntity(id);
      if (!e) continue;
      const alive = (state.flags & PFLAG.ALIVE) !== 0;
      e.sprite.setVisible(alive);
      e.label.setVisible(alive);
      e.sprite.setPosition(state.x, state.y);
      e.sprite.setRotation(state.aim);
      e.label.setPosition(state.x, state.y);
    }
  }

  /**
   * Camera: follow self while alive, otherwise spectate a living teammate. With no teammate
   * left it falls back to the own entity, so camera, fog and HUD all agree. Returns the vision origin.
   */
  private updateCamera(me: Entity | null, sampled: SampledStates): Vec2 {
    const spectating = this.alive || this.match?.ph === 'waiting' ? null : this.spectateTeammate(sampled);
    if (spectating) return spectating;
    if (me && this.spectateTarget !== this.myId) {
      this.cameras.main.startFollow(me.sprite, true, 0.15, 0.15);
      this.spectateTarget = this.myId;
      this.game.events.emit('hud:spectate', null);
    }
    return this.predictor.pos;
  }

  private spectateTeammate(sampled: SampledStates): Vec2 | null {
    const mates = [...sampled.entries()].filter(
      ([id, s]) => id !== this.myId && this.roster.get(id)?.team === this.myTeam && (s.flags & PFLAG.ALIVE) !== 0,
    );
    if (mates.length === 0) return null;
    const [targetId] = mates[this.spectateIndex % mates.length];
    const target = this.entities.get(targetId);
    if (target && this.spectateTarget !== targetId) {
      this.cameras.main.startFollow(target.sprite, true, 0.12, 0.12);
      this.spectateTarget = targetId;
      this.game.events.emit('hud:spectate', this.nameOf(targetId));
    }
    const st = sampled.get(targetId);
    return st ? { x: st.x, y: st.y } : null;
  }

  /** Bomb rendering (dropped or planted, with an accelerating beep once planted). */
  private renderBomb(): void {
    if (!this.match?.bomb) {
      this.bombSprite.setVisible(false);
      // a planted bomb not yet seen: no sprite, but its beep still comes from a rough spot
      if (this.match?.bc && this.match.ph === 'planted') this.beepBomb(this.match.bc[0], this.match.bc[1]);
      return;
    }
    const [bx, by, planted] = this.match.bomb;
    this.bombSprite.setVisible(true).setPosition(bx, by);
    // only a ticking bomb blinks and beeps: after a T elimination win the bomb stays planted
    // through round_end, and `end` is then the round-end countdown, not the fuse
    if (planted !== 1 || this.match.ph !== 'planted') {
      this.bombSprite.clearTint();
      return;
    }
    const blink = Math.floor(this.time.now / 350) % 2 === 0;
    this.bombSprite.setTint(blink ? 0xff4444 : 0xffffff);
    this.beepBomb(bx, by);
  }

  /** The planted bomb's beep, accelerating as the timer runs down: ~1s apart -> ~0.15s. */
  private beepBomb(x: number, y: number): void {
    if (this.time.now < this.nextBeepAt) return;
    const secsLeft = (this.match?.end ?? 0) / TICK_RATE;
    sfx('bomb_beep', { x, y }, this.listener);
    this.nextBeepAt = this.time.now + 150 + 850 * Math.min(1, Math.max(0, secsLeft / 40));
  }

  private syncGroundItems(): void {
    const seen = new Set<number>();
    for (const [itemId, , x, y] of this.groundItems) {
      seen.add(itemId);
      let s = this.itemSprites.get(itemId);
      if (!s) {
        s = this.add.sprite(x, y, 'grounditem').setDepth(7);
        this.itemSprites.set(itemId, s);
      }
      s.setPosition(x, y);
    }
    for (const [itemId, s] of this.itemSprites) {
      if (!seen.has(itemId)) {
        s.destroy();
        this.itemSprites.delete(itemId);
      }
    }
  }

  private syncNades(): void {
    const seenNades = new Set<number>();
    for (const [nadeId, kind, x, y] of this.nades) {
      seenNades.add(nadeId);
      let s = this.nadeSprites.get(nadeId);
      if (!s) {
        s = this.add.circle(x, y, 5, nadeColor(kind)).setDepth(9).setStrokeStyle(1, 0x000000, 0.6);
        this.nadeSprites.set(nadeId, s);
      }
      s.setPosition(x, y);
    }
    for (const [nadeId, s] of this.nadeSprites) {
      if (!seenNades.has(nadeId)) {
        s.destroy();
        this.nadeSprites.delete(nadeId);
      }
    }
  }

  /** Smoke / fire zones (Kenney particle textures; vector fallback when missing). Returns smoke occluders for vision. */
  private renderZones(): Occluder[] {
    const smokeOccluders = this.zones.filter((z) => z[1] === 'smoke').map((z) => ({ pos: { x: z[2], y: z[3] }, radius: z[4] }));
    const smokeTex = this.textures.exists('smokepuff');
    const flameTex = this.textures.exists('flame') && this.textures.exists('glow');
    const seenZones = new Set<number>();
    this.zoneGfx.clear();
    for (const [zid, kind, x, y, radius, ticksLeft] of this.zones) {
      seenZones.add(zid);
      if (kind === 'smoke') this.renderSmokeZone(smokeTex, zid, x, y, radius, ticksLeft);
      else this.renderFireZone(flameTex, zid, x, y, radius);
    }
    this.pruneZoneFx(seenZones);
    return smokeOccluders;
  }

  private renderSmokeZone(textured: boolean, zid: number, x: number, y: number, radius: number, ticksLeft: number): void {
    if (textured) {
      this.updateSmokeCloud(zid, x, y, radius, ticksLeft);
      return;
    }
    this.zoneGfx.fillStyle(0xcfcfcf, 0.92);
    this.zoneGfx.fillCircle(x, y, radius);
    this.zoneGfx.lineStyle(2, 0xb0b0b0, 0.5);
    this.zoneGfx.strokeCircle(x, y, radius);
  }

  private renderFireZone(textured: boolean, zid: number, x: number, y: number, radius: number): void {
    if (textured) {
      this.updateFireFx(zid, x, y, radius);
      return;
    }
    const flicker = 0.75 + 0.15 * Math.sin(this.time.now / 90 + x);
    this.zoneGfx.fillStyle(0xff6a1a, 0.55 * flicker);
    this.zoneGfx.fillCircle(x, y, radius);
    this.zoneGfx.fillStyle(0xffcc55, 0.45 * flicker);
    this.zoneGfx.fillCircle(x, y, radius * 0.55);
  }

  /** Destroy smoke / fire visuals whose zone is gone from the snapshot. */
  private pruneZoneFx(seenZones: Set<number>): void {
    for (const [zid, puffs] of this.smokeClouds) {
      if (!seenZones.has(zid)) {
        puffs.forEach((img) => img.destroy());
        this.smokeClouds.delete(zid);
      }
    }
    for (const [zid, fx] of this.fireFx) {
      if (!seenZones.has(zid)) {
        fx.emitter.destroy();
        fx.glow.destroy();
        this.fireFx.delete(zid);
      }
    }
  }

  /** Vision polygon from the camera's subject (smoke blocks LOS same as walls). */
  private drawVision(origin: Vec2, smokeOccluders: Occluder[]): void {
    const { poly, changed } = this.visionCache.update(origin, this.map, smokeOccluders);
    if (!changed) return;
    this.visionGfx.clear();
    this.visionGfx.fillStyle(0xffffff, 1);
    this.visionGfx.beginPath();
    this.visionGfx.moveTo(poly[0].x, poly[0].y);
    for (let i = 1; i < poly.length; i++) this.visionGfx.lineTo(poly[i].x, poly[i].y);
    this.visionGfx.closePath();
    this.visionGfx.fillPath();
  }

  private drawTracers(): void {
    const now = this.time.now;
    this.tracers = this.tracers.filter((t) => t.until > now);
    this.tracerGfx.clear();
    this.tracerGfx.lineStyle(1.5, 0xfff2ba, 0.9);
    for (const t of this.tracers) {
      this.tracerGfx.lineBetween(t.x, t.y, t.tx, t.ty);
    }
  }
}
