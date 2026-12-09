// Moving a placed instance with the transform gizmo: translate along the world
// axes, or rotate about a world axis through its centre. The gizmo is the same
// one a part's Transform uses; this is its panel. A mated instance moves only
// along what its mate leaves free (a hinge about its axis, a slider along it).
//
// Like a part's Transform panel, it reads out the numbers live while the gizmo
// is dragged and takes typed ones: how far the part has moved since it was
// selected, or, for a part one mate positions, that mate's own values. Done
// keeps the move; Cancel (or Esc) puts back what this session moved.
import { useEffect, useRef, useState } from "react";
import { DraggableDialog } from "../ui/DraggableDialog";
import type { MateType } from "./types";
import { ExprInput } from "../ui/ExprInput";
import { MateIcon } from "./MateIcon";

/** A mate the part takes part in, as the panel lists it. */
export interface MoveMateRow {
  id: string;
  name: string;
  type: MateType;
  /** The part on the mate's other end. */
  other: string;
  /** Why the solver couldn't apply it, if it couldn't. */
  problem?: string;
  /** Left out for now: it doesn't hold the part. */
  suppressed: boolean;
}

/** One number in the panel: shown live, typed to set. */
export interface MoveField {
  key: string;
  label: string;
  /** The current value, already formatted (live while dragging). */
  value: string;
  /** A typed value, on Enter or leaving the field. */
  onCommit: (text: string) => void;
}

export type MoveMode = "translate" | "rotate";
export type WorldAxis = "x" | "y" | "z";

interface Props {
  name: string;
  grounded: boolean;
  mode: MoveMode;
  axis: WorldAxis;
  /** The mate that positions it, if one does. */
  mate: { name: string; type: MateType } | null;
  canTranslate: boolean;
  canRotate: boolean;
  /** Why the last drag couldn't be applied. */
  message: string | null;
  fields: MoveField[];
  onMode: (mode: MoveMode) => void;
  onAxis: (axis: WorldAxis) => void;
  onUnground: () => void;
  /** Keep what this session moved, and close. */
  onDone: () => void;
  /** Put back what this session moved, and close. */
  onCancel: () => void;
  /** The part document it comes from, by name, once known. */
  sourceName: string | null;
  /** Open that document (with a way back to this assembly). */
  onOpenPart: () => void;
  /** A share link's viewer: the panel only shows where the part is and what
   *  holds it, so the controls that move it (or edit a mate) are left out, and
   *  opening the part is only to look at it. */
  viewOnly?: boolean;
  /** The mates this part takes part in. */
  mates: MoveMateRow[];
  /** The pointer is over one of them (null: it left): the side panel scrolls
   *  to its row and its connectors show. */
  onHoverMate: (id: string | null) => void;
  /** Open one of them for editing. */
  onEditMate: (id: string) => void;
}

export function MoveDialog(p: Props) {
  return (
    <DraggableDialog
      className="feature-dialog asm-move"
      // Top left of the view, like the Mate dialog: clear of the middle, where
      // the gizmo and the part are.
      style={{ left: 16, top: 72 }}
    >
      <div className="asm-move-head">
        <div className="ed-title" data-drag-handle>
          {p.name}
        </div>
        <button
          type="button"
          className="text-btn asm-move-open"
          // Still works in a share link's viewer: it only opens another document.
          data-view-control
          title={
            p.viewOnly
              ? `Open ${p.sourceName ?? "its part document"} to view it (as double-clicking its row does)`
              : `Open ${p.sourceName ?? "its part document"} to edit the part, keeping any move made here (as double-clicking its row does)`
          }
          onClick={p.onOpenPart}
          // A viewer has only what the link shared: no source, nothing to open.
          disabled={p.viewOnly && !p.sourceName}
        >
          Open part ↗
        </button>
      </div>
      <MateList mates={p.mates} onHover={p.onHoverMate} onEdit={p.onEditMate} viewOnly={p.viewOnly} />
      {p.grounded ? (
        <>
          <p className="ed-hint">Grounded: it stays where it is.</p>
          {!p.viewOnly && (
            <button className="text-btn" onClick={p.onUnground}>
              Unground to move it
            </button>
          )}
        </>
      ) : p.mate?.type === "fastened" ? (
        <p className="ed-hint">Fastened by {p.mate.name}: it moves with the part it's fastened to.</p>
      ) : (
        <>
          {!p.viewOnly && p.canTranslate && p.canRotate && (
            <div className="ed-modes">
              <button className={p.mode === "translate" ? "active" : ""} onClick={() => p.onMode("translate")}>
                Move
              </button>
              <button className={p.mode === "rotate" ? "active" : ""} onClick={() => p.onMode("rotate")}>
                Rotate
              </button>
            </div>
          )}
          {!p.viewOnly && p.mode === "rotate" && (!p.mate || p.mate.type === "ball") && (
            <>
              <div className="bool-group-label">About</div>
              <div className="ed-modes">
                {(["x", "y", "z"] as const).map((a) => (
                  <button key={a} className={p.axis === a ? "active" : ""} onClick={() => p.onAxis(a)}>
                    {a.toUpperCase()}
                  </button>
                ))}
              </div>
            </>
          )}
          {p.fields.map((f) => (
            <NumField key={f.key} field={f} />
          ))}
          {!p.viewOnly && (
            <p className="ed-hint">
              Drag the gizmo to {p.mate ? `move it along ${p.mate.name}` : p.mode === "rotate" ? "turn it" : "move it"},
              or type exact values.
            </p>
          )}
          {p.message && <p className="ed-warning">{p.message}</p>}
          <div className="ed-actions">
            <button className="ed-primary" onClick={p.onDone}>
              Done
            </button>
            <button onClick={p.onCancel}>Cancel</button>
          </div>
        </>
      )}
    </DraggableDialog>
  );
}

