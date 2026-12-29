// What the Animate and Motion dialogs share besides their components.
import { useState } from "react";
import type { AnimateMode } from "./animate";

export const MODES: { mode: AnimateMode; label: string; title: string }[] = [
  { mode: "once", label: "Once", title: "From → to, then stop" },
  { mode: "loop", label: "Loop", title: "From → to, again and again" },
  { mode: "bounce", label: "Bounce", title: "From → to → from, again and again" },
];

/** Whether the Animate dialogs are folded to their title and buttons, kept
 *  across openings (on a phone the dialog otherwise covers much of the model). */
const COLLAPSED_KEY = "openpoly.animateCollapsed";
export function useCollapsed(): [boolean, () => void] {
  const [collapsed, set] = useState(() => {
    try {
      return localStorage.getItem(COLLAPSED_KEY) === "1";
    } catch {
      return false;
    }
  });
  const toggle = () =>
    set((c) => {
      try {
        localStorage.setItem(COLLAPSED_KEY, c ? "0" : "1");
      } catch {
        /* best-effort */
      }
      return !c;
    });
  return [collapsed, toggle];
}
