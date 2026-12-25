// What a red "!" or amber "⚠" means, in a card you can move the pointer into.
//
// A native tooltip took a second to appear, went away on the first movement
// and couldn't be selected or touched. This opens at once on hover and:
//
//  - stays while the pointer is on the mark or on the card, with a moment's
//    grace to cross between them;
//  - is PINNED by a click on the mark (so by touch and keyboard too), or by
//    pressing in the card, as when selecting text. Pinned, it stays until
//    Escape, a click elsewhere, ✕ or the mark again;
//  - copies as text that still makes sense pasted somewhere else.
//
// One card is open at a time, and passing over another mark doesn't take a
// pinned one away.
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { issuesText, type Issue } from "./issues";
import "./IssueCard.css";

/** Time to get from the mark to the card, or back after overshooting. */
const CLOSE_MS = 300;
const EDGE = 8;
const GAP = 4;

/** The open card, wherever its mark is. */
let current: { pinned: boolean; close: () => void } | null = null;

/** Keep a button's own keys from the app's shortcut handler, which would
 *  otherwise cancel them (useShortcutHandler, "modeling"). */
const ownKeys = (e: ReactKeyboardEvent) => {
  if (e.key === "Enter" || e.key === " " || e.key === "Tab") e.stopPropagation();
};

/** While text is dragged over in the card, keep the selection to the card: a
 *  drag that strays off its edge would take in the whole page's text. */
function selectOnlyInCard() {
  const root = document.getElementById("root");
  if (!root) return;
  root.style.userSelect = root.style.webkitUserSelect = "none";
  const restore = () => {
    root.style.userSelect = root.style.webkitUserSelect = "";
    window.removeEventListener("pointerup", restore, true);
    window.removeEventListener("pointercancel", restore, true);
  };
  window.addEventListener("pointerup", restore, true);
  window.addEventListener("pointercancel", restore, true);
}

interface Props {
  issues: Issue[];
  tone?: "error" | "warn";
  /** The mark's own class and content. */
  className: string;
  children: ReactNode;
  /** The mark's name for screen readers, where its content isn't words. */
  label?: string;
  /** Wait this long before opening: marks in a list, where the pointer passes
   *  over several on its way elsewhere. */
  delay?: number;
}

