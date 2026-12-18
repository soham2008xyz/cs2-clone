import { loadoutFromSelf, PFLAG, PROTOCOL_VERSION, type PlayerSnap, type SelfState, type SnapshotMsg, type WelcomeMsg } from '@cs2d/shared';
import type { GameScene } from '../GameScene.js';
import { teamChatColor, teamTag } from '../presentation.js';
import { sfx } from '../../audio/sfx.js';
import { appendChatLine } from '../../chat.js';
import { closeMessage } from '../../net/closeReasons.js';
import { ConnectTimeoutError, loadResumeToken, saveResumeToken, serverUrl } from '../../net/connection.js';
import { joinMessage, MAX_RECONNECT_ATTEMPTS, reconnectDelay, shouldReconnect } from '../../net/reconnect.js';
import { Predictor } from '../../net/prediction.js';
import { session } from '../../session.js';
import { trackMatchLeave, trackMatchStart } from '../../analytics.js';
import { teardownPause } from '../../pause.js';
import { handleEvents } from './events.js';

/** How long the disconnect message stays up before the player returns to the menu. */
const SESSION_END_DELAY_MS = 3000;
/** Shown when this page is older or newer than the server it reached. */
export const RELOAD_MESSAGE = 'This room needs a newer client — reload the page';
/** Close code the browser reports when a socket drops without a close frame. */
const ABNORMAL_CLOSE = 1006;

/** Puts the room code back in the menu's join field so a manual rejoin is one click. */
function prefillJoinCode(code: string): void {
  const field = typeof document === 'undefined' ? null : document.getElementById('menu-join-code');
  if (field && 'value' in field) field.value = code;
}

/** Points the connection's message handlers at the scene. */
export function wireConnection(scene: GameScene): void {
  scene.conn.onWelcome = (msg) => {
    applyWelcome(scene, msg);
  };
  scene.conn.onRoster = (msg) => {
    scene.applyRoster(msg.players);
  };
  scene.conn.onSnapshot = (msg) => {
    applySnapshot(scene, msg);
  };
  scene.conn.onClose = (code, reason) => {
    onConnectionLost(scene, code, reason);
  };
  scene.conn.onChat = (msg) => {
    appendChatLine(msg.from, msg.text, teamChatColor(msg.team), teamTag(msg.team));
  };
  scene.conn.onPong = (msg) => {
    scene.game.events.emit('hud:ping', Math.round(performance.now() - msg.t0));
  };
}

function applyWelcome(scene: GameScene, msg: WelcomeMsg): void {
  saveResumeToken(session.roomCode, msg.rt); // before any restart, so the rebuilt scene reclaims this slot
  if ((msg.pv ?? 1) !== PROTOCOL_VERSION) {
    // this page was built for another server: a reload fetches the matching client
    scene.conn.disconnect();
    endSession(scene, RELOAD_MESSAGE);
    return;
  }
  if (msg.map !== session.map) {
    // joined a room running a different map than the menu assumed:
    // fix the session and rebuild the whole game against the right map
    session.map = msg.map;
    scene.conn.disconnect();
    scene.game.events.emit('session:restart');
    return;
  }
  scene.myId = msg.id;
  scene.reconnectAttempt = 0; // admitted again: a later drop gets the full retry budget
  scene.statusText.setVisible(false);
  if (session.entry) {
    // only now is the player admitted and the map authoritative; report each menu entry once
    trackMatchStart(session.entry, msg.map, session.botsRequested ? 'bots' : 'online');
    session.entry = undefined;
  }
}

function applySnapshot(scene: GameScene, msg: SnapshotMsg): void {
  scene.buffer.push(msg);
  scene.lastServerTick = msg.k;
  if (msg.me) applySelfState(scene, msg.me);
  else scene.wasReloading = false; // no private state: no reload in progress
  scene.match = msg.m ?? null;
  scene.groundItems = msg.g ?? [];
  scene.nades = msg.n ?? [];
  scene.zones = msg.z ?? [];
  const self = msg.p.find(([id]) => id === scene.myId);
  if (self) applySelf(scene, msg, self);
  handleEvents(scene, msg.ev ?? []);
}

/** Our private state: plays the buy and reload sounds as money drops and a reload starts. */
function applySelfState(scene: GameScene, me: SelfState): void {
  if (scene.me && me.money < scene.me.money && scene.time.now < scene.buyPendingUntil) sfx('buy');
  scene.me = me;
  const reloading = me.reload > 0;
  if (reloading && !scene.wasReloading) sfx('reload');
  scene.wasReloading = reloading;
}

