// The viewer of a share link: has the owner updated the document since this
// page opened it? (docs/SHARING-PLAN.md.) Asked when the tab comes back into
// view and every few minutes while it's in view; a newer version shows
// "Updated — Reload" rather than swapping the model under the visitor.
import { useEffect, useState } from "react";
import { viewerSharedAt } from "./boot";

const CHECK_EVERY_MS = 5 * 60_000;

/** The link's `sharedAt`, or null if it can't be read (offline, stopped). */
async function linkVersion(id: string): Promise<number | null> {
  try {
    // Revalidated, not taken from this browser's cache of the link.
    const res = await fetch(`/api/view/${encodeURIComponent(id)}`, { cache: "no-cache" });
    if (!res.ok) return null;
    const at = ((await res.json()) as { sharedAt?: unknown }).sharedAt;
    return typeof at === "number" ? at : null;
  } catch {
    return null;
  }
}

/** True once the link holds a newer version than the one on screen. */
export function useViewerUpdate(shareId: string | null): boolean {
  const [newer, setNewer] = useState(false);
  useEffect(() => {
    if (!shareId || newer) return;
    let last = Date.now();
    let live = true;
    const check = async () => {
      if (document.visibilityState !== "visible" || viewerSharedAt === null) return;
      last = Date.now();
      const at = await linkVersion(shareId);
      if (live && at !== null && at > viewerSharedAt) setNewer(true);
    };
    const onVisible = () => {
      // Back after a while: worth asking now rather than at the next tick.
      if (document.visibilityState === "visible" && Date.now() - last > 30_000) void check();
    };
    const timer = setInterval(() => void check(), CHECK_EVERY_MS);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      live = false;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [shareId, newer]);
  return newer;
}
