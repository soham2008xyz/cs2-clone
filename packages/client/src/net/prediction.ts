import {
  BTN,
  buttonsToMove,
  dropLoadoutWeapon,
  loadoutMobility,
  stepMovement,
  switchLoadoutSlot,
  TICK_DT,
  type CompiledMap,
  type InputMsg,
  type Loadout,
  type Vec2,
} from '@cs2d/shared';

interface PendingInput {
  input: InputMsg;
  canMove: boolean;
}

/** Knife out, nothing else: the speed the client assumed before it knew its loadout. */
const BARE: Loadout = { slot: 3, nades: 0 };

/**
 * Client-side prediction: applies local inputs immediately using the same
 * shared stepMovement() the server runs, then reconciles against
 * authoritative snapshots by replaying unacknowledged inputs.
 *
 * It also predicts the loadout: an input's `w` (slot switch) and a fresh G
 * press (drop) set the mobility of that input and later ones, as the server
 * applies both before it moves (#149).
 */
export class Predictor {
  pos: Vec2 = { x: 0, y: 0 };
  seq = 0;
  /** Predicted loadout after the latest local input. */
  loadout: Loadout = BARE;
  /** Server's loadout as of the last acked input. */
  private serverLoadout: Loadout = BARE;
  /** Buttons of the previous input, for G's press edge. */
  private prevButtons = 0;
  /** Buttons of the last input the server acked. */
  private serverPrevButtons = 0;
  private pending: PendingInput[] = [];

  constructor(private readonly map: CompiledMap) {}

  buildInput(buttons: number, aim: number, lastServerTick: number, switchSlot?: number, spectating?: number): InputMsg {
    const msg: InputMsg = { t: 'i', s: ++this.seq, b: buttons, a: aim, k: lastServerTick };
    if (switchSlot) msg.w = switchSlot;
    if (spectating !== undefined) msg.sp = spectating;
    return msg;
  }

  applyLocal(input: InputMsg, canMove: boolean): void {
    this.step(input, canMove);
    this.pending.push({ input, canMove });
    if (this.pending.length > 240) this.pending.shift(); // 4s safety cap
  }

  /**
   * Reset to the server's authoritative state, replay unacked inputs.
   * `loadout` is the server's as of `ackSeq` (from the same snapshot); without
   * one, the last known server loadout stands.
   */
  reconcile(serverPos: Vec2, ackSeq: number, alive: boolean, loadout?: Loadout): void {
    if (loadout) this.serverLoadout = loadout;
    this.loadout = this.serverLoadout;
    const acked = this.pending.filter((p) => p.input.s <= ackSeq).at(-1);
    if (acked) this.serverPrevButtons = acked.input.b;
    this.prevButtons = this.serverPrevButtons;
    this.pending = this.pending.filter((p) => p.input.s > ackSeq);
    this.pos = { x: serverPos.x, y: serverPos.y };
    if (!alive) {
      this.pending = [];
      return;
    }
    for (const { input, canMove } of this.pending) this.step(input, canMove);
  }

  /** One input, in the server's order: switch slot, drop on a fresh G, then move with the held weapon's mobility. */
  private step(input: InputMsg, canMove: boolean): void {
    this.loadout = switchLoadoutSlot(this.loadout, input.w);
    if ((input.b & BTN.DROP) !== 0 && (this.prevButtons & BTN.DROP) === 0) this.loadout = dropLoadoutWeapon(this.loadout);
    this.prevButtons = input.b;
    if (canMove) {
      this.pos = stepMovement(this.pos, buttonsToMove(input.b), loadoutMobility(this.loadout), this.map, TICK_DT);
    }
  }
}
