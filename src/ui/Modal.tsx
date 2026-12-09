// Shared chrome for centered modal dialogs (Settings/Documents/Report): the
// overlay backdrop that closes on an outside click, and Escape-to-close.
// DraggableDialog is the separate primitive for panels the user can drag
// around the viewport (Boolean, Edit) — a centered modal never moves, so it
// doesn't need that machinery.
import { useEffect, useLayoutEffect, useRef, type DragEventHandler, type ReactNode } from "react";
import { keepKeyboardDown } from "./phone";

interface ModalProps {
  onClose: () => void;
  ariaLabel: string;
  /** className for the inner dialog panel (the overlay itself is fixed). */
  className: string;
  children: ReactNode;
  /** Handle Escape on the capture phase and stop it from propagating, so the
   *  app's own global Escape handling (e.g. cancelling a sketch draft) doesn't
   *  also fire underneath this modal. Off by default (bubble phase). */
  escapeCapture?: boolean;
  onDragOver?: DragEventHandler<HTMLDivElement>;
  onDrop?: DragEventHandler<HTMLDivElement>;
}

/** Escapes a modal already closed on: one Escape closes one dialog. Every
 *  modal listens on window, and closing the top one can update the page
 *  before the next listener runs — that one would then find itself on top
 *  and close too. */
const closedOn = new WeakSet<Event>();

export function Modal({ onClose, ariaLabel, className, children, escapeCapture, onDragOver, onDrop }: ModalProps) {
  const overlay = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  // On a phone, open without the keyboard up (see keepKeyboardDown).
  useLayoutEffect(() => (panel.current ? keepKeyboardDown(panel.current) : undefined), []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || closedOn.has(e)) return;
      // A dialog opened over this one (a confirm over Documents) takes the
      // Escape: only the topmost overlay — the last in the page — closes.
      const all = document.querySelectorAll(".modal-overlay");
      if (all[all.length - 1] !== overlay.current) return;
      // A field inside that takes Escape itself (a rename box: Escape
      // cancels the rename) keeps the dialog open; it stops the event there.
      if (e.target instanceof Element && e.target.closest("[data-own-escape]")) return;
      if (escapeCapture) e.stopPropagation();
      closedOn.add(e);
      onClose();
    };
    window.addEventListener("keydown", onKey, escapeCapture);
    return () => window.removeEventListener("keydown", onKey, escapeCapture);
  }, [onClose, escapeCapture]);

  return (
    <div ref={overlay} className="modal-overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div
        ref={panel}
        className={className}
        role="dialog"
        aria-label={ariaLabel}
        onDragOver={onDragOver}
        onDrop={onDrop}
      >
        {children}
      </div>
    </div>
  );
}

/** The title-bar + close-button pattern shared by Settings and Report. Extra
 *  header content (e.g. Documents' Import button) can go in `children`,
 *  rendered between the title and the close button. */
export function ModalHeader({
  title,
  onClose,
  children,
}: {
  title: string;
  onClose: () => void;
  children?: ReactNode;
}) {
  return (
    <div className="report-header">
      <span>{title}</span>
      {children}
      <button className="row-icon" title="Close (Esc)" onClick={onClose}>
        ✕
      </button>
    </div>
  );
}
