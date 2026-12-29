// Creating or editing a mate: its type, the two connectors (a face or edge of
// each part, picked in the viewport), how they face each other, and the values
// of whatever the mate leaves free. The assembly previews the mate live while
// this is open.
import { shortcutName } from "../settings/shortcuts";
import { DraggableDialog } from "../ui/DraggableDialog";
import { PickSlot } from "../ui/PickSlot";
import type { Anchor } from "./frames";
import { MateIcon } from "./MateIcon";
import { dofLabel, MATE_TYPES } from "./mateTypes";
import { MATE_DOFS } from "./solve";
import type { Dof, MateType } from "./types";
import { ExprInput } from "../ui/ExprInput";
import { PickMenu } from "./PickMenu";

export interface MateSlotView {
  /** "Bracket <1> · face" once picked, else null. */
  label: string | null;
  /** What the slot still needs, when it's part-filled (a width mate's
   *  second face): replaces its usual prompt. */
  noun?: string;
  armed: boolean;
  /** The anchors the picked entity offers (a cylinder: middle and both ends). */
  anchors: Anchor[];
  anchor: Anchor;
  onArm: () => void;
  onAnchor: (a: Anchor) => void;
  /** The connector moved within its own frame (mm, expressions). */
  offset: Partial<Record<"x" | "y" | "z", string>>;
  onOffset: (axis: "x" | "y" | "z", text: string) => void;
}

export interface MatePathView {
  paths: { id: string; name: string }[];
  id: string | null;
  onPath: (id: string) => void;
  /** Make a new path, then come back. */
  onNew: () => void;
  /** Only move along the path, never turn with it. */
  keep: boolean;
  onKeep: (keep: boolean) => void;
  percent: boolean;
  onPercent: (percent: boolean) => void;
}

export interface MateDialogProps {
  editing: boolean;
  type: MateType;
  onType: (t: MateType) => void;
  /** The two sides; for a path mate, just the part that rides it. */
  slots: MateSlotView[];
  /** A path mate's path, and how the part rides it. */
  path: MatePathView | null;
  flip: boolean;
  onFlip: () => void;
  onTurn: () => void;
  values: Partial<Record<Dof, string>>;
  onValue: (d: Dof, text: string) => void;
  limits: Partial<Record<Dof, { min?: string; max?: string }>>;
  onLimit: (d: Dof, end: "min" | "max", text: string) => void;
  message: string | null;
  canConfirm: boolean;
  onConfirm: () => void;
  onCancel: () => void;
  /** Show the type keys on their buttons (the ? toggle). */
  showShortcuts?: boolean;
  /** Mates made since it opened (by clicking on to the next face): Cancel
   *  then reads Close, as those are kept. */
  made?: number;
}

const ANCHOR_LABELS: Record<Anchor, string> = { center: "Middle", start: "Start", end: "End" };

const selectAll = (e: React.FocusEvent<HTMLInputElement>) => e.target.select();