/** Our own entry in a snapshot: reconcile prediction and update the HUD. */
function applySelf(scene: GameScene, msg: SnapshotMsg, self: PlayerSnap): void {
  scene.myHp = self[4];
  scene.alive = (self[5] & PFLAG.ALIVE) !== 0;
  const pos = { x: self[1], y: self[2] };
  const loadout = msg.me && loadoutFromSelf(msg.me);
  const predictor = scene.predictor;
  // first snapshot or teleport (round start respawn): snap hard
  const teleported = self[1] !== 0 && Math.hypot(pos.x - predictor.pos.x, pos.y - predictor.pos.y) > 200;
  if (!scene.spawned || teleported) {
    predictor.pos = { ...pos };
    predictor.reconcile(pos, msg.a, false, loadout);
    scene.spawned = true;
  } else {
    predictor.reconcile(pos, msg.a, scene.alive && scene.match?.ph !== 'freeze', loadout);
  }
  scene.game.events.emit('hud:self', { hp: scene.myHp, alive: scene.alive, me: scene.me, team: scene.myTeam, match: scene.match });
}

/** Connects to the session's room and joins; `first` is false for a retry after a drop. */
export function openConnection(scene: GameScene, first: boolean): void {
  scene.conn
    .connect(serverUrl(session.roomCode))
    .then(() => {
      if (scene.ending) return;
      scene.conn.send(joinMessage(session, loadResumeToken(session.roomCode)));
      // the room keeps its bots across our drop; asking again would add more
      if (first && session.botsRequested) scene.conn.send({ t: 'bots', ...session.botsRequested });
      scene.pingTimer = scene.time.addEvent({
        delay: 2000,
        loop: true,
        callback: () => {
          scene.conn.send({ t: 'ping', t0: performance.now() });
        },
      });
    })
    .catch((err: unknown) => {
      if (!first) {
        onConnectionLost(scene, ABNORMAL_CLOSE, '');
        return;
      }
      endSession(
        scene,
        err instanceof ConnectTimeoutError
          ? 'server did not answer — check your connection and try again'
          : 'cannot reach server — start it with: npm run dev:server',
      );
    });
}

/** Socket closed (or a rejoin failed): retry the same room with backoff unless the close was final. */
function onConnectionLost(scene: GameScene, code: number, reason: string): void {
  scene.pingTimer?.destroy();
  if (scene.ending) return;
  const retryable = shouldReconnect(code);
  const delay = retryable ? reconnectDelay(scene.reconnectAttempt) : null;
  if (delay === null) {
    if (retryable) prefillJoinCode(session.roomCode); // out of retries: make a manual rejoin one click
    endSession(scene, closeMessage(code, reason));
    return;
  }
  clearReconnectTimer(scene); // never two retries in flight
  scene.reconnectAttempt++;
  // the server hands out a fresh player on rejoin: start prediction over
  scene.predictor = new Predictor(scene.map);
  scene.spawned = false;
  scene.statusText.setText(`Reconnecting… (${scene.reconnectAttempt}/${MAX_RECONNECT_ATTEMPTS})`).setVisible(true);
  scene.reconnectTimer = setTimeout(() => {
    scene.reconnectTimer = null;
    openConnection(scene, false);
  }, delay);
}

export function clearReconnectTimer(scene: GameScene): void {
  if (scene.reconnectTimer !== null) clearTimeout(scene.reconnectTimer);
  scene.reconnectTimer = null;
}

/** Esc → Leave match: close the socket on purpose and go straight back to the menu. */
export function leaveMatch(scene: GameScene): void {
  if (scene.ending) return;
  scene.ending = true;
  clearReconnectTimer(scene);
  clearSessionEndTimer(scene);
  scene.pingTimer?.destroy();
  teardownPause();
  scene.conn.disconnect();
  trackMatchLeave('quit');
  scene.game.events.emit('session:end');
}

/** Shows why the session ended, then hands the player back to the menu (once). */
export function endSession(scene: GameScene, message: string): void {
  if (scene.ending) return;
  scene.ending = true;
  teardownPause();
  scene.statusText.setText(message).setVisible(true);
  scene.pingTimer?.destroy();
  scheduleSessionEnd(scene, SESSION_END_DELAY_MS, () => scene.game.events.emit('session:end', message));
}

export function scheduleSessionEnd(scene: GameScene, delay: number, done: () => void): void {
  clearSessionEndTimer(scene);
  scene.sessionEndTimer = setTimeout(() => {
    scene.sessionEndTimer = null;
    done();
  }, delay);
}

export function clearSessionEndTimer(scene: GameScene): void {
  if (scene.sessionEndTimer !== null) clearTimeout(scene.sessionEndTimer);
  scene.sessionEndTimer = null;
}
