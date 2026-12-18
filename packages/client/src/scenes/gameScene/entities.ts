import type Phaser from 'phaser';
import { PFLAG, type RosterEntry, type TeamId, type Vec2 } from '@cs2d/shared';
import type { GameScene } from '../GameScene.js';
import { playerTexture } from '../BootScene.js';
import { teamTag } from '../presentation.js';
import type { RemoteState } from '../../net/interpolation.js';
import { pointerAim } from './input.js';

export interface Entity {
  sprite: Phaser.GameObjects.Sprite;
  label: Phaser.GameObjects.Text;
  team: TeamId;
}

export type SampledStates = Map<number, RemoteState>;

export function applyRoster(scene: GameScene, entries: RosterEntry[]): void {
  scene.roster = new Map(entries.map((e) => [e.id, e]));
  const prevTeam = scene.myTeam;
  const mine = scene.roster.get(scene.myId);
  if (mine) scene.myTeam = mine.team;
  // our side decides every entity's layer (friend vs fog-masked enemy), so a change rebuilds them all
  const rebuildAll = scene.myTeam !== prevTeam;
  for (const [id, e] of scene.entities) {
    const entry = scene.roster.get(id);
    // gone, or side-swapped: rebuild the entity with the right texture/layer
    if (rebuildAll || entry?.team !== e.team) {
      e.sprite.destroy();
      e.label.destroy();
      scene.entities.delete(id);
      // the camera follows this sprite: let updateCamera re-follow the rebuilt one
      if (id === scene.spectateTarget) scene.spectateTarget = -1;
    }
  }
  scene.game.events.emit('hud:roster', entries);
}

function ensureEntity(scene: GameScene, id: number): Entity | null {
  let e = scene.entities.get(id);
  if (e) return e;
  const info = scene.roster.get(id);
  if (!info) return null;
  const sprite = scene.add.sprite(-100, -100, playerTexture(scene, info.team));
  const label = scene.add
    .text(-100, -100, teamTag(info.team) + info.name, { fontFamily: 'monospace', fontSize: '11px', color: '#ffffffcc' })
    .setOrigin(0.5, 1.6)
    .setShadow(1, 1, '#000', 2);
  const friendly = id === scene.myId || info.team === scene.myTeam;
  const layer = friendly ? scene.friendLayer : scene.enemyLayer;
  layer.add(sprite);
  layer.add(label);
  e = { sprite, label, team: info.team };
  scene.entities.set(id, e);
  return e;
}

export function updateOwnEntity(scene: GameScene): Entity | null {
  const me = ensureEntity(scene, scene.myId);
  if (me) {
    const { x, y } = scene.predictor.pos;
    me.sprite.setVisible(scene.alive);
    me.label.setVisible(scene.alive);
    me.sprite.setPosition(x, y);
    me.sprite.setRotation(pointerAim(scene));
    me.label.setPosition(x, y);
  }
  return me;
}

export function updateRemoteEntities(scene: GameScene, sampled: SampledStates): void {
  // the server omits what we can't see: hide those entities instead of freezing them
  for (const [id, e] of scene.entities) {
    if (id === scene.myId || sampled.has(id)) continue;
    e.sprite.setVisible(false);
    e.label.setVisible(false);
  }
  for (const [id, state] of sampled) {
    if (id === scene.myId) continue;
    const e = ensureEntity(scene, id);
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
export function updateCamera(scene: GameScene, me: Entity | null, sampled: SampledStates): Vec2 {
  const spectating = scene.alive || scene.match?.ph === 'waiting' ? null : spectateTeammate(scene, sampled);
  if (spectating) return spectating;
  if (me && scene.spectateTarget !== scene.myId) {
    scene.cameras.main.startFollow(me.sprite, true, 0.15, 0.15);
    scene.spectateTarget = scene.myId;
    scene.game.events.emit('hud:spectate', null);
  }
  return scene.predictor.pos;
}

function spectateTeammate(scene: GameScene, sampled: SampledStates): Vec2 | null {
  const mates = [...sampled.entries()].filter(
    ([id, s]) => id !== scene.myId && scene.roster.get(id)?.team === scene.myTeam && (s.flags & PFLAG.ALIVE) !== 0,
  );
  if (mates.length === 0) return null;
  const [targetId] = mates[scene.spectateIndex % mates.length];
  const target = scene.entities.get(targetId);
  if (target && scene.spectateTarget !== targetId) {
    scene.cameras.main.startFollow(target.sprite, true, 0.12, 0.12);
    scene.spectateTarget = targetId;
    scene.game.events.emit('hud:spectate', scene.nameOf(targetId));
  }
  const st = sampled.get(targetId);
  return st ? { x: st.x, y: st.y } : null;
}