export function IssueMark({ issues, tone = "error", className, children, label, delay = 0 }: Props) {
  const [open, setOpen] = useState(false);
  const [pinned, setPinned] = useState(false);
  const mark = useRef<HTMLButtonElement>(null);
  const card = useRef<HTMLDivElement>(null);
  const timer = useRef(0);
  const self = useRef<{ pinned: boolean; close: () => void }>(null);

  const close = useCallback(() => {
    clearTimeout(timer.current);
    if (current === self.current) current = null;
    setOpen(false);
    setPinned(false);
  }, []);
  self.current ??= { pinned: false, close };

  const show = (pin: boolean) => {
    clearTimeout(timer.current);
    if (current !== self.current) {
      if (current?.pinned && !pin) return;
      current?.close();
    }
    current = self.current;
    self.current!.pinned = pin;
    setOpen(true);
    setPinned(pin);
  };
  const enter = () => {
    clearTimeout(timer.current);
    if (open) return;
    if (delay) timer.current = window.setTimeout(() => show(false), delay);
    else show(false);
  };
  const leave = () => {
    clearTimeout(timer.current);
    if (open && !pinned) timer.current = window.setTimeout(close, CLOSE_MS);
  };

  useEffect(
    () => () => {
      clearTimeout(timer.current);
      if (current === self.current) current = null;
    },
    [],
  );

  useEffect(() => {
    if (!open) return;
    const inside = (t: EventTarget | null) =>
      t instanceof Node && (!!card.current?.contains(t) || !!mark.current?.contains(t));
    const onDown = (e: PointerEvent) => {
      if (!inside(e.target)) close();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // One the user opened takes the Escape; one that's only hovered gets out
      // of the way and leaves it to the sketch or dialog it was meant for.
      if (pinned) {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (card.current?.contains(document.activeElement)) mark.current?.focus();
      }
      close();
    };
    // The list scrolled its mark away: a hovered card goes with it, a pinned
    // one stays where it's being read.
    const onScroll = (e: Event) => {
      if (!pinned && !inside(e.target)) close();
    };
    window.addEventListener("pointerdown", onDown, true);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      window.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [open, pinned, close]);

  // Beside the mark, level with it, so the marks of the rows below stay in
  // reach. Where there's no room (the top bar's chip, a phone) under it, or
  // over it; always on screen.
  const text = issuesText(issues);
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const el = card.current;
      const at = mark.current?.getBoundingClientRect();
      if (!el || !at) return;
      const { offsetWidth: w, offsetHeight: h } = el;
      const beside = at.right + GAP + w <= window.innerWidth - EDGE;
      const below = at.bottom + GAP;
      const above = at.top - GAP - h;
      const under = below + h <= window.innerHeight - EDGE || above < EDGE ? below : above;
      const left = beside ? at.right + GAP : at.left - EDGE;
      const top = beside ? at.top - EDGE : under;
      el.style.left = `${Math.max(EDGE, Math.min(left, window.innerWidth - w - EDGE))}px`;
      el.style.top = `${Math.max(EDGE, Math.min(top, window.innerHeight - h - EDGE))}px`;
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [open, text]);

  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // No clipboard access: leave it selected, for the copy key.
      const list = card.current?.querySelector(".issue-list");
      if (list) window.getSelection()?.selectAllChildren(list);
      show(true);
    }
  };

  return (
    <>
      <button
        ref={mark}
        type="button"
        className={`issue-mark ${className}`}
        aria-label={label}
        aria-expanded={open}
        // Touch has no hover: its tap is the click below.
        onPointerEnter={(e) => e.pointerType !== "touch" && enter()}
        onPointerLeave={leave}
        onClick={(e) => {
          e.stopPropagation(); // the row it's in has a click of its own
          if (pinned) return close();
          show(true);
          // From the keyboard, go on into the card (once it's there).
          if (e.detail === 0) requestAnimationFrame(() => card.current?.focus());
        }}
        onDoubleClick={(e) => e.stopPropagation()}
        onKeyDown={ownKeys}
      >
        {children}
      </button>
      {open &&
        createPortal(
          <div
            ref={card}
            className={`issue-card issue-card--${tone}`}
            role="group"
            aria-label={tone === "warn" ? "Warning" : "Error"}
            tabIndex={-1}
            onPointerEnter={enter}
            onPointerLeave={leave}
            onPointerDown={(e) => {
              if ((e.target as Element).closest("button")) return;
              show(true);
              selectOnlyInCard();
            }}
            onKeyDown={ownKeys}
            // A portal's events still bubble through React to the mark's row.
            onClick={(e) => e.stopPropagation()}
            onDoubleClick={(e) => e.stopPropagation()}
          >
            <ul className="issue-list">
              {issues.map((i) => (
                <li key={i.key}>
                  <div className="issue-title">
                    {i.onShow ? (
                      <button
                        type="button"
                        className="issue-show"
                        title="Show in the timeline"
                        onClick={() => {
                          close();
                          i.onShow!();
                        }}
                      >
                        {i.title}
                      </button>
                    ) : (
                      <span>{i.title}</span>
                    )}
                    {i.kind && <span className="issue-kind">{i.kind}</span>}
                  </div>
                  <div className="issue-message">{i.message}</div>
                </li>
              ))}
            </ul>
            <div className="issue-actions">
              <button type="button" className="text-btn issue-copy" onClick={() => void copy()}>
                {copied ? "Copied" : issues.length > 1 ? "Copy all" : "Copy"}
              </button>
              {pinned && (
                <button type="button" className="row-icon issue-close" title="Close (Esc)" onClick={close}>
                  ✕
                </button>
              )}
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}
