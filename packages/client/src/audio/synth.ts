/**
 * Zero-asset WebAudio synth (ZzFX-style): every sound is a handful of
 * parameters driving an oscillator or noise burst through a gain envelope.
 * The AudioContext is created lazily and resumed on the first user gesture.
 */

export interface SynthParams {
  type?: OscillatorType | 'noise';
  freq?: number; // start frequency (oscillator types)
  slide?: number; // frequency multiplier reached at the end of the sound
  duration?: number; // seconds
  attack?: number; // seconds to full volume
  volume?: number; // 0..1 pre-master
  filterFreq?: number; // lowpass cutoff for noise
}

let ctx: AudioContext | null = null;
let master: GainNode | null = null;
const MUTE_KEY = 'cs2d:muted';
const VOLUME_KEY = 'cs2d:volume';
/** Master gain at full volume; the player's volume (0..1) scales it. */
const MASTER_VOLUME = 0.5;

/** Storage can be missing or throw (privacy modes, blocked site data). */
function loadMuted(): boolean {
  try {
    return localStorage.getItem(MUTE_KEY) === '1';
  } catch {
    return false;
  }
}

function loadVolume(): number {
  try {
    const v = Number(localStorage.getItem(VOLUME_KEY) ?? '1');
    return Number.isFinite(v) && v >= 0 && v <= 1 ? v : 1;
  } catch {
    return 1;
  }
}

/** Storage can throw; the setting still applies to this session. */
function save(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // not saved
  }
}

let muted = loadMuted();
let volume = loadVolume();

function masterGain(): number {
  return muted ? 0 : MASTER_VOLUME * volume;
}

function ensureCtx(): AudioContext | null {
  if (ctx) return ctx;
  try {
    ctx = new AudioContext();
    master = ctx.createGain();
    master.gain.value = masterGain();
    master.connect(ctx.destination);
  } catch {
    ctx = null; // no audio support — stay silent
  }
  return ctx;
}

/** Call from a user gesture; browsers keep contexts suspended until then. */
export function unlockAudio(): void {
  const c = ensureCtx();
  if (c?.state === 'suspended') void c.resume();
}

export function toggleMute(): boolean {
  muted = !muted;
  if (master) master.gain.value = masterGain();
  save(MUTE_KEY, muted ? '1' : '0');
  return muted;
}

/** Nudge the volume by `delta` (kept in 0..1, rounded to tenths); returns the new level. */
export function changeVolume(delta: number): number {
  volume = Math.min(1, Math.max(0, Math.round((volume + delta) * 10) / 10));
  if (master) master.gain.value = masterGain();
  save(VOLUME_KEY, String(volume));
  return volume;
}

export function getVolume(): number {
  return volume;
}

export function isMuted(): boolean {
  return muted;
}

/** `params` with every unset field but `filterFreq` filled in. */
function withDefaults(params: SynthParams): Required<Omit<SynthParams, 'filterFreq'>> {
  return {
    type: params.type ?? 'square',
    freq: params.freq ?? 440,
    slide: params.slide ?? 1,
    duration: params.duration ?? 0.1,
    attack: params.attack ?? 0.005,
    volume: params.volume ?? 0.3,
  };
}

/** Fire one synth voice. `pan` −1..1, `gainScale` 0..1, `delay` seconds. */
export function play(params: SynthParams, pan = 0, gainScale = 1, delay = 0): void {
  const c = ensureCtx();
  if (c?.state !== 'running' || !master || muted || gainScale <= 0) return;
  const { type, freq, slide, duration, attack, volume } = withDefaults(params);
  const t0 = c.currentTime + delay;

  const g = c.createGain();
  g.gain.setValueAtTime(0, t0);
  g.gain.linearRampToValueAtTime(volume * gainScale, t0 + attack);
  g.gain.exponentialRampToValueAtTime(0.001, t0 + duration);
  const panner = new StereoPannerNode(c, { pan });
  g.connect(panner);
  panner.connect(master);

  const src = type === 'noise' ? noiseSource(c, g, duration, params.filterFreq) : toneSource(c, g, type, freq, slide, t0, duration);
  src.start(t0);
  src.stop(t0 + duration);
}

/** White noise into `out`, through a low-pass filter when `filterFreq` is set. */
function noiseSource(c: AudioContext, out: AudioNode, duration: number, filterFreq?: number): AudioScheduledSourceNode {
  const len = Math.max(1, Math.ceil(c.sampleRate * duration));
  const buf = c.createBuffer(1, len, c.sampleRate);
  const data = buf.getChannelData(0);
  for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1; // NOSONAR - non-cryptographic: white-noise audio samples
  const src = c.createBufferSource();
  src.buffer = buf;
  if (filterFreq) {
    const f = c.createBiquadFilter();
    f.type = 'lowpass';
    f.frequency.value = filterFreq;
    src.connect(f);
    f.connect(out);
  } else {
    src.connect(out);
  }
  return src;
}

/** An oscillator into `out` that slides from `freq` to `freq * slide` over `duration`. */
function toneSource(c: AudioContext, out: AudioNode, type: OscillatorType, freq: number, slide: number, t0: number, duration: number): AudioScheduledSourceNode {
  const osc = c.createOscillator();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, t0);
  osc.frequency.exponentialRampToValueAtTime(Math.max(1, freq * slide), t0 + duration);
  osc.connect(out);
  return osc;
}