/** The part's mates, small, under its name. Hovering one jumps the side panel's
 *  Mates list to it; clicking opens it. */
function MateList({
  mates,
  onHover,
  onEdit,
  viewOnly,
}: {
  mates: MoveMateRow[];
  onHover: (id: string | null) => void;
  onEdit: (id: string) => void;
  viewOnly?: boolean;
}) {
  // The row under the pointer, if any. It must be let go when the panel closes
  // (Done, Esc, another part) or when the row itself goes (its mate deleted):
  // no mouseleave comes then, and the mate would stay highlighted.
  const hovered = useRef<string | null>(null);
  const hover = (id: string | null) => {
    hovered.current = id;
    onHover(id);
  };
  const ids = mates.map((m) => m.id).join(" ");
  useEffect(() => {
    if (hovered.current && !mates.some((m) => m.id === hovered.current)) hover(null);
    // Only when the list's mates change; hover is a fresh closure every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ids]);
  useEffect(
    () => () => {
      if (hovered.current) onHover(null);
    },
    // Only on unmount: onHover is a fresh closure every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );
  if (mates.length === 0) return null;
  return (
    <ul className="asm-move-mates" aria-label="Mates">
      {mates.map((m) => (
        <li
          key={m.id}
          className={[m.problem && "bad", m.suppressed && "suppressed"].filter(Boolean).join(" ") || undefined}
          title={
            m.problem
              ? `⚠ ${m.problem}`
              : `${m.name}${m.suppressed ? " (suppressed)" : ""}${viewOnly ? "" : ": click to edit"}`
          }
          onMouseEnter={() => hover(m.id)}
          onMouseLeave={() => hover(null)}
          onClick={() => {
            hover(null);
            onEdit(m.id);
          }}
        >
          <span className="asm-mate-icon">
            <MateIcon type={m.type} size={12} />
          </span>
          <span>
            {m.problem ? "⚠ " : ""}
            {m.name} · {m.other}
            {m.suppressed ? " · suppressed" : ""}
          </span>
        </li>
      ))}
    </ul>
  );
}

/** Shows the live value until it's being typed in; Enter or leaving commits,
 *  Escape puts it back. */
function NumField({ field }: { field: MoveField }) {
  const [draft, setDraft] = useState<string | null>(null);
  const cancelled = useRef(false);
  const commit = () => {
    if (!cancelled.current && draft !== null && draft.trim() && draft !== field.value) field.onCommit(draft);
    cancelled.current = false;
    setDraft(null);
  };
  return (
    <label className="ed-field">
      <span>{field.label}</span>
      <ExprInput
        value={draft ?? field.value}
        onFocus={(e) => {
          setDraft(field.value);
          e.target.select();
        }}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") (e.target as HTMLInputElement).blur();
          else if (e.key === "Escape") {
            cancelled.current = true;
            (e.target as HTMLInputElement).blur();
          }
          e.stopPropagation();
        }}
      />
    </label>
  );
}
