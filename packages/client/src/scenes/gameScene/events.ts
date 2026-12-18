import Phaser from 'phaser';
import { GRENADES, WEAPONS, type GameEvent, type GrenadeKind, type TeamId } from '@cs2d/shared';
import type { GameScene } from '../GameScene.js';
import { sfx } from '../../audio/sfx.js';
import { session } from '../../session.js';
import { trackMatchEnd } from '../../analytics.js';
import { scheduleSessionEnd } from './connection.js';

const MATCH_END_DELAY_MS = 8000;
/** Most tracers kept at once; drawTracers prunes the rest, but only while the scene updates. */
export const MAX_TRACERS = 200;

/** A hidden tab pauses Phaser, so effects made there would only pile up until it returns. */
function tabHidden(): boolean {
  return typeof document !== 'undefined' && document.hidden;
}

/** Killfeed label for any kill-event weapon id: guns, grenades, or the C4. */
function weaponDisplayName(id: string): string {
  if (id === 'c4') return 'C4';
  return WEAPONS[id]?.name ?? GRENADES[id as GrenadeKind]?.name ?? id;
}

/** Runs each event on its own, so one this build can't handle doesn't drop the rest of the batch. */
export function handleEvents(scene: GameScene, events: GameEvent[]): void {
  for (const ev of events) {
    try {
      scene.handleEvent(ev);
    } catch (err) {
      // the event may be malformed (even null): the log line must not throw too
      const label = typeof ev === 'object' && ev !== null ? String(ev.e) : String(ev);
      console.warn('[net] skipped event %s:', label, err);
    }
  }
}

export function handleEvent(scene: GameScene, ev: GameEvent): void {
  if (!handleCombatEvent(scene, ev) && !handleRoundEvent(scene, ev)) handleNadeEvent(scene, ev);
}

function banner(scene: GameScene, text: string, color: string, ttl: number): void {
  scene.game.events.emit('hud:banner', { text, color, ttl });
}

/** Shots, kills and damage. Returns false for any other event. */
function handleCombatEvent(scene: GameScene, ev: GameEvent): boolean {
  switch (ev.e) {
    case 'shot':
      onShot(scene, ev);
      return true;
    case 'kill':
      onKillEvent(scene, ev);
      return true;
    case 'hit':
      scene.game.events.emit('hud:hitmarker');
      sfx('hit');
      return true;
    case 'hurt':
      scene.game.events.emit('hud:hurt', ev.d);
      sfx('hurt');
      return true;
    default:
      return false;
  }
}

/** The bomb, rounds and the match. Returns false for any other event. */
function handleRoundEvent(scene: GameScene, ev: GameEvent): boolean {
  switch (ev.e) {
    case 'exploded':
      onExploded(scene, ev.x, ev.y);
      return true;
    case 'planted':
      onPlanted(scene, ev);
      return true;
    case 'defused':
      banner(scene, 'BOMB DEFUSED', '#7db8ff', 3500);
      sfx('defused');
      return true;
    case 'round_start':
      banner(scene, `ROUND ${ev.rn}`, '#ffffff', 2000);
      sfx('round_start');
      return true;
    case 'round_end':
      onRoundEnd(scene, ev.winner);
      return true;
    case 'swap':
      banner(scene, 'SWITCHING SIDES', '#ffffff', 4000);
      return true;
    case 'match_end':
      onMatchEnd(scene, ev.winner);
      return true;
    default:
      return false;
  }
}

/** Grenades going off. Smoke and fire render from the zone snapshot, so they only make a sound here. */
function handleNadeEvent(scene: GameScene, ev: GameEvent): void {
  switch (ev.e) {
    case 'he_pop':
      if (ev.h) sfx('he_boom', { x: ev.x, y: ev.y }, scene.listener); // heard only: coarse spot, draw nothing
      else onHePop(scene, ev.x, ev.y);
      break;
    case 'flash_pop':
      onFlashPop(scene, ev);
      break;
    case 'smoke_pop':
      sfx('smoke_pop', { x: ev.x, y: ev.y }, scene.listener);
      break;
    case 'molotov_ignite':
      sfx('molly_ignite', { x: ev.x, y: ev.y }, scene.listener);
      break;
  }
}

function onExploded(scene: GameScene, x: number, y: number): void {
  if (!tabHidden()) onBombFx(scene, x, y);
  banner(scene, 'THE BOMB HAS EXPLODED', '#ffb066', 3500);
  sfx('c4_explosion'); // heard map-wide
}

function onRoundEnd(scene: GameScene, winner: TeamId): void {
  const tWin = winner === 'T';
  banner(scene, tWin ? 'TERRORISTS WIN' : 'COUNTER-TERRORISTS WIN', tWin ? '#ffd280' : '#9cc4ff', 5000);
  sfx(winner === scene.myTeam ? 'round_win' : 'round_lose');
}

