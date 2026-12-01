// Deleting a document, or a folder that isn't empty: a small dialog that names
// what goes, with each choice explained on the page (no tooltips: phones can't
// show them) and stacked so it fits any width. The words come from
// deleteCopy.ts. Opened over the Documents list, so it's portalled to the page
// body and only it answers Escape (see Modal).
import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { Modal, ModalHeader } from "./Modal";
import type { DeleteCopy } from "./deleteCopy";
import "./DeleteDialog.css";

export function DeleteDialog<K extends string>({
  copy,
  busy,
  onPick,
  onCancel,
}: {
  copy: DeleteCopy<K>;
  busy: boolean;
  onPick: (key: K) => void;
  onCancel: () => void;
}) {
  // The question has the focus, not a button: Enter mustn't answer it unread.
  const body = useRef<HTMLDivElement>(null);
  useEffect(() => body.current?.focus(), []);
  return createPortal(
    <Modal onClose={onCancel} ariaLabel={copy.title} className="confirm-dialog delete-dialog" escapeCapture>
      <ModalHeader title={copy.title} onClose={onCancel} />
      <div ref={body} tabIndex={-1} className="delete-dialog-body">
        {(copy.message || copy.warning) && (
          <p className="confirm-message">
            {copy.message}
            {copy.message && copy.warning && " "}
            {copy.warning && <span className="delete-dialog-warning">⚠ {copy.warning}</span>}
          </p>
        )}
        <div className="delete-choices">
          {copy.choices.map((c) => (
            <button
              key={c.key}
              className={"delete-choice" + (c.danger ? " delete-choice--danger" : "")}
              disabled={busy || c.disabled}
              onClick={() => onPick(c.key)}
            >
              <span className="delete-choice-label">{c.label}</span>
              <span className="delete-choice-note">{c.note}</span>
            </button>
          ))}
        </div>
      </div>
      <div className="ed-actions">
        <button className="confirm-cancel" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </Modal>,
    document.body,
  );
}
