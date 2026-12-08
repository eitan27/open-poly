// Reviewing a newer version of the link a copy came from (useShareUpdate.ts):
// what the owner changed, what both of you changed (choose, per thing), then
// update the copy in place — or take the new version as a separate copy.
import { useEffect, useMemo, useState } from "react";
import { Modal } from "../ui/Modal";
import { genId } from "../document/document";
import { listMeta, loadDoc, type StoredDoc } from "../storage/db";
import { choiceKey, mapIds, planUpdate, versionDate } from "./update";
import type { Change, Side } from "./merge";
import { applyUpdate, type PendingUpdate } from "./useShareUpdate";
import { checkPlanBuilds, type BuildCheck, type BuildProblems } from "./buildCheck";
import "../ui/DocumentsDialog.css";
import "../ui/DriveDialog.css";
import "./share.css";

interface Props {
  pending: PendingUpdate;
  /** Persist the open document first, so the merge has its latest edits. */
  flushSave: () => Promise<void>;
  onApplied: (written: StoredDoc[]) => void;
  onSeparateCopy: () => Promise<void>;
  onClose: () => void;
  /** Builds a part model, to check the result before it's applied; null
   *  until the geometry kernel is up (then nothing is checked). */
  checkBuild: BuildCheck | null;
}

const VERB: Record<Change["kind"], string> = { added: "Added", removed: "Removed", changed: "Changed" };
const MAX_LISTED = 8;

function ChangeList({ changes }: { changes: Change[] }) {
  const shown = changes.slice(0, MAX_LISTED);
  return (
    <ul className="update-changes">
      {shown.map((c) => (
        <li key={`${c.kind}:${c.group}`}>
          {VERB[c.kind]} {c.label}
        </li>
      ))}
      {changes.length > shown.length && <li>…and {changes.length - shown.length} more</li>}
    </ul>
  );
}

