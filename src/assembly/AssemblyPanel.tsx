// The side panel of an open assembly, in place of a part's Variables /
// Timeline / Parts: what the assembly places, and how those are joined. Rows
// follow the Parts list's (colour, name, eye, ✕) so the two read alike.
import { useEffect, useRef, useState } from "react";
import { shortcutHint, shortcutName } from "../settings/shortcuts";
import { EyeIcon, GroundIcon, SuppressIcon } from "../ui/icons";
import { IssueMark } from "../ui/IssueCard";
import { MateIcon, MotionIcon, PathIcon, RelationIcon } from "./MateIcon";
import { joinedText, mateValuesText, mateTypeName } from "./mateTypes";
import { animatableDofs } from "./animate";
import type { ResolvedPath } from "./path";
import { RELATION_TYPES } from "./relations";
import { formatValue } from "./solve";
import type { AssemblyExportKind } from "./exportAssembly";
import type { AssemblyDoc, Dof, Instance } from "./types";
import type { SourceState } from "./useAssemblySources";
import "./AssemblyPanel.css";

interface Props {
  assembly: AssemblyDoc;
  sources: ReadonlyMap<string, SourceState>;
  /** Try these failed part documents again (BuildProblems' Try again). */
  onRetrySources: (docIds: string[]) => void;
  selectedIds: ReadonlySet<string>;
  onSelect: (id: string, additive: boolean) => void;
  onRename: (id: string, name: string) => void;
  onToggleGrounded: (id: string) => void;
  onToggleHidden: (id: string) => void;
  onColor: (id: string, color: number) => void;
  onDelete: (id: string) => void;
  /** Ask how many copies of the instance (or of all selected, if it's one). */
  onDuplicate: (id: string) => void;
  /** Open the instance's source document, to edit the part itself. */
  onOpenSource: (docId: string, instanceId: string) => void;
  onInsert: () => void;
  /** Save the assembly as a file (exportAssembly.ts). */
  onExport: (kind: AssemblyExportKind) => void;
  /** Mates the solver couldn't apply, and why. */
  mateProblems: ReadonlyMap<string, string>;
  /** Mates that still work but whose connector was re-found by fingerprint,
   *  and what to check: an amber ⚠ on the row, as on a timeline feature.
   *  Paths' too, by path id. */
  mateWarnings: ReadonlyMap<string, string>;
  /** Each mate's current values (solved), shown in its row. */
  mateValues: ReadonlyMap<string, Partial<Record<Dof, number>>>;
  /** The pointer is over a mate's row (null: it left): its connectors show. */
  onHoverMate: (id: string | null) => void;
  /** The mate hovered anywhere (its row, or the Move panel's list): its row is
   *  highlighted. */
  hoveredMateId: string | null;
  /** The mate hovered in the Move panel's list: its row is scrolled into view,
   *  its section unfolded. */
  revealMateId: string | null;
  /** Instances a mate positions. */
  drivenIds: { has(id: string): boolean };
  editingMateId: string | null;
  onNewMate: () => void;
  onEditMate: (id: string) => void;
  onRenameMate: (id: string, name: string) => void;
  onRemoveMate: (id: string) => void;
  /** Suppress a mate or relation, or bring it back. */
  onToggleSuppressed: (id: string) => void;
  /** Open the Animate dialog on a mate with free DOFs. */
  onAnimateMate: (id: string) => void;
  /** The mate the Animate dialog is open on. */
  animatingMateId: string | null;
  /** Relations that couldn't be applied, and why. */
  relationProblems: ReadonlyMap<string, string>;
  editingRelationId: string | null;
  /** A relation can be made: some mate has a free DOF. */
  /** Why no relation can be made yet, or null if one can. */
  relateBlocker: string | null;
  onNewRelation: () => void;
  onEditRelation: (id: string) => void;
  onRenameRelation: (id: string, name: string) => void;
  onRemoveRelation: (id: string) => void;
  /** Each path's curve, or why it has none. */
  pathCurves: ReadonlyMap<string, ResolvedPath>;
  editingPathId: string | null;
  onNewPath: () => void;
  onEditPath: (id: string) => void;
  onHoverPath: (id: string | null) => void;
  onRenamePath: (id: string, name: string) => void;
  onTogglePath: (id: string) => void;
  onRemovePath: (id: string) => void;
  /** The motion the Motion dialog is open on. */
  openMotionId: string | null;
  onNewMotion: () => void;
  onOpenMotion: (id: string, play?: boolean) => void;
  onRenameMotion: (id: string, name: string) => void;
  onRemoveMotion: (id: string) => void;
  /** Show the shortcut keys on the buttons (the ? toggle). */
  showShortcuts: boolean;
  /** The side panel is showing (it stays mounted while hidden). */
  visible: boolean;
  /** A share link's viewer: rows to look at, hide, open and animate, but no
   *  insert, mate, rename, recolour, ground, suppress or delete. */
  readOnly?: boolean;
}

