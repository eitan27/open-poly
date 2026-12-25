// What a red "!" or amber "⚠" means, in a card you can move the pointer into.
//
// A native tooltip took a second to appear, went away on the first movement
// and couldn't be selected or touched. This opens at once on hover and:
//
//  - stays while the pointer is on the mark (or its whole row) or on the card, with a moment's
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
import { CopyIcon } from "./icons";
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
  /** The mark's name for screen readers, where its content isn't words; the
   *  message follows it. */
  label?: string;
  /** Wait this long before opening: marks in a list, where the pointer passes
   *  over several on its way elsewhere. */
  delay?: number;
  /** A selector for the row the mark is in: hovering anywhere on the row opens
   *  the card, which then sits clear of the row and its buttons. A click on the
   *  row stays the row's own; only the mark pins. */
  row?: string;
}

export function IssueMark({ issues, tone = "error", className, children, label, delay = 0, row }: Props) {
  const [open, setOpen] = useState(false);
  const [pinned, setPinned] = useState(false);
  const mark = useRef<HTMLButtonElement>(null);
  const card = useRef<HTMLDivElement>(null);
  const timer = useRef(0);
  /** What hovering is about, and the card is placed by: the row, or the mark. */
  const zone = useCallback(() => (row && mark.current?.closest(row)) || mark.current, [row]);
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

  // Every render, for `enter` and `leave` as they are now. Native events for
  // the row and the card both: React's onPointerEnter runs before the row's
  // pointerleave, which would then start the timer the card had just stopped.
  useEffect(() => {
    const el = zone() as HTMLElement | null;
    if (!el) return;
    // Touch has no hover: its tap is the mark's click. A button held down is a
    // drag passing over (the rollback bar, a selection).
    const over = (e: PointerEvent) => e.pointerType !== "touch" && !e.buttons && enter();
    el.addEventListener("pointerenter", over);
    el.addEventListener("pointerleave", leave);
    // A double click opens the row's dialog, which the card would cover.
    el.addEventListener("dblclick", close);
    const box = card.current;
    box?.addEventListener("pointerenter", enter);
    box?.addEventListener("pointerleave", leave);
    return () => {
      el.removeEventListener("pointerenter", over);
      el.removeEventListener("pointerleave", leave);
      el.removeEventListener("dblclick", close);
      box?.removeEventListener("pointerenter", enter);
      box?.removeEventListener("pointerleave", leave);
    };
  });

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
      t instanceof Node && (!!card.current?.contains(t) || !!zone()?.contains(t));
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
  }, [open, pinned, close, zone]);

  // Beside the row, level with it, so its buttons and the rows below stay in
  // reach. Where there's no room (the top bar's chip, a phone) under it, or
  // over it; always on screen.
  const text = issuesText(issues);
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const el = card.current;
      const at = zone()?.getBoundingClientRect();
      if (!el || !at) return;
      const { offsetWidth: w, offsetHeight: h } = el;
      const beside = at.right + GAP + w <= window.innerWidth - EDGE;
      const below = at.bottom + GAP;
      const above = at.top - GAP - h;
      const under = below + h <= window.innerHeight - EDGE || above < EDGE ? below : above;
      const left = beside ? at.right + GAP : at.left - EDGE;
      const top = beside ? at.top : under;
      el.style.left = `${Math.max(EDGE, Math.min(left, window.innerWidth - w - EDGE))}px`;
      el.style.top = `${Math.max(EDGE, Math.min(top, window.innerHeight - h - EDGE))}px`;
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [open, text, zone]);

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

  const titleOf = (i: Issue) => (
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
  );

  return (
    <>
      <button
        ref={mark}
        type="button"
        className={`issue-mark ${className}`}
        aria-label={label && `${label}: ${issues[0]?.message}`}
        aria-expanded={open}
        // For an error that appeared with the pointer already on the row.
        onPointerEnter={(e) => e.pointerType !== "touch" && !e.buttons && enter()}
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
            <div className="issue-head">
              {issues.length === 1 ? (
                titleOf(issues[0])
              ) : (
                <div className="issue-title">
                  {issues.length} {tone === "warn" ? "warnings" : "errors"}
                </div>
              )}
              {/* Icons, out of the way: the card is for reading. */}
              <button
                type="button"
                className={"row-icon issue-copy" + (copied ? " copied" : "")}
                title={copied ? "Copied" : issues.length > 1 ? "Copy all" : "Copy"}
                aria-label={copied ? "Copied" : issues.length > 1 ? "Copy all" : "Copy"}
                onClick={() => void copy()}
              >
                {copied ? "✓" : <CopyIcon />}
              </button>
              <button
                type="button"
                className="row-icon issue-close"
                title="Close (Esc)"
                aria-label="Close"
                onClick={close}
              >
                ✕
              </button>
            </div>
            <ul className="issue-list">
              {issues.map((i) => (
                <li key={i.key}>
                  {issues.length > 1 && titleOf(i)}
                  <div className="issue-message">{i.message}</div>
                </li>
              ))}
            </ul>
          </div>,
          document.body,
        )}
    </>
  );
}
