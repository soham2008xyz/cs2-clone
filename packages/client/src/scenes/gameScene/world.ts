import Phaser from 'phaser';
import { TICK_RATE, type Occluder, type Vec2 } from '@cs2d/shared';
import type { GameScene } from '../GameScene.js';
import { nadeColor } from '../presentation.js';
import { sfx } from '../../audio/sfx.js';

/** Bomb rendering (dropped or planted, with an accelerating beep once planted). */
export function renderBomb(scene: GameScene): void {
  const match = scene.match;
  if (!match?.bomb) {
    scene.bombSprite.setVisible(false);
    // a planted bomb not yet seen: no sprite, but its beep still comes from a rough spot
    if (match?.bc && match.ph === 'planted') beepBomb(scene, match.bc[0], match.bc[1]);
    return;
  }
  const [bx, by, planted] = match.bomb;
  scene.bombSprite.setVisible(true).setPosition(bx, by);
  // only a ticking bomb blinks and beeps: after a T elimination win the bomb stays planted
  // through round_end, and `end` is then the round-end countdown, not the fuse
  if (planted !== 1 || match.ph !== 'planted') {
    scene.bombSprite.clearTint();
    return;
  }
  const blink = Math.floor(scene.time.now / 350) % 2 === 0;
  scene.bombSprite.setTint(blink ? 0xff4444 : 0xffffff);
  beepBomb(scene, bx, by);
}

/** The planted bomb's beep, accelerating as the timer runs down: ~1s apart -> ~0.15s. */
function beepBomb(scene: GameScene, x: number, y: number): void {
  if (scene.time.now < scene.nextBeepAt) return;
  const secsLeft = (scene.match?.end ?? 0) / TICK_RATE;
  sfx('bomb_beep', { x, y }, scene.listener);
  scene.nextBeepAt = scene.time.now + 150 + 850 * Math.min(1, Math.max(0, secsLeft / 40));
}

export function syncGroundItems(scene: GameScene): void {
  const seen = new Set<number>();
  for (const [itemId, , x, y] of scene.groundItems) {
    seen.add(itemId);
    let s = scene.itemSprites.get(itemId);
    if (!s) {
      s = scene.add.sprite(x, y, 'grounditem').setDepth(7);
      scene.itemSprites.set(itemId, s);
    }
    s.setPosition(x, y);
  }
  for (const [itemId, s] of scene.itemSprites) {
    if (!seen.has(itemId)) {
      s.destroy();
      scene.itemSprites.delete(itemId);
    }
  }
}

export function syncNades(scene: GameScene): void {
  const seenNades = new Set<number>();
  for (const [nadeId, kind, x, y] of scene.nades) {
    seenNades.add(nadeId);
    let s = scene.nadeSprites.get(nadeId);
    if (!s) {
      s = scene.add.circle(x, y, 5, nadeColor(kind)).setDepth(9).setStrokeStyle(1, 0x000000, 0.6);
      scene.nadeSprites.set(nadeId, s);
    }
    s.setPosition(x, y);
  }
  for (const [nadeId, s] of scene.nadeSprites) {
    if (!seenNades.has(nadeId)) {
      s.destroy();
      scene.nadeSprites.delete(nadeId);
    }
  }
}

/** Smoke / fire zones (Kenney particle textures; vector fallback when missing). Returns smoke occluders for vision. */
export function renderZones(scene: GameScene): Occluder[] {
  const smokeOccluders = scene.zones.filter((z) => z[1] === 'smoke').map((z) => ({ pos: { x: z[2], y: z[3] }, radius: z[4] }));
  const smokeTex = scene.textures.exists('smokepuff');
  const flameTex = scene.textures.exists('flame') && scene.textures.exists('glow');
  const seenZones = new Set<number>();
  scene.zoneGfx.clear();
  for (const [zid, kind, x, y, radius, ticksLeft] of scene.zones) {
    seenZones.add(zid);
    if (kind === 'smoke') renderSmokeZone(scene, smokeTex, zid, x, y, radius, ticksLeft);
    else renderFireZone(scene, flameTex, zid, x, y, radius);
  }
  pruneZoneFx(scene, seenZones);
  return smokeOccluders;
}

