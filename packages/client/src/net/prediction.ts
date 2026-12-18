import {
  BTN,
  buttonsToMove,
  dropLoadoutWeapon,
  fireLoadoutWeapon,
  loadoutMobility,
  stepMovement,
  switchLoadoutSlot,
  throwLoadoutGrenade,
  tickLoadout,
  TICK_DT,
  type CompiledMap,
  type InputMsg,
  type Loadout,
  type Vec2,
} from '@cs2d/shared';

/** Knife out, nothing else: the speed the client assumed before it knew its loadout. */
const BARE: Loadout = { slot: 3, nades: 0 };
const HISTORY_CAP = 240; // 4s of inputs

const pressed = (b: number, prev: number, bit: number): boolean => (b & bit) !== 0 && (prev & bit) === 0;

/**
 * Client-side prediction: applies local inputs immediately using the same
 * shared stepMovement() the server runs, then reconciles against
 * authoritative snapshots by replaying unacknowledged inputs.
 *
 * It also predicts the loadout with the server's rules, in the server's
 * order: switch slot (`w`), drop on a fresh G, move with the held weapon's
 * mobility, then throw on a fresh attack in slot 4 once the draw delay and
 * throw cooldown allow it (#149). A knife swing starts its swing interval,
 * which outlasts the draw delay, so a throw right after one waits too (#188).
 */
export class Predictor {
  pos: Vec2 = { x: 0, y: 0 };
  seq = 0;
  /** Predicted loadout after the latest local input. */
  loadout: Loadout = BARE;
  /** Server's loadout as of the last acked input. */
  private serverLoadout: Loadout = BARE;
  private pending: InputMsg[] = [];
  /**
   * Buttons of every recent input, kept apart from `pending` (which a death or
   * freeze snapshot clears) so the press edge of the next replay always knows
   * what the server saw last.
   */
  private sent: { s: number; b: number }[] = [];
  /** Buttons of the previous input, for G and attack press edges. */
  private prevButtons = 0;

  constructor(private readonly map: CompiledMap) {}

  buildInput(buttons: number, aim: number, lastServerTick: number, switchSlot?: number, spectating?: number): InputMsg {
    const msg: InputMsg = { t: 'i', s: ++this.seq, b: buttons, a: aim, k: lastServerTick };
    if (switchSlot) msg.w = switchSlot;
    if (spectating !== undefined) msg.sp = spectating;
    return msg;
  }

  applyLocal(input: InputMsg, canMove: boolean): void {
    this.step(input, canMove);
    this.pending.push(input);
    if (this.pending.length > HISTORY_CAP) this.pending.shift();
    this.sent.push({ s: input.s, b: input.b });
    if (this.sent.length > HISTORY_CAP) this.sent.shift();
  }

  /**
   * Reset to the server's authoritative state, replay unacked inputs.
   * `loadout` is the server's as of `ackSeq` (from the same snapshot); without
   * one, the last known server loadout stands. `canMove` false (dead or
   * frozen) drops the unacked inputs instead of replaying them.
   */
  reconcile(serverPos: Vec2, ackSeq: number, canMove: boolean, loadout?: Loadout): void {
    if (loadout) this.serverLoadout = loadout;
    this.loadout = this.serverLoadout;
    this.sent = this.sent.filter((h) => h.s >= ackSeq);
    this.prevButtons = this.sent.find((h) => h.s === ackSeq)?.b ?? this.prevButtons;
    this.pending = this.pending.filter((input) => input.s > ackSeq);
    this.pos = { x: serverPos.x, y: serverPos.y };
    if (!canMove) {
      this.pending = [];
      return;
    }
    for (const input of this.pending) this.step(input, true);
  }

  /** One input = one server tick. Dead or frozen (`canMove` false): no movement, no throws or swings. */
  private step(input: InputMsg, canMove: boolean): void {
    const prev = this.prevButtons;
    this.prevButtons = input.b;
    let l = switchLoadoutSlot(this.loadout, input.w);
    if (pressed(input.b, prev, BTN.DROP)) l = dropLoadoutWeapon(l);
    if (canMove) {
      this.pos = stepMovement(this.pos, buttonsToMove(input.b), loadoutMobility(l), this.map, TICK_DT);
      if (pressed(input.b, prev, BTN.ATTACK)) l = l.slot === 4 ? throwLoadoutGrenade(l) : fireLoadoutWeapon(l);
    }
    this.loadout = tickLoadout(l);
  }
}
