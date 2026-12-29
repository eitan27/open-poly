// Creating or editing a path (usePaths.ts): the points it goes through, picked
// in the view one after another, and whether it closes. Each point opens to
// how the path goes through it, and what the stretch after it follows.
import { DraggableDialog } from "../ui/DraggableDialog";
import { ExprInput } from "../ui/ExprInput";
import { PickButton } from "../ui/PickSlot";
import type { Anchor } from "./frames";
import { PickMenu } from "./PickMenu";
import { formatValue } from "./solve";
import type { PathCurveRef } from "./types";

type Heading = "along" | "reverse" | "smooth";

export interface PathPointView {
  /** "Frame · face". */
  label: string;
  selected: boolean;
  /** The next click in the view moves it. */
  repicking: boolean;
  heading: Heading;
  canHead: boolean;
  anchors: Anchor[];
  anchor: Anchor;
  offset: Partial<Record<"x" | "y" | "z", string>>;
  tension: string;
  /** The stretch to the next point, when both are on one part. */
  curve: {
    /** What it follows, or null for a smooth curve of its own. */
    label: string | null;
    choices: { label: string; ref: PathCurveRef }[];
    picking: boolean;
    onChoose: (ref: PathCurveRef | undefined) => void;
    onPickEdge: () => void;
  } | null;
  onSelect: () => void;
  onRepick: () => void;
  onHeading: (h: Heading) => void;
  onAnchor: (a: Anchor) => void;
  onOffset: (axis: "x" | "y" | "z", text: string) => void;
  onTension: (text: string) => void;
  onMove: (by: -1 | 1) => void;
  onRemove: () => void;
}

