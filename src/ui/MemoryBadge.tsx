// The `?memdebug` readout (kernel/partBuilds.ts MEMORY_DEBUG): the geometry
// engine's memory across every worker, now and at its peak since the page
// loaded, against the tab budget a phone allows. It stays on screen, so one
// screenshot after a load catches the worst moment of it.
import { useSyncExternalStore } from "react";
import { engineMemory, TAB_BUDGET_BYTES } from "../kernel/memoryReadout";
import { formatMB } from "../kernel/partBuilds";
import "./MemoryBadge.css";

export function MemoryBadge() {
  const m = useSyncExternalStore(engineMemory.subscribe, engineMemory.snapshot);
  const share = Math.round((m.peak / TAB_BUDGET_BYTES) * 100);
  return (
    <div className="memory-badge" aria-hidden="true">
      engine now {formatMB(m.now)} · peak {formatMB(m.peak)} ({share}% of ~1.5 GB) ·{" "}
      {m.workers === 1 ? "1 worker" : `${m.workers} workers`}
    </div>
  );
}
