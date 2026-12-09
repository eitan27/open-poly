// The top bar's line for a copy of a share link (useShareUpdate.ts): where it
// stands against its original — up to date, an update available, the owner
// stopped sharing — like a fork's "behind upstream". Its menu reviews an
// update, asks now, opens the original, or stops following it.
import { useEffect, useRef, useState } from "react";
import type { ForkStatus as Fork } from "./useShareUpdate";
import { versionDate } from "./update";
import "./share.css";

interface Props {
  fork: Fork;
  onReview: () => void;
  onCheck: () => void;
  onStop: () => Promise<void>;
}

function summary(fork: Fork): { text: string; tone?: "accent" | "muted" } {
  switch (fork.state.kind) {
    case "checking":
      return { text: "" };
    case "current":
      return { text: "Up to date" };
    case "available":
      return { text: "Update available", tone: "accent" };
    case "skipped":
      return { text: "Update skipped" };
    case "gone":
      return { text: fork.state.disabled ? "Link disabled" : "No longer shared", tone: "muted" };
    case "unknown":
      return { text: "" };
  }
}

const ForkIcon = () => (
  <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
    <g fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round">
      <circle cx="4.5" cy="3.5" r="1.6" />
      <circle cx="11.5" cy="3.5" r="1.6" />
      <circle cx="8" cy="12.5" r="1.6" />
      <path d="M4.5 5.1v1.4c0 1.5 1.2 2.5 2.6 2.5h1.8c1.4 0 2.6-1 2.6-2.5V5.1M8 9v1.9" />
    </g>
  </svg>
);

export function ForkStatusLine({ fork, onReview, onCheck, onStop }: Props) {
  const [open, setOpen] = useState(false);
  const [confirmStop, setConfirmStop] = useState(false);
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);
  useEffect(() => {
    if (!open) setConfirmStop(false);
  }, [open]);

  const { text, tone } = summary(fork);
  const s = fork.state;
  return (
    <div className="fork-status" ref={ref}>
      <button
        type="button"
        className={`fork-status-btn${tone ? ` fork-status--${tone}` : ""}`}
        aria-expanded={open}
        aria-haspopup="dialog"
        title="This is your copy of a shared document. It can take in the owner's updates."
        onClick={() => setOpen((o) => !o)}
      >
        <ForkIcon />
        <span>Copy of a shared document</span>
        {text && <span className="fork-status-state">· {text}</span>}
      </button>
      {open && (
        <div className="fork-menu" role="dialog" aria-label="Copy of a shared document">
          <p className="fork-menu-text">
            “{fork.name}” is your copy of a shared document, at the owner's version of {versionDate(fork.heldAt)}. Your
            changes are yours; the owner's later versions can be merged in.
          </p>
          <p className="fork-menu-state">
            {s.kind === "checking" && (
              <>
                <span className="status-spinner" aria-hidden /> Checking for a newer version…
              </>
            )}
            {s.kind === "current" && "You have the owner's latest version."}
            {s.kind === "available" && `The owner shared a new version on ${versionDate(s.sharedAt)}.`}
            {s.kind === "skipped" &&
              `You skipped the owner's version of ${versionDate(s.sharedAt)}. A newer one will be offered.`}
            {s.kind === "gone" &&
              (s.disabled
                ? "Open Poly has disabled the original's link, so no more versions will come."
                : "The owner has stopped sharing it, so no more versions will come.")}
            {s.kind === "unknown" && `Couldn't check for a newer version. ${s.message}`}
          </p>
          {confirmStop ? (
            <div className="fork-menu-confirm">
              <p className="share-warn">
                Stop following the original? Your copy stays exactly as it is, but it won't be offered the owner's
                updates any more, on any of your devices.
              </p>
              <div className="fork-menu-actions">
                <button className="text-btn" onClick={() => setConfirmStop(false)} disabled={busy}>
                  Cancel
                </button>
                <button
                  className="text-btn docs-delete-confirm"
                  disabled={busy}
                  onClick={async () => {
                    setBusy(true);
                    try {
                      await onStop();
                      setOpen(false);
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  Stop following
                </button>
              </div>
            </div>
          ) : (
            <div className="fork-menu-actions">
              {(s.kind === "available" || s.kind === "skipped") && (
                <button
                  className="text-btn drive-primary"
                  onClick={() => {
                    setOpen(false);
                    onReview();
                  }}
                >
                  {s.kind === "available" ? "Review update" : "Review it anyway"}
                </button>
              )}
              {(s.kind === "current" || s.kind === "unknown") && (
                <button className="text-btn" onClick={onCheck}>
                  Check now
                </button>
              )}
              {s.kind !== "gone" && (
                <a
                  className="text-btn"
                  href={`/view/${encodeURIComponent(fork.shareId)}`}
                  target="_blank"
                  rel="noreferrer"
                >
                  Open the original
                </a>
              )}
              <button className="text-btn" onClick={() => setConfirmStop(true)}>
                Stop following…
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