export interface PathDialogProps {
  editing: boolean;
  name: string;
  onName: (name: string) => void;
  points: PathPointView[];
  /** Clicks in the view add points. */
  adding: boolean;
  onAdd: () => void;
  closed: boolean;
  onClosed: (closed: boolean) => void;
  length: number | null;
  message: string | null;
  canConfirm: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

const HEADINGS: { heading: Heading; label: string; title: string }[] = [
  { heading: "along", label: "Along", title: "Go through it the way its arrow points: out of a face, along an axis" },
  { heading: "reverse", label: "Reverse", title: "Go through it the other way" },
  { heading: "smooth", label: "Smooth", title: "Take the direction from the points either side" },
];
const ANCHOR_LABELS: Record<Anchor, string> = { center: "Middle", start: "Start", end: "End" };

export function PathDialog(p: PathDialogProps) {
  const keys = (e: React.KeyboardEvent) => {
    if (e.key === "Enter" && p.canConfirm) p.onConfirm();
  };
  return (
    <DraggableDialog className="feature-dialog asm-mate asm-path" style={{ left: 16, top: 72 }}>
      <div className="ed-title" data-drag-handle>
        {p.editing ? "Edit path" : "Path"}
      </div>
      <label className="ed-field">
        <span>Name</span>
        <input type="text" value={p.name} onChange={(e) => p.onName(e.target.value)} onKeyDown={keys} />
      </label>
      {p.points.length > 0 && (
        <ol className="asm-path-points">
          {p.points.map((w, i) => (
            <li key={i} className={w.selected ? "selected" : ""}>
              <div className="asm-path-point">
                <button
                  type="button"
                  className="asm-path-point-name"
                  aria-expanded={w.selected}
                  title={w.selected ? "Hide its settings" : "Show its settings"}
                  onClick={w.onSelect}
                >
                  <span className="asm-path-number">{i + 1}</span>
                  <span className="asm-path-label">{w.label}</span>
                </button>
                <button type="button" className="bool-operand-x" title="Remove this point" onClick={w.onRemove}>
                  ✕
                </button>
              </div>
              {w.selected && <PointSettings w={w} first={i === 0} last={i === p.points.length - 1} onKeyDown={keys} />}
            </li>
          ))}
        </ol>
      )}
      <PickButton
        noun={
          p.points.length === 0
            ? "a face, axis, edge or vertex to start from"
            : p.points.length === 1
              ? "the next point"
              : "more points"
        }
        armed={p.adding}
        wide
        onClick={p.onAdd}
      />
      <label className="ed-field ed-flip" title="Come back round to the first point">
        <span>Closed</span>
        <input type="checkbox" checked={p.closed} onChange={(e) => p.onClosed(e.target.checked)} />
      </label>
      {p.length !== null && <p className="ed-hint asm-path-length">Length {formatValue(p.length, true)} mm</p>}
      {p.message && <p className="ed-warning">{p.message}</p>}
      <div className="ed-actions">
        <button className="ed-primary" onClick={p.onConfirm} disabled={!p.canConfirm}>
          {p.editing ? "Done" : "Create"}
        </button>
        <button onClick={p.onCancel}>Cancel</button>
      </div>
    </DraggableDialog>
  );
}

function PointSettings({
  w,
  first,
  last,
  onKeyDown,
}: {
  w: PathPointView;
  first: boolean;
  last: boolean;
  onKeyDown: (e: React.KeyboardEvent) => void;
}) {
  return (
    <div className="asm-path-settings">
      {w.canHead && (
        <div className="ed-modes">
          {HEADINGS.map((h) => (
            <button
              key={h.heading}
              className={w.heading === h.heading ? "active" : ""}
              title={h.title}
              onClick={() => w.onHeading(h.heading)}
            >
              {h.label}
            </button>
          ))}
        </div>
      )}
      {w.anchors.length > 1 && (
        <div className="ed-modes">
          {w.anchors.map((a) => (
            <button key={a} className={w.anchor === a ? "active" : ""} onClick={() => w.onAnchor(a)}>
              {ANCHOR_LABELS[a]}
            </button>
          ))}
        </div>
      )}
      <div className="asm-mate-limits" title="Moves the point within its own frame (mm). Leave blank for none">
        <span>Offset</span>
        {(["x", "y", "z"] as const).map((k) => (
          <ExprInput
            key={k}
            aria-label={`Offset ${k.toUpperCase()}`}
            placeholder={k.toUpperCase()}
            value={w.offset[k] ?? ""}
            onFocus={(e) => e.target.select()}
            onChange={(e) => w.onOffset(k, e.target.value)}
            onKeyDown={onKeyDown}
          />
        ))}
      </div>
      <div
        className="asm-mate-limits"
        title="How far the path holds its direction here before bending away: 1 as usual, more for a longer straight, 0 for none"
      >
        <span>Tension</span>
        <ExprInput
          aria-label="Tension"
          placeholder="1"
          value={w.tension}
          onFocus={(e) => e.target.select()}
          onChange={(e) => w.onTension(e.target.value)}
          onKeyDown={onKeyDown}
        />
      </div>
      {w.curve && (
        <div className="asm-path-curve">
          <span>To the next point</span>
          {w.curve.picking ? (
            <PickButton noun="an edge to follow" armed wide />
          ) : (
            <PickMenu
              className="asm-path-follow"
              title="A curve of its own, or one of the part's: a sketch line, arc or spline, or a run of edges"
              button={<span className="asm-mate-type-name">{w.curve.label ?? "Smooth curve"}</span>}
              items={[
                {
                  id: "none",
                  content: "Smooth curve",
                  active: w.curve.label === null,
                  onPick: () => w.curve!.onChoose(undefined),
                },
                ...w.curve.choices.map((c, i) => ({
                  id: `c${i}`,
                  content: `Follow ${c.label}`,
                  active: w.curve!.label === c.label,
                  onPick: () => w.curve!.onChoose(c.ref),
                })),
                { id: "edge", content: "Follow an edge…", onPick: () => w.curve!.onPickEdge() },
              ]}
            />
          )}
        </div>
      )}
      <div className="ed-modes">
        <button className={w.repicking ? "active" : ""} title="Put this point somewhere else" onClick={w.onRepick}>
          Re-pick
        </button>
        <button disabled={first} title="Earlier along the path" onClick={() => w.onMove(-1)}>
          Move up
        </button>
        <button disabled={last} title="Later along the path" onClick={() => w.onMove(1)}>
          Move down
        </button>
      </div>
    </div>
  );
}
