import {
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  type HTMLAttributes,
  type PointerEvent,
  type SyntheticEvent,
} from "react";
import { shiftIntoView } from "./dialogFit";
import { ReadOnlyDialogsContext } from "./dialogReadOnly";
import "./dialogReadOnly.css";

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
 *  Under a ReadOnlyDialogsContext (a share link's viewer), a `feature-dialog`
 *  becomes a view of the feature: its fields shown but refusing input, its own
 *  buttons hidden by CSS, and a Close. Controls that only change what's shown
 *  (a disclosure, a tab: see `isViewControl`) keep working. */
export function DraggableDialog({
  baseTransform,
  style,
  children,
  ...rest
}: HTMLAttributes<HTMLDivElement> & { baseTransform?: string }) {
  const [delta, setDelta] = useState({ x: 0, y: 0 });
  const ref = useRef<HTMLDivElement>(null);
  const readOnly = useContext(ReadOnlyDialogsContext);
  const viewOnly = !!readOnly && /(^|\s)feature-dialog(\s|$)/.test(rest.className ?? "");

  // Re-run whenever the dialog moves (drag, or the caller re-anchoring it).
  // Converges in one step: once shifted, shiftIntoView returns {0, 0}.
  const left = style?.left;
  const top = style?.top;
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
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
  }, [delta, left, top, baseTransform]);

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

  // A view's text fields: read-only, set on the DOM after every render so
  // fields that appear later (an opened disclosure) are covered too.
  const bodyRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!viewOnly) return;
    for (const el of bodyRef.current?.querySelectorAll("input, textarea") ?? []) {
      (el as HTMLInputElement).readOnly = true;
    }
  });

  const transform = [baseTransform, `translate(${delta.x}px, ${delta.y}px)`].filter(Boolean).join(" ");

  if (viewOnly) {
    return (
      <div
        {...rest}
        className={`${rest.className} dialog-view-only`}
        ref={ref}
        style={{ ...style, transform }}
        onPointerDown={startDrag}
      >
        <div className="ed-title" data-drag-handle>
          {readOnly.title}
        </div>
        <div
          className="dialog-view-only-body"
          ref={bodyRef}
          // Refused before the dialog's own handlers see them: clicks (a
          // checkbox, a button), presses (a select opening, a field focusing),
          // keys (Enter would confirm) and changes. Escape still reaches the
          // dialog and the app, which close it; Tab still moves focus.
          onClickCapture={refuse}
          onPointerDownCapture={refuse}
          onMouseDownCapture={refuse}
          onChangeCapture={refuse}
          onKeyDownCapture={(e) => e.key !== "Escape" && e.key !== "Tab" && refuse(e)}
        >
          {children}
        </div>
        <div className="ed-actions dialog-view-only-footer">
          <span className="dialog-view-only-note">View only</span>
          <button className="ed-primary" onClick={readOnly.close}>
            Close
          </button>
        </div>
      </div>
    );
  }
  return (
    <div {...rest} ref={ref} style={{ ...style, transform }} onPointerDown={startDrag}>
      {children}
    </div>
  );
}

/** Controls in a feature dialog that only change what it shows, so a view of
 *  the feature keeps them: a disclosure (Gear's Advanced) or a tab. */
function isViewControl(target: EventTarget): boolean {
  return target instanceof Element && !!target.closest('[aria-expanded], [role="tab"]');
}

function refuse(e: SyntheticEvent) {
  if (isViewControl(e.target)) return;
  e.preventDefault();
  e.stopPropagation();
}