export function ShareUpdateDialog({ pending, flushSave, onApplied, onSeparateCopy, onClose, checkBuild }: Props) {
  const [inputs, setInputs] = useState<{
    current: Map<string, StoredDoc>;
    names: string[];
    ids: Map<string, string>;
  } | null>(null);
  const [choices, setChoices] = useState<Record<string, Side>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        await flushSave();
        const current = new Map<string, StoredDoc>();
        for (const o of pending.group) {
          const rec = await loadDoc(o.docId);
          if (rec) current.set(o.docId, rec);
        }
        const names = (await listMeta()).map((m) => m.name);
        const ids = mapIds(pending.group, pending.parsed, current, genId);
        if (live) setInputs({ current, names, ids });
      } catch (e) {
        if (live) setError((e as Error).message);
      }
    })();
    return () => {
      live = false;
    };
    // Once: the review is of the documents as they were when it opened.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const plan = useMemo(
    () => (inputs ? planUpdate({ group: pending.group, parsed: pending.parsed, ...inputs, choices }) : null),
    [inputs, choices, pending],
  );

  // Build what the update would make (again after each choice): warn, before
  // it's applied, about steps it would break.
  const [problems, setProblems] = useState<BuildProblems | null>(null);
  useEffect(() => {
    if (!plan || !inputs || !checkBuild) return;
    let live = true;
    setProblems(null);
    const t = setTimeout(() => {
      checkPlanBuilds(plan, inputs.current, checkBuild).then(
        (p) => live && setProblems(p),
        () => live && setProblems({}), // couldn't check: say nothing
      );
    }, 150);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [plan, inputs, checkBuild]);
  const breaks = problems ? Object.values(problems).flat().length : 0;

  const apply = async () => {
    if (!plan) return;
    setBusy(true);
    setError(null);
    try {
      onApplied(await applyUpdate(plan, pending));
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };

  const separate = async () => {
    setBusy(true);
    setError(null);
    try {
      await onSeparateCopy();
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };

  const shown = plan?.docs.filter((d) => d.changed || d.conflicts.length || problems?.[d.localId]) ?? [];
  const yoursChanged = plan?.docs.some((d) => d.ourChanges.length) ?? false;
  const many = (plan?.docs.length ?? 0) > 1;

  return (
    <Modal
      onClose={busy ? () => {} : onClose}
      ariaLabel="Update from the shared document"
      className="docs-dialog drive-dialog share-dialog share-update-dialog"
      escapeCapture
    >
      <div className="docs-header">
        <h2>Update “{pending.name}”</h2>
        <button className="row-icon docs-close" title="Close (Esc)" onClick={onClose} disabled={busy}>
          ✕
        </button>
      </div>
      <p className="share-note">
        The owner shared a new version on {versionDate(pending.parsed.sharedAt)}.{" "}
        {yoursChanged
          ? "Your changes are kept, merged with theirs."
          : "You haven't changed your copy, so it simply becomes the new version."}
      </p>

      {!plan ? (
        !error && (
          <p>
            <span className="status-spinner" aria-hidden /> Comparing the versions…
          </p>
        )
      ) : shown.length === 0 ? (
        <p className="share-note">Your copy already matches this version.</p>
      ) : (
        <div className="update-docs">
          {shown.map((d) => (
            <section key={d.localId} className="update-doc">
              {many && (
                <h3>
                  {d.result.name}
                  {d.kind === "new" && <span className="update-tag"> · New document</span>}
                </h3>
              )}
              {problems?.[d.localId] && (
                <div className="update-breaks" role="alert">
                  <div className="update-who share-warn">⚠ After the update</div>
                  <ul className="update-changes">
                    {problems[d.localId].map((t, i) => (
                      <li key={i}>{t}</li>
                    ))}
                  </ul>
                </div>
              )}
              {d.wantedName && (
                <p className="share-note">
                  You already have a document named “{d.wantedName}”, so this one is named “{d.result.name}”.
                </p>
              )}
              {d.kind === "merge" && d.theirChanges.length > 0 && (
                <>
                  <div className="update-who">The owner</div>
                  <ChangeList changes={d.theirChanges} />
                </>
              )}
              {d.kind === "merge" && d.ourChanges.length > 0 && (
                <>
                  <div className="update-who">You</div>
                  <ChangeList changes={d.ourChanges} />
                </>
              )}
              {d.conflicts.length > 0 && (
                <>
                  <div className="update-who share-warn">Changed by both: choose which to keep</div>
                  <ul className="update-conflicts">
                    {d.conflicts.map((g) => {
                      const key = choiceKey(d.localId, g.group);
                      const side = choices[key] ?? "ours";
                      const pick = (s: Side) => setChoices((c) => ({ ...c, [key]: s }));
                      return (
                        <li key={g.group} className="update-conflict">
                          <div className="update-conflict-text">
                            <span className="shared-link-name">{g.label}</span>
                            {g.details.map((t, i) => (
                              <span key={i} className="shared-link-meta">
                                {t}
                              </span>
                            ))}
                          </div>
                          <div className="update-choice" role="radiogroup" aria-label={`Keep for ${g.label}`}>
                            <button
                              className={`text-btn${side === "ours" ? " active" : ""}`}
                              role="radio"
                              aria-checked={side === "ours"}
                              onClick={() => pick("ours")}
                            >
                              Yours
                            </button>
                            <button
                              className={`text-btn${side === "theirs" ? " active" : ""}`}
                              role="radio"
                              aria-checked={side === "theirs"}
                              onClick={() => pick("theirs")}
                            >
                              Owner's
                            </button>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                </>
              )}
            </section>
          ))}
        </div>
      )}

      {plan && shown.length > 0 && checkBuild && !problems && (
        <p className="share-note">
          <span className="status-spinner" aria-hidden /> Checking that the result builds…
        </p>
      )}
      {breaks > 0 && (
        <p className="share-warn">
          The update would leave {breaks === 1 ? "something" : `${breaks} things`} broken (above). You can still update
          and fix {breaks === 1 ? "it" : "them"}, or keep yours where you both changed something, or take it as a
          separate copy.
        </p>
      )}
      {error && <p className="share-warn">{error}</p>}
      <div className="share-actions">
        {busy && <span className="status-spinner" aria-hidden />}
        <button className="text-btn" onClick={onClose} disabled={busy}>
          Cancel
        </button>
        <button className="text-btn" onClick={() => void separate()} disabled={busy}>
          Get it as a separate copy
        </button>
        <button className="text-btn drive-primary" onClick={() => void apply()} disabled={busy || !plan}>
          {shown.length === 0 ? "Done" : "Update my copy"}
        </button>
      </div>
      {plan && shown.length > 0 && <p className="share-note">You can undo the update right after.</p>}
    </Modal>
  );
}
