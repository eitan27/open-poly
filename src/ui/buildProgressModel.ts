// What the build progress card says while a document's model is first built
// (BuildProgress.tsx): which timeline step a part is on, which part document an
// assembly is loading, and how far along the bar is. Pure, so it's testable.
import type { RegenStep } from "../kernel/types";

/** THE SWITCH for your own documents. true: opening one of your documents
 *  whose model isn't drawn yet (never built on this device, or synced from
 *  another) shows the card. false: only a share link's viewer shows it.
 *  A document opened with its saved model already drawn never shows it. */
export const SHOW_BUILD_PROGRESS_FOR_OWN_DOCUMENTS = true;

/** A build quicker than this shows nothing, so a small model doesn't flash. */
export const BUILD_PROGRESS_DELAY_MS = 400;

/** The bar's share for building the steps; the rest is meshing the bodies for
 *  the view. A guess at where the time goes: building is usually most of it. */
const BUILD_SHARE = 0.8;

/** A step, with the name of the timeline entry it's building. */
export type NamedStep = RegenStep & { name?: string };

export interface ProgressView {
  title: string;
  detail: string | null;
  /** 0–1, how full the bar is. */
  fraction: number;
}

/** How far one document's regeneration has got, 0–1. `faces` is the
 *  face-by-face progress of a large body being meshed, when reported. */
export function stepFraction(step: RegenStep | null, faces?: { done: number; total: number } | null): number {
  if (!step || step.total <= 0) return 0;
  if (step.phase === "build") return BUILD_SHARE * (step.index / step.total);
  const within = faces && faces.total > 0 ? Math.min(1, faces.done / faces.total) : 0;
  return BUILD_SHARE + (1 - BUILD_SHARE) * Math.min(1, (step.index + within) / step.total);
}

/** A part document being built. */
export function partProgress(step: NamedStep | null, faces?: { done: number; total: number } | null): ProgressView {
  if (!step) return { title: "Opening the model…", detail: null, fraction: 0 };
  if (step.phase === "build") {
    return {
      title: `Building step ${step.index + 1} of ${step.total}`,
      detail: step.name ?? null,
      fraction: stepFraction(step, faces),
    };
  }
  return {
    title: "Preparing the view",
    detail: step.total > 1 ? `Body ${step.index + 1} of ${step.total}` : null,
    fraction: stepFraction(step, faces),
  };
}

/** One part document an assembly places, as far as it has loaded. */
export interface SourceProgress {
  name?: string;
  ready: boolean;
}

/** An assembly loading its part documents (built one at a time, in order),
 *  then placing them by its mates and relations. `step` is the part document
 *  being built, if one is. */
export function assemblyProgress(
  sources: SourceProgress[],
  step: NamedStep | null,
  faces?: { done: number; total: number } | null,
): ProgressView {
  const total = sources.length;
  if (!total) return { title: "Opening the assembly…", detail: null, fraction: 0 };
  const ready = sources.filter((s) => s.ready).length;
  if (ready === total) return { title: "Placing parts", detail: "Solving mates and relations", fraction: 1 };
  const current = sources.find((s) => !s.ready)!;
  const within = step ? stepFraction(step, faces) : 0;
  const where = step?.phase === "build" ? `step ${step.index + 1} of ${step.total}` : null;
  return {
    title: `Loading part ${ready + 1} of ${total}`,
    detail: current.name ? (where ? `${current.name}, ${where}` : current.name) : where,
    fraction: (ready + within) / total,
  };
}

/** A part's body being exported (Parts panel → STL / STEP): its model rebuilt
 *  step by step, then the file written. */
export function exportProgress(fileName: string, step: NamedStep | null): ProgressView {
  const title = `Exporting ${fileName}`;
  if (!step) return { title, detail: null, fraction: 0 };
  if (step.phase === "build") {
    const where = `Building step ${step.index + 1} of ${step.total}`;
    return { title, detail: step.name ? `${where}: ${step.name}` : where, fraction: stepFraction(step) };
  }
  return { title, detail: "Writing the file", fraction: stepFraction(step) };
}