export function MateDialog(p: MateDialogProps) {
  const dofs = MATE_DOFS[p.type];
  const keys = (e: React.KeyboardEvent) => {
    if (e.key === "Enter" && p.canConfirm) p.onConfirm();
  };
  return (
    <DraggableDialog
      className="feature-dialog asm-mate"
      // Top left of the view, under the toolbar: clear of the middle, where the
      // faces to pick usually are.
      style={{ left: 16, top: 72 }}
    >
      <div className="ed-title" data-drag-handle>
        {p.editing ? "Edit mate" : "Mate"}
        {!!p.made && <span className="asm-mate-made"> · {p.made} made</span>}
      </div>
      <MateTypePicker type={p.type} onType={p.onType} />
      {p.path && <PathPicker path={p.path} />}
      {p.slots.map((s, i) => (
        <div key={i} className="asm-mate-slot">
          <PickSlot
            noun={
              s.noun ??
              (p.type === "width"
                ? `two faces of the ${i === 0 ? "first" : "second"} part`
                : p.path
                  ? "a face, edge or vertex of the part that rides it"
                  : `a face, edge or vertex of the ${i === 0 ? "first" : "second"} part`)
            }
            armed={s.armed}
            value={s.label}
            wide
            onArm={s.onArm}
          />
          {s.label && (
            <div
              className="asm-mate-limits asm-mate-offset"
              title="Moves this side's connector within its own frame. Leave blank for none"
            >
              <span>Offset</span>
              {(["x", "y", "z"] as const).map((k) => (
                <ExprInput
                  key={k}
                  aria-label={`${s.label} offset ${k.toUpperCase()}`}
                  placeholder={k.toUpperCase()}
                  value={s.offset[k] ?? ""}
                  onFocus={selectAll}
                  onChange={(e) => s.onOffset(k, e.target.value)}
                  onKeyDown={keys}
                />
              ))}
            </div>
          )}
          {s.label && s.anchors.length > 1 && (
            <div className="ed-modes">
              {s.anchors.map((a) => (
                <button key={a} className={s.anchor === a ? "active" : ""} onClick={() => s.onAnchor(a)}>
                  {ANCHOR_LABELS[a]}
                </button>
              ))}
            </div>
          )}
        </div>
      ))}
      {p.path ? (
        <>
          <div className="ed-modes">
            <button
              className={p.path.keep ? "" : "active"}
              title="The part turns with the path, as a carriage on a rail does"
              onClick={() => p.path!.onKeep(false)}
            >
              Turn with it
            </button>
            <button
              className={p.path.keep ? "active" : ""}
              title="The part only moves along the path and never turns, for a ball"
              onClick={() => p.path!.onKeep(true)}
            >
              Keep facing
            </button>
          </div>
          <div className="ed-modes">
            {!p.path.keep && (
              <button
                className={p.flip ? "active" : ""}
                title="Face the part the other way along the path"
                onClick={p.onFlip}
              >
                Flip
              </button>
            )}
            <button
              className={p.path.percent ? "" : "active"}
              title="Millimetres from the path's start"
              onClick={() => p.path!.onPercent(false)}
            >
              mm
            </button>
            <button
              className={p.path.percent ? "active" : ""}
              title="Percent of the path's length, which holds if the path gets longer or shorter"
              onClick={() => p.path!.onPercent(true)}
            >
              %
            </button>
          </div>
        </>
      ) : (
        <div className="ed-modes">
          <button
            className={p.flip ? "active" : ""}
            title="Face the second part the other way along the axis"
            onClick={p.onFlip}
          >
            Flip
          </button>
          <button title="Turn the second part a quarter turn about the axis" onClick={p.onTurn}>
            Rotate 90°
          </button>
        </div>
      )}
      {dofs.map((d) => (
        <div key={d} className="asm-mate-dof">
          <label className="ed-field">
            <span>{dofLabel(p.type, d, p.path?.percent)}</span>
            <ExprInput
              value={p.values[d] ?? ""}
              placeholder="0"
              onFocus={selectAll}
              onChange={(e) => p.onValue(d, e.target.value)}
              onKeyDown={keys}
            />
          </label>
          {p.type !== "ball" && (
            <div className="asm-mate-limits" title="Leave blank for no limit">
              <span>Limits</span>
              <ExprInput
                aria-label={`${dofLabel(p.type, d, p.path?.percent)} minimum`}
                placeholder="min"
                value={p.limits[d]?.min ?? ""}
                onFocus={selectAll}
                onChange={(e) => p.onLimit(d, "min", e.target.value)}
                onKeyDown={keys}
              />
              <ExprInput
                aria-label={`${dofLabel(p.type, d, p.path?.percent)} maximum`}
                placeholder="max"
                value={p.limits[d]?.max ?? ""}
                onFocus={selectAll}
                onChange={(e) => p.onLimit(d, "max", e.target.value)}
                onKeyDown={keys}
              />
            </div>
          )}
        </div>
      ))}
      {p.message && <p className="ed-warning">{p.message}</p>}
      <div className="ed-actions">
        <button className="ed-primary" onClick={p.onConfirm} disabled={!p.canConfirm}>
          {p.editing ? "Done" : "Create"}
        </button>
        <button onClick={p.onCancel}>{p.made ? "Close" : "Cancel"}</button>
      </div>
    </DraggableDialog>
  );
}

/** The mate's type: one button showing it, opening a menu of them all. The
 *  toolbar has a button per type already, so the dialog needn't show them all.
 *  The type keys still switch while it's open. */
function MateTypePicker({ type, onType }: { type: MateType; onType: (t: MateType) => void }) {
  const current = MATE_TYPES.find((t) => t.type === type)!;
  return (
    <PickMenu
      title={`${current.title}. Change the type (or press its key)`}
      button={
        <>
          <MateIcon type={type} />
          <span className="asm-mate-type-name">{current.label}</span>
        </>
      }
      items={MATE_TYPES.map((t) => ({
        id: t.type,
        title: t.title,
        active: t.type === type,
        content: (
          <>
            <MateIcon type={t.type} />
            <span className="asm-mate-type-name">{t.label}</span>
            <span className="asm-mate-type-key">{shortcutName(t.key)}</span>
          </>
        ),
        onPick: () => onType(t.type),
      }))}
    />
  );
}

/** Which path: the assembly's, or a new one. */
function PathPicker({ path }: { path: MatePathView }) {
  if (!path.paths.length)
    return (
      <button type="button" className="asm-mate-new-path" onClick={path.onNew}>
        ＋ New path
      </button>
    );
  return (
    <PickMenu
      className="asm-mate-path"
      title="The path the part rides"
      button={
        <span className="asm-mate-type-name">{path.paths.find((x) => x.id === path.id)?.name ?? "Select a path"}</span>
      }
      items={[
        ...path.paths.map((x) => ({
          id: x.id,
          active: x.id === path.id,
          content: x.name,
          onPick: () => path.onPath(x.id),
        })),
        { id: "__new", active: false, content: "＋ New path", onPick: path.onNew },
      ]}
    />
  );
}
