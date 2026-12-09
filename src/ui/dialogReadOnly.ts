// Feature dialogs as read-only views (a share link's viewer — see
// docs/SHARING-PLAN.md). Provided at the app's root: every DraggableDialog with
// the `feature-dialog` class then shows its fields as they are, refusing input,
// with a single Close instead of its Done/Create and Cancel. A dialog that should stay
// usable in a viewer (Animate) provides `null` around itself; one that isn't a
// feature's (the assembly's Move panel) provides its own title and close.
import { createContext } from "react";

export interface ReadOnlyDialogs {
  /** Close the dialog: at the root, whichever feature dialog is open; under a
   *  dialog's own provider, that dialog. */
  close: () => void;
  /** Shown in place of the dialog's own title: at the root the open feature's
   *  kind ("Extrude", where the dialog says "Edit extrude"); under the Move
   *  panel's provider, the instance's name. */
  title: string;
}

export const ReadOnlyDialogsContext = createContext<ReadOnlyDialogs | null>(null);
