import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SnapshotMsg } from '@cs2d/shared';
import { SnapshotBuffer } from '../src/net/interpolation.js';

const snap = (recvTick: number, id: number, x: number, y: number, aim = 0): SnapshotMsg => ({
  t: 's',
  k: recvTick,
  a: 0,
  p: [[id, x, y, aim, 100, 1, 'knife']],
});

describe('SnapshotBuffer.sample', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns nothing before any snapshot arrives', () => {
    expect(new SnapshotBuffer().sample().size).toBe(0);
  });

  it('interpolates between the two snapshots bracketing the render time', () => {
    const buf = new SnapshotBuffer();
    const now = vi.spyOn(performance, 'now');

    now.mockReturnValue(1000);
    buf.push(snap(1, 1, 0, 0));
    now.mockReturnValue(1100);
    buf.push(snap(2, 1, 100, 0));

    // INTERP_DELAY_MS is 100ms, so a mocked "now" of 1150 renders at t=1050 —
    // exactly halfway between the two pushed frames (1000 and 1100)
    now.mockReturnValue(1150);
    const state = buf.sample().get(1);
    expect(state).toBeDefined();
    expect(state!.x).toBeCloseTo(50, 5);
    expect(state!.y).toBe(0);
  });

  it('holds at the single available frame when only one snapshot exists', () => {
    const buf = new SnapshotBuffer();
    const now = vi.spyOn(performance, 'now');
    now.mockReturnValue(1000);
    buf.push(snap(1, 1, 42, 7));

    now.mockReturnValue(5000); // long after that one frame
    const state = buf.sample().get(1);
    expect(state).toEqual({ x: 42, y: 7, aim: 0, hp: 100, flags: 1 });
  });

  it('holds at the newest frame when the render time is past every pushed snapshot', () => {
    const buf = new SnapshotBuffer();
    const now = vi.spyOn(performance, 'now');
    now.mockReturnValue(1000);
    buf.push(snap(1, 1, 0, 0));
    now.mockReturnValue(1100);
    buf.push(snap(2, 1, 100, 0));

    now.mockReturnValue(50000); // far beyond both frames, no extrapolation
    const state = buf.sample().get(1);
    expect(state).toEqual({ x: 100, y: 0, aim: 0, hp: 100, flags: 1 });
  });
});

describe('SnapshotBuffer.sample: entities absent from a snapshot', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('drops an id the newest bracketing snapshot no longer lists', () => {
    const buf = new SnapshotBuffer();
    const now = vi.spyOn(performance, 'now');
    now.mockReturnValue(1000);
    buf.push({ t: 's', k: 1, a: 0, p: [[1, 0, 0, 0, 100, 1, 'knife'], [2, 50, 50, 0, 100, 1, 'knife']] });
    now.mockReturnValue(1100);
    buf.push(snap(2, 1, 10, 0)); // id 2 left sight
    now.mockReturnValue(1150);
    const out = buf.sample();
    expect(out.has(1)).toBe(true);
    expect(out.has(2)).toBe(false);
  });
});

describe('SnapshotBuffer.latestFor', () => {
  it('returns the raw (non-interpolated) latest state for a known id, undefined otherwise', () => {
    const buf = new SnapshotBuffer();
    expect(buf.latestFor(1)).toBeUndefined();

    buf.push(snap(1, 1, 5, 9));
    expect(buf.latestFor(1)).toEqual({ x: 5, y: 9, aim: 0, hp: 100, flags: 1 });
    expect(buf.latestFor(2)).toBeUndefined();
  });
});

describe('SnapshotBuffer.sample: entities that appear mid-interpolation', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('shows an id the newer snapshot adds immediately, without interpolating from nothing', () => {
    const buf = new SnapshotBuffer();
    const now = vi.spyOn(performance, 'now');
    now.mockReturnValue(1000);
    buf.push(snap(1, 1, 0, 0));
    now.mockReturnValue(1100);
    buf.push({ ...snap(2, 1, 100, 0), p: [...snap(2, 1, 100, 0).p, [2, 500, 600, 0, 100, 1, 'knife']] });

    now.mockReturnValue(1150); // halfway
    const sampled = buf.sample();
    expect(sampled.get(1)!.x).toBeCloseTo(50, 5);
    expect(sampled.get(2)).toMatchObject({ x: 500, y: 600 });
  });
});

describe('SnapshotBuffer.sample: teleports (respawn)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function bracket(a: SnapshotMsg, b: SnapshotMsg): SnapshotBuffer {
    const buf = new SnapshotBuffer();
    const now = vi.spyOn(performance, 'now');
    now.mockReturnValue(1000);
    buf.push(a);
    now.mockReturnValue(1100);
    buf.push(b);
    return buf;
  }

  it.each([1100, 1125, 1150, 1199])('snaps to the newer position when the two snapshots are far apart (now=%i)', (t) => {
    const buf = bracket(snap(1, 1, 0, 0), snap(2, 1, 1000, 0));
    vi.mocked(performance.now).mockReturnValue(t);
    expect(buf.sample().get(1)).toMatchObject({ x: 1000, y: 0 });
  });

  it('snaps to the newer position when the player comes back to life', () => {
    const dead: SnapshotMsg = { t: 's', k: 1, a: 0, p: [[1, 0, 0, 0, 0, 0, 'knife']] };
    const buf = bracket(dead, snap(2, 1, 100, 0));
    vi.mocked(performance.now).mockReturnValue(1150);
    expect(buf.sample().get(1)).toMatchObject({ x: 100, y: 0 });
  });
});
