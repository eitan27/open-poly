// The warning shown when a sync pass deleted a folder here because it was
// deleted in Drive (on another device, or in Drive itself), and moved out what
// Drive never had: documents and folders only on this device, which nobody
// chose to delete (FolderSync.dropDeletedThere). Pure, Node-tested.
import type { FolderRescue } from "./folderSync";
import type { DriveNotice } from "./useDriveSync";

const SHOWN = 3;

function names(list: string[]): string {
  const q = list.map((n) => `“${n}”`);
  if (q.length > SHOWN + 1) return `${q.slice(0, SHOWN).join(", ")} and ${q.length - SHOWN} more`;
  if (q.length === 1) return q[0];
  return `${q.slice(0, -1).join(", ")} and ${q[q.length - 1]}`;
}

function sentence(r: FolderRescue): string {
  const items = [...r.docs, ...r.folders];
  const where = r.to ? `moved to “${r.to}”` : "moved to the top level";
  const kept =
    items.length === 1 ? "was only on this device, so it was kept" : "were only on this device, so they were kept";
  return `From “${r.folder}”: ${names(items)} ${kept} and ${where}.`;
}

export function rescueNotice(rescues: FolderRescue[]): DriveNotice {
  const real = rescues.filter((r) => r.docs.length + r.folders.length > 0);
  if (!real.length) return null;
  const title =
    real.length === 1
      ? `The folder “${real[0].folder}” was deleted in Google Drive`
      : `${real.length} folders were deleted in Google Drive`;
  return { kind: "warn", title, text: real.map(sentence).join(" "), action: "showDocuments" };
}
