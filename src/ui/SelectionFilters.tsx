import { useEffect, useRef, useState } from "react";
import type { SelectionFilter } from "../selection/types";

const KINDS = ["body", "face", "edge", "vertex"] as const;

/**
 * Selection-filter chips (what a click can pick), bottom-left of the viewport.
 *
 * On a wide screen the chips are always shown. On a phone they took a whole row
 * of the bottom dock for something rarely changed, so there they collapse behind
 * a small funnel button that opens them as a popover (CSS decides which form
 * shows — see `.sel-filters` in PickSlot.css). The button is highlighted and
 * shows a count while any kind is filtered out, so a hidden filter can't
 * silently explain "why can't I click that edge".
 */
export function SelectionFilters({
  filter,
  onChange,
}: {
  filter: SelectionFilter;
  onChange: (next: SelectionFilter) => void;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const onCount = KINDS.filter((k) => filter[k]).length;
  const filtered = onCount < KINDS.length;

  // A tap anywhere outside closes the popover (the canvas included).
  useEffect(() => {
    if (!open) return;
    const close = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", close, true);
    return () => document.removeEventListener("pointerdown", close, true);
  }, [open]);

  return (
    <div
      ref={rootRef}
      className={"sel-filters" + (open ? " open" : "")}
      title="Selection filters — what a click can pick"
    >
      <span className="sel-filters-label">Selection filters</span>
      <div className="sel-filters-row">
        {KINDS.map((k) => (
          <button
            key={k}
            className={filter[k] ? "active" : ""}
            onClick={() => onChange({ ...filter, [k]: !filter[k] })}
          >
            {k}
          </button>
        ))}
      </div>
      <button
        className={"sel-filters-toggle" + (filtered ? " filtered" : "") + (open ? " open" : "")}
        aria-label={filtered ? `Selection filters: ${onCount} of ${KINDS.length} on` : "Selection filters"}
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        <svg
          viewBox="0 0 24 24"
          width="16"
          height="16"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M3 5h18l-7 8v6l-4 2v-8Z" />
        </svg>
        {filtered && (
          <span className="sel-filters-count">
            {onCount}/{KINDS.length}
          </span>
        )}
      </button>
    </div>
  );
}
