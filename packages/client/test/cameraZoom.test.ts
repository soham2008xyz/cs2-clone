import { describe, expect, it } from 'vitest';
import { cameraZoom, VIEW_H, VIEW_W } from '../src/render/cameraZoom.js';

describe('cameraZoom (#144)', () => {
  const view = (w: number, h: number): { w: number; h: number } => {
    const z = cameraZoom(w, h);
    return { w: w / z, h: h / z };
  };

  it('shows the same world extent at 1280×720 and 3840×2160', () => {
    expect(view(1280, 720)).toEqual({ w: VIEW_W, h: VIEW_H });
    expect(view(3840, 2160)).toEqual({ w: VIEW_W, h: VIEW_H });
  });

  it('never shows more than the fixed world box on any aspect ratio', () => {
    for (const [w, h] of [[3440, 1440], [2560, 1080], [1000, 1000], [768, 1024], [640, 360], [5120, 2880]]) {
      const v = view(w, h);
      expect(v.w).toBeLessThanOrEqual(VIEW_W + 1e-9);
      expect(v.h).toBeLessThanOrEqual(VIEW_H + 1e-9);
      // and fills it along one axis: only the long side is cropped
      expect(Math.max(v.w / VIEW_W, v.h / VIEW_H)).toBeCloseTo(1);
    }
  });

  it('falls back to zoom 1 while the canvas has no size', () => {
    expect(cameraZoom(0, 0)).toBe(1);
    expect(cameraZoom(Number.NaN, 720)).toBe(1);
  });
});
