// The top bar's ☰ menu: what belongs to the app rather than to the document,
// and is looked for rather than glanced at. Settings, the shortcut hints, the
// issue form and the source. Anything that shows state or that a newcomer
// needs to discover (sync, agents, the status) stays on the bar itself.
import { useEffect, useRef, useState } from "react";
import { REPO_URL } from "../lib/repo";
import { shortcutHint } from "../settings/shortcuts";
import "./AppMenu.css";

interface Props {
  showShortcuts: boolean;
  onToggleShortcuts: () => void;
  onSettings: () => void;
  onReport: () => void;
}

export function AppMenu({ showShortcuts, onToggleShortcuts, onSettings, onReport }: Props) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    // Captured, so Escape closes only the menu and not the sketch or dialog
    // the app's own handler would back out of.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopImmediatePropagation();
      setOpen(false);
      buttonRef.current?.focus();
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [open]);

  const pick = (action: () => void) => () => {
    setOpen(false);
    action();
  };

  return (
    <div className="app-menu" ref={rootRef}>
      <button
        ref={buttonRef}
        type="button"
        className={"tool-btn app-menu-btn" + (open ? " active" : "")}
        title="Menu: settings, keyboard shortcuts, report an issue"
        aria-label="Menu"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
          <path d="M2.5 4h11M2.5 8h11M2.5 12h11" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
        </svg>
      </button>
      {open && (
        <div className="mt-menu app-menu-list">
          <button type="button" className="settings-btn" onClick={pick(onSettings)}>
            <span className="app-menu-icon app-menu-gear" aria-hidden>
              ⚙
            </span>
            Settings
          </button>
          <button
            type="button"
            className="shortcuts-btn"
            aria-pressed={showShortcuts}
            title="Show each tool's key on its button"
            onClick={pick(onToggleShortcuts)}
          >
            <span className="app-menu-icon" aria-hidden>
              {showShortcuts ? (
                "✓"
              ) : (
                <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeLinecap="round">
                  <rect x="1.5" y="4" width="13" height="8.5" rx="1.5" strokeWidth="1.2" />
                  <path d="M4.2 6.8h.1M6.7 6.8h.1M9.2 6.8h.1M11.7 6.8h.1M5.5 9.8h5" strokeWidth="1.3" />
                </svg>
              )}
            </span>
            Show keyboard shortcuts
            <span className="tb-row-kbd">{shortcutHint("app.toggleHints")}</span>
          </button>
          <div className="mt-menu-rule" />
          <button type="button" className="report-btn" onClick={pick(onReport)}>
            <span className="app-menu-icon" aria-hidden>
              {/* Drawn rather than an emoji (🐞 comes through in full colour),
              with short legs: an outlined body with long ones reads as a
              sunburst at 14px, not a bug. */}
              <svg viewBox="0 0 16 16" width="14" height="14">
                <g stroke="currentColor" strokeWidth="1.15" strokeLinecap="round" fill="none">
                  <path d="M6.8 3.3 5.8 2.2M9.2 3.3l1 -1.1" />
                  <path d="M4.6 7.8 3 7.1M4.4 10.2H2.7M5 12.4 3.7 13.3M11.4 7.8 13 7.1M11.6 10.2h1.7M11 12.4l1.3.9" />
                </g>
                <circle cx="8" cy="4.5" r="1.6" fill="currentColor" />
                <rect x="4.5" y="5.8" width="7" height="7.6" rx="3.5" fill="currentColor" />
              </svg>
            </span>
            Report an issue
          </button>
          {/* An <a>, so it opens in a tab the usual ways and the browser can show
          where it goes. The official octicon path; the mark is GitHub's
          trademark, used here to link to GitHub, as their guidelines allow. */}
          <a className="repo-btn" href={REPO_URL} target="_blank" rel="noreferrer" onClick={() => setOpen(false)}>
            <span className="app-menu-icon" aria-hidden>
              <svg viewBox="0 0 16 16" width="14" height="14" fill="currentColor">
                <path d="M6.766 11.328c-2.063-.25-3.516-1.734-3.516-3.656 0-.781.281-1.625.75-2.188-.203-.515-.172-1.609.063-2.062.625-.078 1.468.25 1.968.703.594-.187 1.219-.281 1.985-.281.765 0 1.39.094 1.953.265.484-.437 1.344-.765 1.969-.687.218.422.25 1.515.046 2.047.5.593.766 1.39.766 2.203 0 1.922-1.453 3.375-3.547 3.64.531.344.89 1.094.89 1.954v1.625c0 .468.391.734.86.547C13.781 14.359 16 11.53 16 8.03 16 3.61 12.406 0 7.984 0 3.563 0 0 3.61 0 8.031a7.88 7.88 0 0 0 5.172 7.422c.422.156.828-.125.828-.547v-1.25c-.219.094-.5.156-.75.156-1.031 0-1.64-.562-2.078-1.609-.172-.422-.36-.672-.719-.719-.187-.015-.25-.093-.25-.187 0-.188.313-.328.625-.328.453 0 .844.281 1.25.86.313.452.64.655 1.031.655s.641-.14 1-.5c.266-.265.47-.5.657-.656" />
              </svg>
            </span>
            Source on GitHub
            <span className="app-menu-out" aria-hidden>
              ↗
            </span>
          </a>
        </div>
      )}
    </div>
  );
}
