// Which of the origin and the three standard planes are shown. View state, like
// the section view: not in `Document` or undo, but stored beside it
// (StoredDoc.datumVisibility), so a plane hidden with its background image
// stays hidden.
import type { DatumId } from "../selection/types";

export type DatumVisibility = Record<DatumId, boolean>;

export const DEFAULT_DATUM_VISIBILITY: DatumVisibility = {
  origin: true,
  "plane-top": true,
  "plane-front": true,
  "plane-right": true,
};