/** Scroll the row carrying `attr="id"` inside `list` into view, if it isn't.
 *  False when there is no such row (yet). */
function scrollToRow(list: HTMLElement | null, attr: string, id: string): boolean {
  const row = list?.querySelector(`[${attr}="${CSS.escape(id)}"]`);
  row?.scrollIntoView({ block: "nearest" });
  return !!row;
}

/** The folded sections with `s` unfolded (the same set if it wasn't folded). */
function unfolded<T>(closed: ReadonlySet<T>, s: T): ReadonlySet<T> {
  if (!closed.has(s)) return closed;
  const next = new Set(closed);
  next.delete(s);
  return next;
}

const hex = (c: number) => `#${c.toString(16).padStart(6, "0")}`;

/** What's wrong with an instance's source, if anything, in words. */
function instanceProblem(inst: Instance, src: SourceState | undefined): string | null {
  if (!src || src.status === "loading" || src.status === "building") return null;
  if (src.status === "missing") return "Its source document was deleted.";
  if (src.status === "error") return `${src.name}: ${src.message}`;
  if (!src.parts.some((p) => p.partId === inst.source.partId)) return `This part no longer exists in ${src.name}.`;
  return null;
}

/** The part documents that failed to load or build, once each, in the order
 *  their instances are listed, with how many instances each one leaves empty. */
function failedSources(assembly: AssemblyDoc, sources: ReadonlyMap<string, SourceState>) {
  const out = new Map<string, { docId: string; name: string; message: string; instances: number }>();
  for (const inst of assembly.instances) {
    const src = sources.get(inst.source.docId);
    if (src?.status !== "error") continue;
    const row = out.get(inst.source.docId);
    if (row) row.instances++;
    else out.set(inst.source.docId, { docId: inst.source.docId, name: src.name, message: src.message, instances: 1 });
  }
  return [...out.values()];
}

/** One line at the top of Instances when part documents couldn't be built
 *  here (kernel/buildGuard.ts): the rows' own ⚠ is cut short and its full
 *  text only a hover away, which a phone hasn't got. Tap for each document's
 *  reason in full, and to try them again. */
function BuildProblems({
  failed,
  onRetry,
}: {
  failed: ReturnType<typeof failedSources>;
  onRetry: (docIds: string[]) => void;
}) {
  const [open, setOpen] = useState(false);
  if (failed.length === 0) return null;
  const n = failed.length;
  return (
    <div className="asm-problems">
      <button type="button" className="asm-problems-toggle" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <span className={"collapse-caret" + (open ? " open" : "")}>▶</span>⚠{" "}
        {n === 1 ? "1 part document" : `${n} part documents`} couldn't be built on this device
      </button>
      {open && (
        <>
          <ul>
            {failed.map((f) => (
              <li key={f.docId}>
                <strong>{f.name}</strong>
                <span className="asm-problems-count">
                  {f.instances === 1 ? " · 1 instance" : ` · ${f.instances} instances`}
                </span>
                <div>{f.message}</div>
              </li>
            ))}
          </ul>
          <button type="button" className="asm-problems-retry" onClick={() => onRetry(failed.map((f) => f.docId))}>
            Try again
          </button>
        </>
      )}
    </div>
  );
}

type Section = "instances" | "mates" | "relations" | "paths" | "motions";

/** A section heading that folds its list away, as Variables' does. */
function SectionHeading({ open, onToggle, children }: { open: boolean; onToggle: () => void; children: string }) {
  return (
    <button className="params-heading collapsible" aria-expanded={open} onClick={onToggle}>
      <span className={"collapse-caret" + (open ? " open" : "")}>▶</span>
      {children}
    </button>
  );
}

