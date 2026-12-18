import Phaser from 'phaser';
import { BootScene } from './scenes/BootScene.js';
import { GameScene } from './scenes/GameScene.js';
import { HudScene } from './scenes/HudScene.js';
import { initMenu, resumeMenu } from './menu.js';
import { teardownChat } from './chat.js';
import { initAnalytics, initPrivacyControl, resolveMeasurementId, trackMatchLeave } from './analytics.js';

let game: Phaser.Game | null = null;

function show(id: string, display: string): void {
  const el = document.getElementById(id);
  if (el) el.style.display = display;
}

function startGame(): void {
  if (game) return; // one game at a time: a second call would leak a Phaser instance (#133)
  show('menu', 'none');
  show('game', 'block');

  game = new Phaser.Game({
    type: Phaser.AUTO,
    parent: 'game',
    backgroundColor: '#1a1710',
    scale: {
      mode: Phaser.Scale.RESIZE,
      width: '100%',
      height: '100%',
    },
    render: {
      roundPixels: true,
      antialias: true,
    },
    scene: [BootScene, GameScene, HudScene],
  });

  game.events.once('session:end', (error?: string) => {
    returnToMenu(error);
  });
  game.events.once('session:restart', restartGame);
}

function returnToMenu(error?: string): void {
  trackMatchLeave(error ? 'error' : 'quit'); // no-op after match_end already reported
  game?.destroy(true);
  game = null;
  teardownChat();
  show('game', 'none');
  show('menu', 'flex');
  resumeMenu(error);
}

/** Tear down and relaunch with the (corrected) session — e.g. map mismatch on join. */
function restartGame(): void {
  game?.destroy(true);
  game = null;
  teardownChat();
  startGame();
}

const gaId = resolveMeasurementId(import.meta.env.VITE_GA_MEASUREMENT_ID, import.meta.env.PROD);
initAnalytics(gaId); // loads nothing unless the player opted in earlier
initPrivacyControl(gaId);
initMenu(startGame);
