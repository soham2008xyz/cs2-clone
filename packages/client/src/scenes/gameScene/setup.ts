import type { GameScene } from '../GameScene.js';
import { initChat } from '../../chat.js';
import { initPause } from '../../pause.js';
import { leaveMatch } from './connection.js';
import { attackHeld } from './input.js';

/** Entity layers, the fog-of-war masks and the camera. */
export function setupLayers(scene: GameScene): void {
  const { widthPx, heightPx } = scene.map;
  scene.friendLayer = scene.add.container(0, 0).setDepth(10);
  scene.enemyLayer = scene.add.container(0, 0).setDepth(10);
  scene.tracerGfx = scene.add.graphics().setDepth(15);

  // fog of war: enemies clipped to the visibility polygon; the world outside
  // it is dimmed with the inverse of the same mask
  scene.visionGfx = scene.make.graphics({ x: 0, y: 0 }, false);
  const mask = scene.visionGfx.createGeometryMask();
  scene.enemyLayer.setMask(mask);
  scene.darkness = scene.add.graphics().setDepth(20);
  scene.darkness.fillStyle(0x000000, 0.55);
  scene.darkness.fillRect(0, 0, widthPx, heightPx);
  // Phaser 4.x removed GeometryMask.setInvertAlpha — pinned to 3.90.x (package.json)
  // until this inverse mask is ported; don't bump phaser without re-checking this line.
  const darkMask = scene.visionGfx.createGeometryMask();
  darkMask.setInvertAlpha(true);
  scene.darkness.setMask(darkMask);
  // enemy tracers/muzzle flashes should only be visible where they cross our
  // own vision — otherwise they'd leak approximate enemy positions through fog
  scene.shotFxMask = scene.visionGfx.createGeometryMask();
  scene.tracerGfx.setMask(scene.shotFxMask);

  scene.cameras.main.setBounds(0, 0, widthPx, heightPx);
  scene.fitCamera();
  scene.scale.on('resize', scene.fitCamera);
  scene.cameras.main.centerOn(widthPx / 2, heightPx / 2);
}

/** Pause panel, chat overlay, bomb sprite, zone layer and the status line. */
export function setupOverlays(scene: GameScene): void {
  initPause({
    onLeave: () => {
      leaveMatch(scene);
    },
    onOpen: () => {
      scene.paused = true;
    },
    onClose: () => {
      onPauseClose(scene);
    },
  });
  initChat(
    (text) => scene.game.events.emit('chat:send', text),
    (open) => scene.game.events.emit('chat:toggle', open),
  );

  scene.bombSprite = scene.add.sprite(-100, -100, 'bomb').setDepth(8).setVisible(false);
  scene.zoneGfx = scene.add.graphics().setDepth(6);

  scene.statusText = scene.add
    .text(scene.map.widthPx / 2, scene.map.heightPx / 2, 'connecting…', {
      fontFamily: 'monospace',
      fontSize: '20px',
      color: '#ffffff',
      backgroundColor: '#00000088',
      padding: { x: 12, y: 8 },
    })
    .setOrigin(0.5)
    .setDepth(200);
}

function onPauseClose(scene: GameScene): void {
  scene.paused = false;
  // a click held while closing the panel must not turn into a shot
  if (attackHeld(scene)) scene.attackLatched = true;
}
