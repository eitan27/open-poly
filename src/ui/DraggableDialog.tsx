import { useLayoutEffect, useRef, useState, type HTMLAttributes, type PointerEvent } from "react";
import { shiftIntoView } from "./dialogFit";
import { isPhone, keepKeyboardDown } from "./phone";

/** Where a feature dialog sits on a phone, relative to its positioned parent:
 *  the view's top-left corner, below the modelling toolbar and right of the
 *  sketch toolbar's column when they're showing. */
function phoneCorner(el: HTMLElement): { left: number; top: number } {
  const GAP = 8;
  const parent = (el.offsetParent as HTMLElement | null) ?? document.body;
  const p = parent.getBoundingClientRect();
  let left = GAP,
    top = GAP;
  const bar = document.querySelector(".model-toolbar-wrap")?.getBoundingClientRect();
  if (bar?.height) top = Math.max(top, bar.bottom - p.top + GAP);
  const col = document.querySelector(".sketch-toolbar-wrap")?.getBoundingClientRect();
  if (col?.width && col.bottom > p.top + top) left = Math.max(left, col.right - p.left + GAP);
  return { left, top };
}

/** A dialog box the user can drag by its title bar. Drag is applied as an extra
 *  `translate(dx, dy)` composed on top of the dialog's own CSS positioning (and
 *  any `baseTransform`, e.g. `translateX(-50%)` for centred dialogs), so callers
 *  keep using `left/top` as before. The drag handle is any descendant marked
 *  `data-drag-handle` (typically the title). State resets when the dialog
 *  unmounts, so each time it opens it starts at its anchor.
 *
 *  The dialog is kept inside the window: one that would open (or be dragged, or
 *  grow) past an edge is nudged back by the same translate. On a phone a dialog
 *  anchored at a tap near the edge otherwise hung off screen, and iOS let the
 *  whole page be panned to reach it. One that already fits is left alone, so
 *  desktop placement is unchanged.
 *
 *  On a phone a feature dialog (class `feature-dialog`) opens in the view's
 *  top-left corner instead of at its anchor — anchored at the geometry, it
 *  covered the very faces and edges you then had to tap — and with no field
 *  focused, so the keyboard doesn't come up over the model either. */
export function DraggableDialog({
  baseTransform,
  style,
  children,
  ...rest
}: HTMLAttributes<HTMLDivElement> & { baseTransform?: string }) {
  const [delta, setDelta] = useState({ x: 0, y: 0 });
  const ref = useRef<HTMLDivElement>(null);
  // Decided once, at open: a phone rotating under an open dialog keeps it where it is.
  const [phoneFeature] = useState(() => isPhone() && /(^|\s)feature-dialog(\s|$)/.test(rest.className ?? ""));
  // Where a phone pins it: undefined until decided, null for "not pinned".
  const [pin, setPin] = useState<{ left: number; top: number } | null | undefined>(phoneFeature ? undefined : null);

  useLayoutEffect(() => {
    if (!phoneFeature || !ref.current) return;
    // One dialog to the corner: a second opened over one already there (a
    // sketch pattern over the sketch's edit panel) keeps its own place rather
    // than landing exactly on top of it. Looked up here, after the commit, so
    // a dialog that replaced another in the same update isn't put off by it.
    const taken = [...document.querySelectorAll("[data-phone-pinned]")].some((d) => d !== ref.current);
    setPin(taken ? null : phoneCorner(ref.current));
  }, [phoneFeature]);
  // On a phone, a feature dialog opens without the keyboard (see keepKeyboardDown).
  useLayoutEffect(() => (phoneFeature && ref.current ? keepKeyboardDown(ref.current) : undefined), [phoneFeature]);

  // Re-run whenever the dialog moves (drag, or the caller re-anchoring it).
  // Converges in one step: once shifted, shiftIntoView returns {0, 0}.
  const left = style?.left;
  const top = style?.top;
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || pin === undefined) return;
    const fit = () => {
      const s = shiftIntoView(el.getBoundingClientRect(), window.innerWidth, window.innerHeight);
      if (s.x || s.y) setDelta((d) => ({ x: d.x + s.x, y: d.y + s.y }));
    };
    fit();
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(fit);
    ro?.observe(el);
    window.addEventListener("resize", fit);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", fit);
    };
  }, [delta, left, top, baseTransform, pin]);

  const startDrag = (e: PointerEvent<HTMLDivElement>) => {
    if (!(e.target as HTMLElement).closest("[data-drag-handle]")) return;
    e.preventDefault();
    const sx = e.clientX,
      sy = e.clientY,
      ox = delta.x,
      oy = delta.y;
    const move = (ev: globalThis.PointerEvent) => setDelta({ x: ox + ev.clientX - sx, y: oy + ev.clientY - sy });
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  const transform = [pin ? undefined : baseTransform, `translate(${delta.x}px, ${delta.y}px)`]
    .filter(Boolean)
    .join(" ");
  const placed = pin ? { ...style, left: pin.left, top: pin.top, right: "auto", bottom: "auto" } : style;

  return (
    <div
      {...rest}
      ref={ref}
      style={{ ...placed, transform }}
      onPointerDown={startDrag}
      data-phone-pinned={pin ? "" : undefined}
    >
      {children}
    </div>
  );
}
