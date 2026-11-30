// What "Remove from this device" says about the documents it didn't remove
// (engine.removeFromDevice keeps any copy Drive doesn't hold exactly). Pure,
// Node-tested.
import type { KeptOnDevice } from "./engine";

const WHY: Record<KeptOnDevice["why"], string> = {
  notInDrive: "it isn't in Google Drive",
  changed: "it has changes Google Drive doesn't have yet",
  needsDecision: "it needs a decision in Review first",
};

/** One line for the Documents list, or null when everything was removed. */
export function keptMessage(kept: KeptOnDevice[]): string | null {
  if (!kept.length) return null;
  if (kept.length === 1) return `“${kept[0].name}” is still on this device: ${WHY[kept[0].why]}.`;
  const each = kept.map((k) => `“${k.name}” (${WHY[k.why].replace(/^it /, "")})`).join(", ");
  return `${kept.length} documents are still on this device, so nothing is lost: ${each}.`;
}
