// ▶ Animate, floating at the view's top left when the assembly has mates that
// can move: the motion is otherwise found only behind a small ▶ on a mate's
// row. One such mate plays at a click; with more, the button opens a list of
// them and a click on one plays it, or on its first row, all of them at once.
// Most of all a call to action for someone opening a share link: one or two
// clicks and the assembly moves.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { MateIcon } from "./MateIcon";
import type { MateType } from "./types";

export interface LaunchableMate {
  id: string;
  name: string;
  type: MateType;
  /** The two parts it joins: "Base ↔ Arm". */
  between: string;
}

/** Space between the toolbar (or the view's top edge) and the button. */
const GAP = 8;
const EDGE = 12;

export function AnimateLauncher({
  mates,
  onPlay,
  onPlayAll,
}: {
  mates: LaunchableMate[];
  /** Open the Animate dialog on this mate, playing. */
  onPlay: (mateId: string) => void;
  /** Play every one of `mates` at once. */
  onPlayAll: () => void;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  // Just under the toolbar, however tall it is (a phone's differs), or at the
  // top of the view where there's none (a share link's viewer).
  const [top, setTop] = useState(EDGE);
  useLayoutEffect(() => {
    const place = () => {
      const el = ref.current;
      const parent = el?.offsetParent?.getBoundingClientRect();
      const bar = document.querySelector(".model-toolbar-wrap")?.getBoundingClientRect();
      if (!parent) return;
      setTop(bar?.height ? Math.max(EDGE, bar.bottom - parent.top + GAP) : EDGE);
    };
    place();
    window.addEventListener("resize", place);
    // The toolbar can change height with no window resize (it wraps when the
    // side panel opens, or the toolbar style changes): watch it, and the view.
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(place);
    const bar = document.querySelector(".model-toolbar-wrap");
    const parent = ref.current?.offsetParent;
    if (bar) ro?.observe(bar);
    if (parent) ro?.observe(parent);
    return () => {
      window.removeEventListener("resize", place);
      ro?.disconnect();
    };
  }, [mates.length > 0]); // eslint-disable-line react-hooks/exhaustive-deps
  // The list closes on a click elsewhere or Escape.
  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    const esc = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      setOpen(false);
    };
    window.addEventListener("pointerdown", away, true);
    window.addEventListener("keydown", esc, true);
    return () => {
      window.removeEventListener("pointerdown", away, true);
      window.removeEventListener("keydown", esc, true);
    };
  }, [open]);
  if (!mates.length) return null;
  const only = mates.length === 1 ? mates[0] : null;
  const play = (id: string) => {
    setOpen(false);
    onPlay(id);
  };
  return (
    <div ref={ref} className="asm-launcher" style={{ top }}>
      <button
        type="button"
        className={"asm-launcher-btn" + (open ? " open" : "")}
        title={only ? `Animate ${only.name} (${only.between})` : `${mates.length} mates can move: pick one to animate`}
        aria-expanded={only ? undefined : open}
        onClick={() => (only ? play(only.id) : setOpen((o) => !o))}
      >
        <span className="asm-launcher-play" aria-hidden>
          ▶
        </span>
        Animate
        {!only && <span className="asm-launcher-count">{mates.length}</span>}
      </button>
      {open && (
        <ul className="asm-launcher-list" aria-label="Mates to animate">
          <li className="asm-launcher-all">
            <button
              type="button"
              onClick={() => {
                setOpen(false);
                onPlayAll();
              }}
              title="Animate every mate at once"
            >
              <span className="asm-mate-icon asm-launcher-all-icon" aria-hidden>
                ▶
              </span>
              <span className="asm-launcher-text">
                <span className="asm-launcher-name">All together</span>
                {/* Not a count: some may be left out once they're tried together. */}
                <span className="asm-launcher-between">Every mate at once</span>
              </span>
            </button>
          </li>
          {mates.map((m) => (
            <li key={m.id}>
              <button type="button" onClick={() => play(m.id)} title={`Animate ${m.name}`}>
                <span className="asm-mate-icon">
                  <MateIcon type={m.type} size={14} />
                </span>
                <span className="asm-launcher-text">
                  <span className="asm-launcher-name">{m.name}</span>
                  <span className="asm-launcher-between">{m.between}</span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
