/**
 * Every player sees the same world extent, whatever their window size (#144).
 * The zoom scales the fixed VIEW_W × VIEW_H world box to cover the canvas; on a
 * canvas of another aspect ratio the long side is cropped, so no window ever
 * shows more than VIEW_W of world width or VIEW_H of world height.
 */
export const VIEW_W = 1280;
export const VIEW_H = 720;
/** Used while the canvas has no size (a hidden or collapsed window). */
const FALLBACK_ZOOM = 1;

export function cameraZoom(width: number, height: number): number {
  const zoom = Math.max(width / VIEW_W, height / VIEW_H);
  return Number.isFinite(zoom) && zoom > 0 ? zoom : FALLBACK_ZOOM;
}