export function AssemblyPanel(p: Props) {
  const { assembly, sources } = p;
  // Which sections are folded away. Adding to one opens it.
  const [closed, setClosed] = useState<ReadonlySet<Section>>(new Set());
  const isOpen = (s: Section) => !closed.has(s);
  const toggle = (s: Section) =>
    setClosed((c) => {
      const next = new Set(c);
      if (!next.delete(s)) next.add(s);
      return next;
    });
  const reveal = (s: Section) => setClosed((c) => unfolded(c, s));
  const instanceRows = useRef<HTMLDivElement>(null);
  const mateRows = useRef<HTMLDivElement>(null);
  // A part picked in the view: bring its row into sight, as a timeline row is
  // when its feature is picked, unfolding Instances if need be. "nearest"
  // leaves a row already in view alone. While the panel is hidden (a phone's
  // closed drawer) this waits until it opens: scrolling a list no one can see
  // does nothing. Only a row actually reached counts as revealed.
  const soleSelected = p.selectedIds.size === 1 ? [...p.selectedIds][0] : null;
  const revealed = useRef<string | null>(null);
  const instancesOpen = isOpen("instances");
  useEffect(() => {
    if (!soleSelected) {
      revealed.current = null;
      return;
    }
    if (!p.visible || revealed.current === soleSelected) return;
    // Folded: unfold, and this runs again once the rows are there.
    if (!instancesOpen) return setClosed((c) => unfolded(c, "instances"));
    if (scrollToRow(instanceRows.current, "data-instance-id", soleSelected)) revealed.current = soleSelected;
  }, [soleSelected, p.visible, instancesOpen]);
  // A mate hovered in the Move panel's list (not one of this list's own rows,
  // which would scroll under the pointer): unfold Mates and scroll to it.
  const revealMate = p.revealMateId;
  const matesOpen = isOpen("mates");
  useEffect(() => {
    if (!revealMate) return;
    if (!matesOpen) return setClosed((c) => unfolded(c, "mates"));
    scrollToRow(mateRows.current, "data-mate-id", revealMate);
  }, [revealMate, matesOpen]);
  return (
    <>
      <div className="parts-header">
        <SectionHeading open={isOpen("instances")} onToggle={() => toggle("instances")}>
          {`Instances (${assembly.instances.length})`}
        </SectionHeading>
        <div className="parts-import">
          {!p.readOnly && (
            <button
              type="button"
              className="asm-insert"
              title={`Insert parts from a part document (${shortcutName("asm.insert")})`}
              onClick={() => {
                reveal("instances");
                p.onInsert();
              }}
            >
              ＋ Insert
              {p.showShortcuts && <span className="kbd-hint">{shortcutHint("asm.insert")}</span>}
            </button>
          )}
          <ExportMenu disabled={assembly.instances.length === 0} onExport={p.onExport} />
        </div>
      </div>
      <BuildProblems failed={failedSources(assembly, sources)} onRetry={p.onRetrySources} />
      {!isOpen("instances") ? (
        <div className="asm-folded" />
      ) : assembly.instances.length === 0 ? (
        <p className="asm-empty">
          {p.readOnly ? "No parts placed." : "No parts placed yet. Insert one from a part document."}
        </p>
      ) : (
        <div className="tree-list asm-list" ref={instanceRows}>
          {assembly.instances.map((inst) => {
            const src = sources.get(inst.source.docId);
            const part = src?.status === "ready" ? src.parts.find((x) => x.partId === inst.source.partId) : undefined;
            const bad = instanceProblem(inst, src);
            const srcName = src && "name" in src ? src.name : null;
            const color = inst.color ?? part?.color;
            return (
              <div
                key={inst.id}
                data-instance-id={inst.id}
                className={
                  "solid-row asm-row" + (p.selectedIds.has(inst.id) ? " selected" : "") + (inst.hidden ? " dim" : "")
                }
                onClick={(e) => p.onSelect(inst.id, e.shiftKey || e.metaKey || e.ctrlKey)}
                onDoubleClick={() => p.onOpenSource(inst.source.docId, inst.id)}
              >
                {color !== undefined && p.readOnly ? (
                  <span className="solid-color" style={{ background: hex(color) }} aria-hidden />
                ) : color !== undefined ? (
                  <input
                    type="color"
                    className="solid-color"
                    title="Colour in this assembly"
                    value={hex(color)}
                    onClick={(e) => e.stopPropagation()}
                    onChange={(e) => p.onColor(inst.id, parseInt(e.target.value.slice(1), 16))}
                  />
                ) : (
                  <span className="solid-color asm-color-none" />
                )}
                <span className="asm-name">
                  <input
                    className="solid-name"
                    value={inst.name}
                    title={`${inst.name} — double-click the row to open ${srcName ?? "its document"}`}
                    readOnly={p.readOnly}
                    onChange={(e) => p.onRename(inst.id, e.target.value)}
                  />
                  <span className={"asm-source" + (bad ? " bad" : "")}>
                    {bad ? bad : src?.status === "building" ? `${src.name} · building…` : (srcName ?? "loading…")}
                    {!bad && p.drivenIds.has(inst.id) && " · mated"}
                  </span>
                </span>
                <RowIssue id={inst.id} name={inst.name} kind="Instance" message={bad} />
                {!p.readOnly && (
                  <button
                    type="button"
                    className={"row-icon asm-ground" + (inst.grounded ? " active" : "")}
                    title={inst.grounded ? "Grounded: fixed in place. Click to unground" : "Ground: fix it in place"}
                    aria-pressed={!!inst.grounded}
                    onClick={(e) => {
                      e.stopPropagation();
                      p.onToggleGrounded(inst.id);
                    }}
                  >
                    <GroundIcon />
                  </button>
                )}
                <button
                  type="button"
                  className="row-icon"
                  title={inst.hidden ? "Show" : "Hide"}
                  style={{ opacity: inst.hidden ? 0.35 : 1 }}
                  onClick={(e) => {
                    e.stopPropagation();
                    p.onToggleHidden(inst.id);
                  }}
                >
                  <EyeIcon />
                </button>
                {!p.readOnly && (
                  <button
                    type="button"
                    className="row-icon asm-duplicate-btn"
                    title="Duplicate…"
                    onClick={(e) => {
                      e.stopPropagation();
                      p.onDuplicate(inst.id);
                    }}
                  >
                    ⧉
                  </button>
                )}
                {!p.readOnly && (
                  <button
                    type="button"
                    className="row-icon"
                    title="Remove from the assembly"
                    onClick={(e) => {
                      e.stopPropagation();
                      p.onDelete(inst.id);
                    }}
                  >
                    ✕
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}
      <div className="parts-header">
        <SectionHeading open={isOpen("mates")} onToggle={() => toggle("mates")}>
          {`Mates (${assembly.mates.length})`}
        </SectionHeading>
        {!p.readOnly && (
          <div className="parts-import">
            <button
              type="button"
              className="asm-new-mate"
              title={`Join two parts with a mate (${shortcutName("asm.mate")})`}
              disabled={assembly.instances.length < 2}
              onClick={() => {
                reveal("mates");
                p.onNewMate();
              }}
            >
              ＋ Mate
              {p.showShortcuts && <span className="kbd-hint">{shortcutHint("asm.mate")}</span>}
            </button>
          </div>
        )}
      </div>
      {!isOpen("mates") ? (
        <div className="asm-folded" />
      ) : assembly.mates.length === 0 ? (
        <p className="asm-empty">
          {p.readOnly
            ? "No mates."
            : assembly.instances.length < 2
              ? "Insert two parts to mate them."
              : "No mates yet."}
        </p>
      ) : (
        <div className="tree-list asm-list" ref={mateRows}>
          {assembly.mates.map((m) => {
            const bad = p.mateProblems.get(m.id);
            return (
              <div
                key={m.id}
                data-mate-id={m.id}
                className={
                  "solid-row asm-row asm-mate-row" +
                  (p.editingMateId === m.id || p.animatingMateId === m.id ? " selected" : "") +
                  (p.hoveredMateId === m.id ? " hovered" : "") +
                  (m.suppressed ? " dim" : "")
                }
                // Clicking a mate opens it for editing: not in a viewer.
                onClick={p.readOnly ? undefined : () => p.onEditMate(m.id)}
                onMouseEnter={() => p.onHoverMate(m.id)}
                onMouseLeave={() => p.onHoverMate(null)}
              >
                <span className="asm-mate-icon" title={mateTypeName(m.type)}>
                  <MateIcon type={m.type} />
                </span>
                <span className="asm-name">
                  <input
                    className="solid-name"
                    value={m.name}
                    readOnly={p.readOnly}
                    onChange={(e) => p.onRenameMate(m.id, e.target.value)}
                  />
                  <span className={"asm-source" + (bad ? " bad" : "")}>
                    {bad
                      ? bad
                      : [
                          joinedText(assembly, m),
                          m.suppressed ? "suppressed" : mateValuesText(m, p.mateValues.get(m.id)),
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                  </span>
                </span>
                <RowIssue id={m.id} name={m.name} kind="Mate" message={bad ?? p.mateWarnings.get(m.id)} />
                {!bad && !m.suppressed && animatableDofs(assembly, m).length > 0 && (
                  <button
                    type="button"
                    className="row-icon asm-mate-animate"
                    title="Animate the mate"
                    onClick={(e) => {
                      e.stopPropagation();
                      p.onAnimateMate(m.id);
                    }}
                  >
                    ▶
                  </button>
                )}
                {!p.readOnly && (
                  <SuppressToggle on={!!m.suppressed} what="mate" onToggle={() => p.onToggleSuppressed(m.id)} />
                )}
                {!p.readOnly && (
                  <button
                    type="button"
                    className="row-icon"
                    title="Delete the mate"
                    onClick={(e) => {
                      e.stopPropagation();
                      p.onRemoveMate(m.id);
                    }}
                  >
                    ✕
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}
      <RelationsSection
        {...p}
        open={isOpen("relations")}
        onToggle={() => toggle("relations")}
        reveal={() => reveal("relations")}
      />
      <PathsSection {...p} open={isOpen("paths")} onToggle={() => toggle("paths")} reveal={() => reveal("paths")} />
      <MotionsSection
        {...p}
        open={isOpen("motions")}
        onToggle={() => toggle("motions")}
        reveal={() => reveal("motions")}
      />
    </>
  );
}

/** Relations: one mate's DOF driven by another's (a gear, a rack, a screw). */
function RelationsSection(p: Props & { open: boolean; onToggle: () => void; reveal: () => void }) {
  const { assembly } = p;
  const relations = assembly.relations ?? [];
  const mateName = (id: string) => assembly.mates.find((m) => m.id === id)?.name ?? "?";
  return (
    <>
      <div className="parts-header">
        <SectionHeading open={p.open} onToggle={p.onToggle}>
          {`Relations (${relations.length})`}
        </SectionHeading>
        {!p.readOnly && (
          <div className="parts-import">
            <button
              type="button"
              className="asm-new-relation"
              title={p.relateBlocker ?? "Drive one mate from another: gears, a rack and pinion, a screw"}
              disabled={p.relateBlocker !== null}
              onClick={() => {
                p.reveal();
                p.onNewRelation();
              }}
            >
              ＋ Relation
            </button>
          </div>
        )}
      </div>
      {!p.open ? (
        <div className="asm-folded" />
      ) : relations.length === 0 ? (
        <p className="asm-empty">{p.readOnly ? "No relations." : (p.relateBlocker ?? "No relations yet.")}</p>
      ) : (
        <div className="tree-list asm-list">
          {relations.map((r) => {
            const bad = p.relationProblems.get(r.id);
            const kind = RELATION_TYPES.find((t) => t.type === r.type)!;
            return (
              <div
                key={r.id}
                className={
                  "solid-row asm-row asm-relation-row" +
                  (p.editingRelationId === r.id ? " selected" : "") +
                  (r.suppressed ? " dim" : "")
                }
                onClick={p.readOnly ? undefined : () => p.onEditRelation(r.id)}
              >
                <span className="asm-mate-icon" title={kind.label}>
                  <RelationIcon type={r.type} />
                </span>
                <span className="asm-name">
                  <input
                    className="solid-name"
                    value={r.name}
                    readOnly={p.readOnly}
                    onClick={(e) => e.stopPropagation()}
                    onChange={(e) => p.onRenameRelation(r.id, e.target.value)}
                  />
                  <span className={"asm-source" + (bad ? " bad" : "")} title={bad ? undefined : kind.title}>
                    {bad
                      ? bad
                      : `${mateName(r.driver.mateId)} → ${mateName(r.driven.mateId)} · ${r.value}${r.reverse ? " · reversed" : ""}${r.suppressed ? " · suppressed" : ""}`}
                  </span>
                </span>
                <RowIssue id={r.id} name={r.name} kind="Relation" message={bad} />
                {!p.readOnly && (
                  <SuppressToggle on={!!r.suppressed} what="relation" onToggle={() => p.onToggleSuppressed(r.id)} />
                )}
                {!p.readOnly && (
                  <button
                    type="button"
                    className="row-icon"
                    title="Delete the relation"
                    onClick={(e) => {
                      e.stopPropagation();
                      p.onRemoveRelation(r.id);
                    }}
                  >
                    ✕
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}
    </>
  );
}

/** Paths: smooth curves through points on the parts, for a Path mate. */
function PathsSection(p: Props & { open: boolean; onToggle: () => void; reveal: () => void }) {
  const { assembly } = p;
  const paths = assembly.paths ?? [];
  if (p.readOnly && !paths.length) return null;
  return (
    <>
      <div className="parts-header">
        <SectionHeading open={p.open} onToggle={p.onToggle}>
          {`Paths (${paths.length})`}
        </SectionHeading>
        {!p.readOnly && (
          <div className="parts-import">
            <button
              type="button"
              className="asm-new-path"
              title="Draw a smooth curve through points on the parts, for a part to ride: a ball down a chute"
              disabled={!assembly.instances.length}
              onClick={() => {
                p.reveal();
                p.onNewPath();
              }}
            >
              ＋ Path
            </button>
          </div>
        )}
      </div>
      {!p.open ? (
        <div className="asm-folded" />
      ) : paths.length === 0 ? (
        <p className="asm-empty">No paths yet.</p>
      ) : (
        <div className="tree-list asm-list">
          {paths.map((path) => {
            const r = p.pathCurves.get(path.id);
            const n = path.waypoints.length;
            return (
              <div
                key={path.id}
                className={
                  "solid-row asm-row asm-path-row" +
                  (p.editingPathId === path.id ? " selected" : "") +
                  (path.hidden ? " dim" : "")
                }
                onClick={p.readOnly ? undefined : () => p.onEditPath(path.id)}
                onMouseEnter={() => p.onHoverPath(path.id)}
                onMouseLeave={() => p.onHoverPath(null)}
              >
                <span className="asm-mate-icon">
                  <PathIcon />
                </span>
                <span className="asm-name">
                  <input
                    className="solid-name"
                    value={path.name}
                    readOnly={p.readOnly}
                    onClick={(e) => e.stopPropagation()}
                    onChange={(e) => p.onRenamePath(path.id, e.target.value)}
                  />
                  <span className={"asm-source" + (r?.problem ? " bad" : "")}>
                    {r?.problem ??
                      [
                        `${n} points`,
                        path.closed && "closed",
                        r?.curve && `${formatValue(Math.round(r.curve.length * 10) / 10, false)} mm`,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                  </span>
                </span>
                <RowIssue
                  id={path.id}
                  name={path.name}
                  kind="Path"
                  message={r?.problem ?? p.mateWarnings.get(path.id)}
                />
                <button
                  type="button"
                  className="row-icon"
                  title={path.hidden ? "Show" : "Hide"}
                  style={{ opacity: path.hidden ? 0.35 : 1 }}
                  onClick={(e) => {
                    e.stopPropagation();
                    p.onTogglePath(path.id);
                  }}
                >
                  <EyeIcon />
                </button>
                {!p.readOnly && (
                  <button
                    type="button"
                    className="row-icon"
                    title="Delete the path, and the mates on it"
                    onClick={(e) => {
                      e.stopPropagation();
                      p.onRemovePath(path.id);
                    }}
                  >
                    ✕
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}
    </>
  );
}

/** Motions: several mates moving on one clock, to play and export. */
function MotionsSection(p: Props & { open: boolean; onToggle: () => void; reveal: () => void }) {
  const { assembly } = p;
  const motions = assembly.motions ?? [];
  if (p.readOnly && !motions.length) return null;
  const movable = assembly.mates.some((m) => !m.suppressed && animatableDofs(assembly, m).length > 0);
  return (
    <>
      <div className="parts-header">
        <SectionHeading open={p.open} onToggle={p.onToggle}>
          {`Motions (${motions.length})`}
        </SectionHeading>
        {!p.readOnly && (
          <div className="parts-import">
            <button
              type="button"
              className="asm-new-motion"
              title={movable ? "Move several mates on one clock, and export it" : "Make a mate that can move first"}
              disabled={!movable}
              onClick={() => {
                p.reveal();
                p.onNewMotion();
              }}
            >
              ＋ Motion
            </button>
          </div>
        )}
      </div>
      {!p.open ? (
        <div className="asm-folded" />
      ) : motions.length === 0 ? (
        <p className="asm-empty">{movable ? "No motions yet." : "Make a mate that can move first."}</p>
      ) : (
        <div className="tree-list asm-list">
          {motions.map((m) => (
            <div
              key={m.id}
              className={"solid-row asm-row asm-motion-row-item" + (p.openMotionId === m.id ? " selected" : "")}
              onClick={() => p.onOpenMotion(m.id)}
            >
              <span className="asm-mate-icon">
                <MotionIcon />
              </span>
              <span className="asm-name">
                <input
                  className="solid-name"
                  value={m.name}
                  readOnly={p.readOnly}
                  onClick={(e) => e.stopPropagation()}
                  onChange={(e) => p.onRenameMotion(m.id, e.target.value)}
                />
                <span className="asm-source">
                  {`${formatValue(m.seconds, true)} s · ${{ once: "once", loop: "loops", bounce: "bounces" }[m.mode]} · ${m.tracks.length} ${m.tracks.length === 1 ? "mate" : "mates"}`}
                </span>
              </span>
              <button
                type="button"
                className="row-icon asm-motion-play"
                title="Play the motion"
                onClick={(e) => {
                  e.stopPropagation();
                  p.onOpenMotion(m.id, true);
                }}
              >
                ▶
              </button>
              {!p.readOnly && (
                <button
                  type="button"
                  className="row-icon"
                  title="Delete the motion"
                  onClick={(e) => {
                    e.stopPropagation();
                    p.onRemoveMotion(m.id);
                  }}
                >
                  ✕
                </button>
              )}
            </div>
          ))}
        </div>
      )}
    </>
  );
}

/** A row's ⚠, with the whole message behind it (the row cuts it short). */
function RowIssue({ id, name, kind, message }: { id: string; name: string; kind: string; message?: string | null }) {
  if (!message) return null;
  return (
    <IssueMark
      tone="warn"
      className="row-badge warn"
      label={`Problem with ${name}`}
      delay={80}
      row=".asm-row"
      issues={[{ key: id, title: name, kind, message }]}
    >
      ⚠
    </IssueMark>
  );
}

/** A mate's or relation's suppress button, as the timeline's: faded while it
 *  applies, bright while it's suppressed. */
function SuppressToggle({ on, what, onToggle }: { on: boolean; what: string; onToggle: () => void }) {
  return (
    <button
      type="button"
      className={"row-icon asm-suppress" + (on ? " on" : "")}
      title={on ? `Unsuppress the ${what}` : `Suppress the ${what}: leave it out, keeping it`}
      aria-pressed={on}
      style={{ opacity: on ? 1 : 0.35 }}
      onClick={(e) => {
        e.stopPropagation();
        onToggle();
      }}
    >
      <SuppressIcon />
    </button>
  );
}

const EXPORTS: { kind: AssemblyExportKind; label: string; title: string }[] = [
  {
    kind: "3mf",
    label: "3MF — assembled, parts kept separate",
    title: "One file for printing or viewing the whole assembly: each part a separate, coloured object where it sits",
  },
  {
    kind: "stl",
    label: "STL — one file, assembled",
    title: "Every part merged into one mesh where it sits, for tools that only take STL",
  },
  {
    kind: "stl-parts",
    label: "STL — each part once, zipped",
    title:
      "One STL per distinct part, in its own coordinates, with how many the assembly uses in its name: for making the parts",
  },
];

/** The assembly's Export menu: three ways to save it as files. */
function ExportMenu({ disabled, onExport }: { disabled: boolean; onExport: (k: AssemblyExportKind) => void }) {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => {
      if (!wrap.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", away, true);
    return () => document.removeEventListener("pointerdown", away, true);
  }, [open]);
  return (
    <div
      className="mt-dropdown asm-export"
      ref={wrap}
      onKeyDown={(e) => {
        if (open && e.key === "Escape") {
          e.stopPropagation();
          setOpen(false);
        }
      }}
    >
      <button
        type="button"
        className="asm-export-btn"
        title="Save the assembly as a file (hidden parts are left out)"
        disabled={disabled}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        Export ▾
      </button>
      {open && (
        <div className="mt-menu mt-menu-right asm-export-menu" role="menu">
          {EXPORTS.map((x) => (
            <button
              key={x.kind}
              type="button"
              role="menuitem"
              className={`asm-export-${x.kind}`}
              title={x.title}
              onClick={() => {
                setOpen(false);
                onExport(x.kind);
              }}
            >
              {x.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
