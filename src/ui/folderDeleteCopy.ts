// The words of the folder delete dialog (FolderDeleteDialog). Pure, Node-tested.

export interface FolderDeleteFacts {
  name: string;
  /** Where its contents go on "keep": the parent's name, or null = top level. */
  parentName: string | null;
  docs: number;
  folders: number;
  /** Google Drive sync is on. */
  drive: boolean;
  /** Of `docs`, how many are in Drive (go to Drive's trash on delete). */
  inDrive: number;
  /** Assemblies outside the folder that place parts inside it. */
  usedIn: string[];
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** Every line of the dialog. Pure, Node-tested. */
export function folderDeleteCopy(f: FolderDeleteFacts) {
  const holds = [f.docs ? plural(f.docs, "document") : "", f.folders ? plural(f.folders, "folder") : ""]
    .filter(Boolean)
    .join(" and ");
  const what =
    f.docs && f.folders
      ? "documents and folders"
      : f.docs
        ? f.docs === 1
          ? "document"
          : "documents"
        : f.folders === 1
          ? "folder"
          : "folders";
  const to = f.parentName ? `“${f.parentName}”` : "the top level";
  const its = f.docs + f.folders === 1 ? `Its ${what} moves` : `Its ${what} move`;
  const notInDrive = f.docs - f.inDrive;
  let everything: string;
  if (f.drive && f.inDrive > 0) {
    everything = "Also moves them to Google Drive's trash.";
    if (notInDrive > 0) {
      everything +=
        notInDrive === 1
          ? " 1 of them isn't in Google Drive and is deleted for good."
          : ` ${notInDrive} of them aren't in Google Drive and are deleted for good.`;
    }
  } else {
    everything = "This can't be undone.";
  }
  return {
    title: `Delete “${f.name}”?`,
    holds: `It holds ${holds}.`,
    used: f.usedIn.length ? `Parts in it are used in ${f.usedIn.map((n) => `“${n}”`).join(", ")}.` : null,
    keepLabel: "Delete folder, keep what's in it",
    keepNote: `${its} up to ${to}${f.drive ? ", on every device" : ""}.`,
    allLabel: "Delete folder and everything in it",
    allNote: everything,
  };
}
