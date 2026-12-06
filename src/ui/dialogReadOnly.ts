// Feature dialogs as read-only views (a share link's viewer — see
// docs/SHARING-PLAN.md). Provided at the app's root: every DraggableDialog with
// the `feature-dialog` class then shows its fields as they are, refusing input,
// with a single Close instead of its Done/Create and Cancel. A dialog that should stay
// usable in a viewer (Animate) provides `null` around itself.
import { createContext } from "react";

export interface ReadOnlyDialogs {
  /** Close whichever feature dialog is open. */
  close: () => void;
  /** The open feature's kind ("Extrude"), shown in place of the dialog's own
   *  title, which says "Edit extrude". */
  title: string;
}

export const ReadOnlyDialogsContext = createContext<ReadOnlyDialogs | null>(null);
