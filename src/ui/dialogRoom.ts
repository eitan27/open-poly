// Making room for a feature dialog on a phone.
//
// On a phone a feature dialog covers a good part of the view, and it used to
// open right on the geometry it acts on — so the faces and edges you then had
// to tap sat under it. There, the dialog is pinned to the view's top-left
// corner (see DraggableDialog) and the camera is moved so the model sits in
// the space the dialog leaves free: below it or right of it, whichever shows
// more of the model. It may zoom out a little to fit, but never past
// MIN_ROOM_SCALE — a model too big for that stays partly off screen rather than
// shrinking to nothing.

/** The furthest the camera zooms out to fit the model beside a dialog: what's
 *  on screen keeps at least this fraction of its size. */
export const MIN_ROOM_SCALE = 0.7;
/** Air kept between the model and the dialog / the view's edges (px). */
export const ROOM_PAD = 10;

export interface Rect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** How to move the view: zoom about the canvas centre by `scale` (≤ 1), then
 *  shift what's on screen by (`dx`, `dy`) px. */
export interface RoomMove {
  scale: number;
  dx: number;
  dy: number;
}

const w = (r: Rect) => r.right - r.left;
const h = (r: Rect) => r.bottom - r.top;

/** Where the camera should take the model so it clears `dialog`. All rects are
 *  in canvas pixels; `content` is the on-screen bounds of the model, already
 *  clipped to the canvas. Null when there's nothing to do: no model on screen,
 *  or the model doesn't reach under the dialog. */
export function roomForDialog(
  canvas: { width: number; height: number },
  dialog: Rect,
  content: Rect,
  minScale = MIN_ROOM_SCALE,
  pad = ROOM_PAD,
): RoomMove | null {
  const { width: W, height: H } = canvas;
  if (w(content) <= 0 || h(content) <= 0 || W <= 0 || H <= 0) return null;
  const overlaps =
    content.left < dialog.right + pad &&
    content.right > dialog.left - pad &&
    content.top < dialog.bottom + pad &&
    content.bottom > dialog.top - pad;
  if (!overlaps) return null;

  // The two free strips: below the dialog (full width), and right of it (from
  // the dialog's top down — above it is the toolbar).
  const below: Rect = { left: pad, top: dialog.bottom + pad, right: W - pad, bottom: H - pad };
  const right: Rect = { left: dialog.right + pad, top: Math.max(pad, dialog.top), right: W - pad, bottom: H - pad };
  const fitScale = (f: Rect) => Math.min(1, w(f) / w(content), h(f) / h(content));
  const options = [below, right]
    .filter((f) => w(f) > 0 && h(f) > 0)
    .map((f) => ({ f, s: fitScale(f), area: w(f) * h(f) }))
    // The strip that shows the model biggest; on a tie the roomier one.
    .sort((a, b) => b.s - a.s || b.area - a.area);
  if (!options.length) return null;
  const { f } = options[0];
  const scale = Math.max(minScale, options[0].s);

  // The content after zooming about the canvas centre.
  const cx = W / 2,
    cy = H / 2;
  const z: Rect = {
    left: cx + (content.left - cx) * scale,
    right: cx + (content.right - cx) * scale,
    top: cy + (content.top - cy) * scale,
    bottom: cy + (content.bottom - cy) * scale,
  };
  // The least shift that puts it inside the strip; centred on an axis where it
  // can't fit.
  const axis = (lo: number, hi: number, flo: number, fhi: number) => {
    if (hi - lo > fhi - flo) return (flo + fhi) / 2 - (lo + hi) / 2;
    if (lo < flo) return flo - lo;
    if (hi > fhi) return fhi - hi;
    return 0;
  };
  return { scale, dx: axis(z.left, z.right, f.left, f.right), dy: axis(z.top, z.bottom, f.top, f.bottom) };
}

// --- Announcing an opened dialog to the viewport ---------------------------

type Listener = (dialog: HTMLElement) => void;
const listeners = new Set<Listener>();

/** Ask the viewport to move the model out from under `dialog`. */
export function requestDialogRoom(dialog: HTMLElement): void {
  for (const l of listeners) l(dialog);
}

/** Subscribe to requestDialogRoom; returns the unsubscribe. */
export function onDialogRoom(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
