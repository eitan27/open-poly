// The one message a share link's viewer gives when someone tries to edit
// (docs/SHARING-PLAN.md): "View only. Copy to my workspace to edit." Raised
// from wherever an edit is refused (useHistory's lock, a double-click on a
// feature, an editing shortcut) and shown by one banner in App. At most once
// every few seconds, so a run of attempts doesn't nag.
import { useEffect, useState } from "react";

const listeners = new Set<() => void>();
let lastShown = 0;
const QUIET_MS = 4000;
export const HINT_MS = 4000;

export function nudgeViewOnly(now: number = Date.now()): void {
  if (now - lastShown < QUIET_MS) return;
  lastShown = now;
  for (const fn of listeners) fn();
}

/** Whether the hint is showing, and a way to put it away early. */
export function useViewOnlyHint(): { visible: boolean; dismiss: () => void } {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const show = () => {
      setVisible(true);
      clearTimeout(timer);
      timer = setTimeout(() => setVisible(false), HINT_MS);
    };
    listeners.add(show);
    return () => {
      listeners.delete(show);
      clearTimeout(timer);
    };
  }, []);
  return { visible, dismiss: () => setVisible(false) };
}

/** Test hook. */
export function __resetViewOnlyHint(): void {
  lastShown = 0;
}
