// Deleting a folder that isn't empty: a small dialog that names the folder and
// what's in it, with each choice explained on the page (no tooltips: phones
// can't show them). Opened over the Documents list, so it's portalled to the
// page body and only it answers Escape (see Modal).
import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { Modal, ModalHeader } from "./Modal";
import { folderDeleteCopy, type FolderDeleteFacts } from "./folderDeleteCopy";
import "./FolderDeleteDialog.css";

export function FolderDeleteDialog({
  facts,
  busy,
  onKeep,
  onDeleteAll,
  onCancel,
}: {
  facts: FolderDeleteFacts;
  busy: boolean;
  onKeep: () => void;
  onDeleteAll: () => void;
  onCancel: () => void;
}) {
  const copy = folderDeleteCopy(facts);
  // The question has the focus, not a button: Enter mustn't answer it unread.
  const body = useRef<HTMLParagraphElement>(null);
  useEffect(() => body.current?.focus(), []);
  return createPortal(
    <Modal onClose={onCancel} ariaLabel={copy.title} className="confirm-dialog folder-delete" escapeCapture>
      <ModalHeader title={copy.title} onClose={onCancel} />
      <p ref={body} className="confirm-message" tabIndex={-1}>
        {copy.holds}
        {copy.used && <span className="folder-delete-used"> ⚠ {copy.used}</span>}
      </p>
      <div className="folder-delete-choices">
        <button className="folder-delete-choice" disabled={busy} onClick={onKeep}>
          <span className="folder-delete-label">{copy.keepLabel}</span>
          <span className="folder-delete-note">{copy.keepNote}</span>
        </button>
        <button className="folder-delete-choice folder-delete-choice--danger" disabled={busy} onClick={onDeleteAll}>
          <span className="folder-delete-label">{copy.allLabel}</span>
          <span className="folder-delete-note">{copy.allNote}</span>
        </button>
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
