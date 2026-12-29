// ▶ Animate, floating at the view's top left when the assembly has mates that
// can move: the motion is otherwise found only behind a small ▶ on a mate's
// row. It's a call to action, most of all for someone opening a share link,
// so one click plays: the one mate, or with more, all of them at once. With
// more, a chevron joined to its right lists them, to play just one.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { MateIcon, MotionIcon } from "./MateIcon";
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
  motions = [],
  onPlayMotion,
  onPlay,
  onPlayAll,
}: {
  mates: LaunchableMate[];
  /** The assembly's motions: with any, the main button plays the first. */
  motions?: { id: string; name: string }[];
  onPlayMotion?: (id: string) => void;
  /** Open the Animate dialog on this mate, playing. */
  onPlay: (mateId: string) => void;
  /** Play every one of `mates` at once: the main button's click, with more than
   *  one and no motions, else the list's. */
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
  }, [mates.length + motions.length > 0]); // eslint-disable-line react-hooks/exhaustive-deps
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
  if (!mates.length && !motions.length) return null;
  const first = motions[0];
  const count = motions.length + mates.length;
  const only = count === 1 ? (mates[0] ?? null) : null;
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
          title={
            first
              ? `Play ${first.name}`
              : only
                ? `Animate ${only.name} (${only.between})`
                : `Animate all ${mates.length} mates`
          }
          onClick={() => {
            setOpen(false);
            if (first) onPlayMotion?.(first.id);
            else if (only) onPlay(only.id);
            else onPlayAll();
          }}
        >
          <span className="asm-launcher-play" aria-hidden>
            ▶
          </span>
          Animate
          {count > 1 && <span className="asm-launcher-count">{count}</span>}
        </button>
        {count > 1 && (
          <button
            type="button"
            className="asm-launcher-more"
            title={first ? "Pick what to play" : "Pick one mate to animate"}
            aria-label={first ? "Pick what to play" : "Pick one mate to animate"}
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
          {motions.map((m) => (
            <li key={m.id}>
              <button
                type="button"
                title={`Play ${m.name}`}
                onClick={() => {
                  setOpen(false);
                  onPlayMotion?.(m.id);
                }}
              >
                <span className="asm-mate-icon">
                  <MotionIcon />
                </span>
                <span className="asm-launcher-text">
                  <span className="asm-launcher-name">{m.name}</span>
                  <span className="asm-launcher-between">Motion</span>
                </span>
              </button>
            </li>
          ))}
          {motions.length > 0 && mates.length > 1 && (
            <li>
              <button
                type="button"
                title={`Animate all ${mates.length} mates`}
                onClick={() => {
                  setOpen(false);
                  onPlayAll();
                }}
              >
                <span className="asm-launcher-text">
                  <span className="asm-launcher-name">All mates</span>
                  <span className="asm-launcher-between">{mates.length} mates together</span>
                </span>
              </button>
            </li>
          )}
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
