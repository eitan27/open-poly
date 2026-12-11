// The build progress card: centred over the 3D view while a document's model is
// first built, or a part is exported, saying what's being built and how far
// along (buildProgressModel.ts).
// It waits BUILD_PROGRESS_DELAY_MS before appearing, so a quick build shows
// nothing, and never takes clicks: the view under it stays usable.
import { useEffect, useState } from "react";
import { BUILD_PROGRESS_DELAY_MS, type ProgressView } from "./buildProgressModel";
import "./BuildProgress.css";

export function BuildProgress({ view, label = "Build progress" }: { view: ProgressView; label?: string }) {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setShown(true), BUILD_PROGRESS_DELAY_MS);
    return () => clearTimeout(t);
  }, []);
  if (!shown) return null;
  const percent = Math.round(Math.max(0, Math.min(1, view.fraction)) * 100);
  return (
    <div className="build-progress" role="status" aria-live="polite">
      <div className="build-progress-title">
        <span className="status-spinner" aria-hidden />
        {view.title}
      </div>
      {view.detail && <div className="build-progress-detail">{view.detail}</div>}
      <div
        className="build-progress-bar"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
        aria-label={label}
      >
        <div className="build-progress-fill" style={{ width: `${percent}%` }} />
      </div>
    </div>
  );
}