function renderSmokeZone(scene: GameScene, textured: boolean, zid: number, x: number, y: number, radius: number, ticksLeft: number): void {
  if (textured) {
    updateSmokeCloud(scene, zid, x, y, radius, ticksLeft);
    return;
  }
  scene.zoneGfx.fillStyle(0xcfcfcf, 0.92);
  scene.zoneGfx.fillCircle(x, y, radius);
  scene.zoneGfx.lineStyle(2, 0xb0b0b0, 0.5);
  scene.zoneGfx.strokeCircle(x, y, radius);
}

function renderFireZone(scene: GameScene, textured: boolean, zid: number, x: number, y: number, radius: number): void {
  if (textured) {
    updateFireFx(scene, zid, x, y, radius);
    return;
  }
  const flicker = 0.75 + 0.15 * Math.sin(scene.time.now / 90 + x);
  scene.zoneGfx.fillStyle(0xff6a1a, 0.55 * flicker);
  scene.zoneGfx.fillCircle(x, y, radius);
  scene.zoneGfx.fillStyle(0xffcc55, 0.45 * flicker);
  scene.zoneGfx.fillCircle(x, y, radius * 0.55);
}

/** Cluster of drifting textured puffs; sized by the (blooming) radius, fading near expiry. */
function updateSmokeCloud(scene: GameScene, zid: number, x: number, y: number, radius: number, ticksLeft: number): void {
  const PUFFS = 7;
  let puffs = scene.smokeClouds.get(zid);
  if (!puffs) {
    puffs = Array.from({ length: PUFFS }, () => scene.add.image(x, y, 'smokepuff').setDepth(6).setAlpha(0).setTint(0xd8d8d8));
    scene.smokeClouds.set(zid, puffs);
  }
  const fade = Math.min(1, ticksLeft / 90); // dissipate over the last 1.5s
  puffs.forEach((img, i) => {
    const ang = (i / PUFFS) * Math.PI * 2 + zid * 1.7;
    const rr = i === 0 ? 0 : radius * 0.45;
    img.setPosition(x + Math.cos(ang) * rr, y + Math.sin(ang) * rr);
    img.setDisplaySize(radius * 1.5, radius * 1.5);
    img.setRotation(ang + scene.time.now / 4000);
    img.setAlpha(0.75 * fade);
  });
}

/** Flame particle emitter over an additive ground glow. */
function updateFireFx(scene: GameScene, zid: number, x: number, y: number, radius: number): void {
  let fx = scene.fireFx.get(zid);
  if (!fx) {
    const glow = scene.add.image(x, y, 'glow').setDepth(6).setBlendMode(Phaser.BlendModes.ADD).setTint(0xff7722);
    const emitter = scene.add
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
    scene.fireFx.set(zid, fx);
  }
  const flicker = 0.75 + 0.15 * Math.sin(scene.time.now / 90 + x);
  fx.glow.setDisplaySize(radius * 2.6, radius * 2.6).setAlpha(0.5 * flicker);
}

/** Destroy smoke / fire visuals whose zone is gone from the snapshot. */
function pruneZoneFx(scene: GameScene, seenZones: Set<number>): void {
  for (const [zid, puffs] of scene.smokeClouds) {
    if (!seenZones.has(zid)) {
      puffs.forEach((img) => img.destroy());
      scene.smokeClouds.delete(zid);
    }
  }
  for (const [zid, fx] of scene.fireFx) {
    if (!seenZones.has(zid)) {
      fx.emitter.destroy();
      fx.glow.destroy();
      scene.fireFx.delete(zid);
    }
  }
}

/** Vision polygon from the camera's subject (smoke blocks LOS same as walls). */
export function drawVision(scene: GameScene, origin: Vec2, smokeOccluders: Occluder[]): void {
  const { poly, changed } = scene.visionCache.update(origin, scene.map, smokeOccluders);
  if (!changed) return;
  const gfx = scene.visionGfx;
  gfx.clear();
  gfx.fillStyle(0xffffff, 1);
  gfx.beginPath();
  gfx.moveTo(poly[0].x, poly[0].y);
  for (let i = 1; i < poly.length; i++) gfx.lineTo(poly[i].x, poly[i].y);
  gfx.closePath();
  gfx.fillPath();
}

export function drawTracers(scene: GameScene): void {
  const now = scene.time.now;
  scene.tracers = scene.tracers.filter((t) => t.until > now);
  scene.tracerGfx.clear();
  scene.tracerGfx.lineStyle(1.5, 0xfff2ba, 0.9);
  for (const t of scene.tracers) {
    scene.tracerGfx.lineBetween(t.x, t.y, t.tx, t.ty);
  }
}