function onPlanted(scene: GameScene, ev: Extract<GameEvent, { e: 'planted' }>): void {
  scene.game.events.emit('hud:banner', { text: ev.s ? `BOMB PLANTED AT SITE ${ev.s}` : 'THE BOMB HAS BEEN PLANTED', color: '#ff8866', ttl: 3500 });
  // CTs who cannot see the bomb get only the site, so the plant sound has no position to come from
  if (ev.x !== undefined && ev.y !== undefined) sfx('plant', { x: ev.x, y: ev.y }, scene.listener);
  scene.nextBeepAt = 0;
}

function onMatchEnd(scene: GameScene, winner: TeamId): void {
  const label = winner === 'T' ? 'TERRORISTS WIN THE MATCH' : 'COUNTER-TERRORISTS WIN THE MATCH';
  scene.game.events.emit('hud:banner', { text: label, color: '#ffe680', ttl: 8000 });
  scene.game.events.emit('hud:matchend', { winner, roster: [...scene.roster.values()] });
  trackMatchEnd(winner === scene.myTeam ? 'win' : 'loss', session.map);
  scheduleSessionEnd(scene, MATCH_END_DELAY_MS, () => {
    scene.conn.disconnect();
    scene.game.events.emit('session:end');
  });
}

function onFlashPop(scene: GameScene, ev: Extract<GameEvent, { e: 'flash_pop' }>): void {
  if (!ev.h && !tabHidden()) {
    // heard only (h): the spot is coarse, so draw nothing
    const pop = scene.add.circle(ev.x, ev.y, 10, 0xffffff, 0.95).setDepth(30);
    scene.tweens.add({ targets: pop, radius: 40, alpha: 0, duration: 250, onComplete: () => pop.destroy() });
  }
  sfx('flash_pop', { x: ev.x, y: ev.y }, scene.listener);
}

function onShot(scene: GameScene, ev: Extract<GameEvent, { e: 'shot' }>): void {
  // a newer server can send a weapon this build doesn't know: sound it as a rifle
  const cls = WEAPONS[ev.w]?.cls ?? 'rifle';
  sfx(`shot_${cls}`, { x: ev.x, y: ev.y }, scene.listener);
  if (tabHidden()) return;
  scene.tracers.push({ x: ev.x, y: ev.y, tx: ev.tx, ty: ev.ty, until: scene.time.now + 70 });
  if (scene.tracers.length > MAX_TRACERS) scene.tracers.splice(0, scene.tracers.length - MAX_TRACERS);
  if (cls === 'knife' || !scene.textures.exists('muzzle')) return;
  const ang = Math.atan2(ev.ty - ev.y, ev.tx - ev.x);
  const m = scene.add
    .image(ev.x + Math.cos(ang) * 20, ev.y + Math.sin(ang) * 20, 'muzzle')
    .setDepth(16)
    .setRotation(ang)
    .setDisplaySize(30, 30)
    .setBlendMode(Phaser.BlendModes.ADD)
    .setAlpha(0.9)
    .setMask(scene.shotFxMask);
  scene.tweens.add({ targets: m, alpha: 0, duration: 60, onComplete: () => m.destroy() });
}

function onKillEvent(scene: GameScene, ev: Extract<GameEvent, { e: 'kill' }>): void {
  if (ev.k === scene.myId) sfx('kill');
  scene.game.events.emit('hud:kill', {
    killer: ev.k === 0 ? '' : scene.nameOf(ev.k), // 0 = world (C4, unowned fire)
    victim: scene.nameOf(ev.v),
    weapon: weaponDisplayName(ev.w),
    meKiller: ev.k !== 0 && ev.k === scene.myId,
    meVictim: ev.v === scene.myId,
  });
}

/** Screen shake + flash at the bomb site. */
function onBombFx(scene: GameScene, x: number, y: number): void {
  scene.cameras.main.shake(400, 0.01);
  const boom = scene.add.circle(x, y, 40, 0xffcc66, 0.9).setDepth(30);
  scene.tweens.add({ targets: boom, radius: 320, alpha: 0, duration: 550, onComplete: () => boom.destroy() });
  explosionGlow(scene, x, y, 680);
}

function onHePop(scene: GameScene, x: number, y: number): void {
  sfx('he_boom', { x, y }, scene.listener);
  if (tabHidden()) return;
  const boom = scene.add.circle(x, y, 20, 0xffcc66, 0.85).setDepth(30);
  scene.tweens.add({ targets: boom, radius: 130, alpha: 0, duration: 350, onComplete: () => boom.destroy() });
  if (Math.hypot(x - scene.predictor.pos.x, y - scene.predictor.pos.y) < 250) scene.cameras.main.shake(180, 0.006);
  explosionGlow(scene, x, y, 260);
}

/** Additive glow burst for HE / C4 detonations. */
function explosionGlow(scene: GameScene, x: number, y: number, size: number): void {
  if (!scene.textures.exists('glow')) return;
  const g = scene.add
    .image(x, y, 'glow')
    .setDepth(29)
    .setBlendMode(Phaser.BlendModes.ADD)
    .setDisplaySize(size * 0.4, size * 0.4)
    .setAlpha(0.95);
  scene.tweens.add({
    targets: g,
    displayWidth: size,
    displayHeight: size,
    alpha: 0,
    duration: 420,
    onComplete: () => g.destroy(),
  });
}
