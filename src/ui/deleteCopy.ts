// The words of the delete dialogs (DeleteDialog), for a folder and for a
// document. Pure, Node-tested.

/** One choice: its button label, the line explaining it, and whether it's
 *  the destructive one (red). `key` tells the caller which was picked. */
export interface DeleteChoice<K extends string = string> {
  key: K;
  label: string;
  note: string;
  danger?: boolean;
  /** Can't be picked now (offline, and it needs Google Drive); `note` says why. */
  disabled?: boolean;
}

// Offline, nothing that needs Google Drive can run: shown greyed, with why.
const NEEDS_CONNECTION_TO_CHECK = "Needs a connection to check Google Drive has your latest copy.";
const NEEDS_CONNECTION_TO_TRASH = "Needs a connection to move it to Google Drive's trash.";

export interface DeleteCopy<K extends string = string> {
  title: string;
  /** What it holds (a folder), or null. */
  message: string | null;
  /** Who'd lose something (assemblies placing its parts), or null. */
  warning: string | null;
  choices: DeleteChoice<K>[];
}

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
  /** No connection to Google Drive right now. */
  offline?: boolean;
  /** Of `docs`, how many have a public share link (deleting them stops it). */
  shared?: number;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** Every line of the dialog. Pure, Node-tested. */
export function folderDeleteCopy(f: FolderDeleteFacts): DeleteCopy<"keep" | "all"> {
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
    message: `It holds ${holds}.`,
    warning: joinWarnings(
      f.usedIn.length ? `Parts in it are used in ${quoteList(f.usedIn)}.` : null,
      f.shared
        ? `${f.shared === 1 ? "1 document in it has a public link" : `${f.shared} documents in it have public links`}: deleting everything in it stops ${f.shared === 1 ? "that link" : "them"}.`
        : null,
    ),
    choices: [
      {
        key: "keep",
        label: "Delete folder, keep what's in it",
        note: `${its} up to ${to}${f.drive ? ", on every device" : ""}.`,
      },
      f.drive && f.inDrive > 0 && f.offline
        ? {
            key: "all",
            label: "Delete folder and everything in it",
            note: "Needs a connection to move them to Google Drive's trash.",
            danger: true,
            disabled: true,
          }
        : { key: "all", label: "Delete folder and everything in it", note: everything, danger: true },
    ],
  };
}

const joinWarnings = (...lines: (string | null)[]): string | null => lines.filter(Boolean).join(" ") || null;

const quoteList = (names: string[]) => names.map((n) => `“${n}”`).join(", ");

export interface DocDeleteFacts {
  name: string;
  /** Its copy is in Google Drive (synced, syncing, or in conflict). */
  inDrive: boolean;
  /** Assemblies that place this part (it leaves them with nothing to show). */
  usedIn: string[];
  /** No connection to Google Drive right now. */
  offline?: boolean;
  /** It has a public share link, which deleting it stops. */
  shared?: boolean;
}

/** A document's delete dialog: in Drive, remove it here or delete it
 *  everywhere; otherwise just delete. */
export function docDeleteCopy(d: DocDeleteFacts): DeleteCopy<"remove" | "everywhere" | "delete"> {
  return {
    title: `Delete “${d.name}”?`,
    message: null,
    warning: joinWarnings(
      d.usedIn.length ? `It's used in ${quoteList(d.usedIn)}.` : null,
      d.shared
        ? d.inDrive
          ? "It has a public link. Deleting it everywhere stops the link; removing it from this device doesn't."
          : "It has a public link, which stops working when it's deleted."
        : null,
    ),
    choices: d.inDrive
      ? d.offline
        ? [
            { key: "remove", label: "Remove from this device", note: NEEDS_CONNECTION_TO_CHECK, disabled: true },
            {
              key: "everywhere",
              label: "Delete everywhere",
              note: NEEDS_CONNECTION_TO_TRASH,
              danger: true,
              disabled: true,
            },
          ]
        : [
            { key: "remove", label: "Remove from this device", note: "It stays in Google Drive, ready to open again." },
            {
              key: "everywhere",
              label: "Delete everywhere",
              note: "Also moves it to Google Drive's trash.",
              danger: true,
            },
          ]
      : [{ key: "delete", label: "Delete", note: "This can't be undone.", danger: true }],
  };
}

/** A document only in Google Drive (not on this device). */
export function cloudDeleteCopy(name: string, offline = false, shared = false): DeleteCopy<"trash"> {
  return {
    title: `Delete “${name}”?`,
    message: "It's only in Google Drive, not on this device.",
    warning: shared ? "It has a public link, which stops working when it's deleted." : null,
    choices: [
      offline
        ? { key: "trash", label: "Delete", note: NEEDS_CONNECTION_TO_TRASH, danger: true, disabled: true }
        : { key: "trash", label: "Delete", note: "Moves it to Google Drive's trash.", danger: true },
    ],
  };
}
