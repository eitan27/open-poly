/** One error or warning, as an IssueMark's card shows it. */
export interface Issue {
  key: string;
  /** What it's about: a feature's, variable's or mate's name. */
  title: string;
  /** What sort of thing that is ("Extrude", "Variable"). */
  kind?: string;
  message: string;
  /** Take the user to it. */
  onShow?: () => void;
}

/** Issues as copied, a line each: named, so they read on their own in a bug
 *  report or a chat. The kind is left out where the name already says it. */
export function issuesText(issues: Issue[]): string {
  return issues
    .map(({ title, kind, message }) => {
      const said = !kind || title.toLowerCase().includes(kind.toLowerCase());
      return `${title}${said ? "" : ` (${kind})`}: ${message}`;
    })
    .join("\n");
}
