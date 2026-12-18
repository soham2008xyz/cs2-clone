import { BTN, TICK_MS } from '@cs2d/shared';
import type { GameScene } from '../GameScene.js';
import { changeVolume, toggleMute, unlockAudio } from '../../audio/synth.js';
import { teardownPause } from '../../pause.js';
import { clearReconnectTimer, clearSessionEndTimer } from './connection.js';

/** Volume change per press of - or =. */
const VOLUME_STEP = 0.1;

/** Movement keys, hotkeys and the game-wide events the scene listens to (dropped again on shutdown). */
export function setupInput(scene: GameScene): void {
  const keyboard = scene.input.keyboard;
  if (!keyboard) throw new Error('GameScene needs keyboard input enabled');
  // enableCapture = false: Phaser's capture calls preventDefault on these keys
  // at window level, which stops them reaching the chat input (#127). None of
  // them has a browser default the game needs to block.
  scene.keys = keyboard.addKeys('W,A,S,D,SHIFT,R,E,G,ONE,TWO,THREE,FOUR', false) as GameScene['keys'];
  // discrete hotkeys must not fire while the chat input has focus
  const hotkey = (key: string, fn: () => void): void => {
    keyboard.on(`keydown-${key}`, () => {
      if (!scene.chatOpen && !scene.paused) fn();
    });
  };
  hotkey('ONE', () => (scene.pendingSlot = 1));
  hotkey('TWO', () => (scene.pendingSlot = 2));
  hotkey('THREE', () => (scene.pendingSlot = 3));
  hotkey('FOUR', () => (scene.pendingSlot = 4));
  hotkey('SPACE', () => scene.spectateIndex++);
  hotkey('M', () => scene.game.events.emit('hud:mute', toggleMute()));
  hotkey('MINUS', () => scene.game.events.emit('hud:volume', changeVolume(-VOLUME_STEP)));
  hotkey('PLUS', () => scene.game.events.emit('hud:volume', changeVolume(VOLUME_STEP))); // the =/+ key
  scene.input.mouse?.disableContextMenu(); // right-click must not open the browser menu over the game
  scene.input.once('pointerdown', unlockAudio); // browsers gate audio behind a gesture
  hotkey('OPEN_BRACKET', () => {
    scene.conn.send({ t: 'team', team: 'T' });
  });
  hotkey('CLOSED_BRACKET', () => {
    scene.conn.send({ t: 'team', team: 'CT' });
  });
  listenGameEvents(scene);
}

/** HUD and chat events, dropped again on shutdown along with the scene's timers. */
function listenGameEvents(scene: GameScene): void {
  const events = scene.game.events;
  events.on('buy', scene.onBuy);
  events.on('chat:send', scene.onChatSend);
  events.on('chat:toggle', scene.onChatToggle);
  events.on('buy:toggle', scene.onBuyToggle);
  scene.events.once('shutdown', () => {
    scene.scale.off('resize', scene.fitCamera);
    events.off('buy', scene.onBuy);
    events.off('chat:send', scene.onChatSend);
    events.off('chat:toggle', scene.onChatToggle);
    events.off('buy:toggle', scene.onBuyToggle);
    scene.pingTimer?.destroy();
    clearReconnectTimer(scene);
    clearSessionEndTimer(scene);
    teardownPause();
    const w = window as unknown as { __scene?: GameScene };
    if (w.__scene === scene) delete w.__scene;
  });
}

/** Only the left button fires: right and middle clicks do nothing. */
export function attackHeld(scene: GameScene): boolean {
  const p = scene.input.activePointer;
  return p.isDown && p.leftButtonDown();
}

/** Buttons currently held (nothing while typing in chat, no attack while buying). */
export function pollButtons(scene: GameScene): number {
  if (scene.chatOpen || scene.paused) return 0;
  // clicks belong to the buy menu while it is open; a click held across its close stays muted
  const firing = attackHeld(scene);
  if (!firing) scene.attackLatched = false;
  const attack = firing && !scene.buyOpen && !scene.attackLatched;
  const keys = scene.keys;
  const held: [boolean, number][] = [
    [keys.W.isDown, BTN.UP],
    [keys.S.isDown, BTN.DOWN],
    [keys.A.isDown, BTN.LEFT],
    [keys.D.isDown, BTN.RIGHT],
    [keys.SHIFT.isDown, BTN.WALK],
    [keys.R.isDown, BTN.RELOAD],
    [keys.E.isDown, BTN.USE],
    [keys.G.isDown, BTN.DROP],
    [attack, BTN.ATTACK],
  ];
  let buttons = 0;
  for (const [down, bit] of held) if (down) buttons |= bit;
  return buttons;
}

/** Angle from our predicted position to the mouse cursor in world space. */
export function pointerAim(scene: GameScene): number {
  const pointer = scene.input.activePointer;
  const world = scene.cameras.main.getWorldPoint(pointer.x, pointer.y);
  return Math.atan2(world.y - scene.predictor.pos.y, world.x - scene.predictor.pos.x);
}

/** Fixed-timestep input loop: predict locally and send one input per tick. */
export function sendInputs(scene: GameScene, deltaMs: number): void {
  scene.accumulator += Math.min(deltaMs, 250);
  while (scene.accumulator >= TICK_MS) {
    scene.accumulator -= TICK_MS;
    const aim = pointerAim(scene);
    const buttons = pollButtons(scene);
    const canMove = scene.alive && scene.match?.ph !== 'freeze';
    const spectating = scene.alive || scene.spectateTarget < 0 || scene.spectateTarget === scene.myId ? undefined : scene.spectateTarget;
    const input = scene.predictor.buildInput(buttons, aim, scene.lastServerTick, scene.pendingSlot, spectating);
    scene.pendingSlot = undefined;
    scene.predictor.applyLocal(input, canMove);
    scene.conn.send(input);
  }
}
