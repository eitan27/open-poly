// ▶ Animate, floating at the view's top left when the assembly has mates that
// can move: the motion is otherwise found only behind a small ▶ on a mate's
// row. It's a call to action, most of all for someone opening a share link,
// so one click plays: the one mate, or with more, all of them at once. With
// more, a chevron joined to its right lists them, to play just one.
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
  /** Play every one of `mates` at once: the main button's click, with more than one. */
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
      <div className={"asm-launcher-split" + (open ? " open" : "")}>
        <button
          type="button"
          className="asm-launcher-btn"
          title={only ? `Animate ${only.name} (${only.between})` : `Animate all ${mates.length} mates`}
          onClick={() => {
            setOpen(false);
            if (only) onPlay(only.id);
            else onPlayAll();
          }}
        >
          <span className="asm-launcher-play" aria-hidden>
            ▶
          </span>
          Animate
          {!only && <span className="asm-launcher-count">{mates.length}</span>}
        </button>
        {!only && (
          <button
            type="button"
            className="asm-launcher-more"
            title="Pick one mate to animate"
            aria-label="Pick one mate to animate"
            aria-expanded={open}
            onClick={() => setOpen((o) => !o)}
          >
            <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden>
              <path
                d="M2 3.5 5 6.5 8 3.5"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.6"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </button>
        )}
      </div>
      {open && (
        <ul className="asm-launcher-list" aria-label="Mates to animate">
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
