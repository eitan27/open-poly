// "What's new" for the update banner (pure, Node-tested). The list is written
// by hand in /whatsnew.json — one short user-facing line per feature, newest
// entry first — and the build bakes it into the bundle AND serves it in
// /version.json. An open tab can't know what a newer deploy added, so it reads
// the served list and shows the entries its own bundle didn't have.
//
// Bold is a separate `bold` list of phrases, not markup in the text: tabs on
// builds from before it existed render items as plain text, and would show
// "**…**" literally. They ignore the extra field and show the text unbolded.

export interface WhatsNewEntry {
  /** YYYY-MM-DD the entry was added. */
  date: string;
  items: string[];
  /** How to try it, e.g. "Press G and pick Rack as the type". A page already
   *  running the new build shows it as written; a tab still on the old one (the
   *  update banner) shows "Refresh the page and press G …", the refresh a link.
   *  Not part of the entry's key, and builds from before it ignore it. */
  try?: string;
  /** Phrases to bold wherever they appear in this entry's items (or try). */
  bold?: string[];
  icon?: WhatsNewIcon;
}

/** A button's icon, drawn after a phrase of the entry's items or try line. Like
 *  `bold`, builds that don't know it (or its name) show the text without. */
export interface WhatsNewIcon {
  after: string;
  /** One of ICONS in ui/WhatsNewLine.tsx. */
  name: string;
}

/** One line of the banner: its text and the phrases in it to bold. `refresh`
 *  puts a "Refresh the page and" link before it (a try line in a stale tab). */
export interface WhatsNewItem {
  text: string;
  bold: string[];
  icon?: WhatsNewIcon;
  refresh?: true;
}

/** Validate /whatsnew.json at build time: a malformed file fails the build
 *  rather than shipping a banner that can't render. */
export function parseWhatsNew(raw: unknown): WhatsNewEntry[] {
  if (!Array.isArray(raw)) throw new Error("whatsnew.json must be an array of entries");
  return raw.map((e, i) => {
    const entry = e as Partial<WhatsNewEntry>;
    if (typeof entry.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(entry.date)) {
      throw new Error(`whatsnew.json entry ${i}: "date" must be YYYY-MM-DD`);
    }
    if (
      !Array.isArray(entry.items) ||
      !entry.items.length ||
      entry.items.some((t) => typeof t !== "string" || !t.trim())
    ) {
      throw new Error(`whatsnew.json entry ${i}: "items" must be a non-empty list of text`);
    }
    const items = entry.items.map((t) => t.trim());
    if (entry.try !== undefined && (typeof entry.try !== "string" || !entry.try.trim())) {
      throw new Error(`whatsnew.json entry ${i}: "try" must be a line of text`);
    }
    const tryLine = entry.try?.trim();
    const out: WhatsNewEntry = { date: entry.date, items, ...(tryLine ? { try: tryLine } : {}) };
    const lines = tryLine ? [...items, tryLine] : items;
    if (entry.icon !== undefined) {
      const { after, name } = entry.icon ?? {};
      if (typeof name !== "string" || typeof after !== "string" || !after || !lines.some((t) => t.includes(after))) {
        throw new Error(`whatsnew.json entry ${i}: "icon" needs a name, and an "after" phrase from one of its lines`);
      }
      out.icon = { after, name };
    }
    if (entry.bold === undefined) return out;
    if (
      !Array.isArray(entry.bold) ||
      entry.bold.some((b) => typeof b !== "string" || !b.trim() || !lines.some((t) => t.includes(b)))
    ) {
      throw new Error(`whatsnew.json entry ${i}: each "bold" phrase must appear in one of its items or its try line`);
    }
    return { ...out, bold: entry.bold };
  });
}

/** An entry's identity: its date and text, not its bold (which builds from
 *  before `bold` don't see). */
export const entryKey = (e: WhatsNewEntry) => `${e.date}|${e.items.join("|")}`;
const key = entryKey;

const lineOf = (text: string, bold: string[] = [], icon?: WhatsNewIcon): WhatsNewItem => ({
  text,
  bold: bold.filter((b) => text.includes(b)),
  ...(icon && text.includes(icon.after) ? { icon } : {}),
});
const lowerFirst = (t: string) => t.charAt(0).toLowerCase() + t.slice(1);

/** An entry's lines. `stale`: this tab still runs the old build (the update
 *  banner), so the try line follows "Refresh the page and" — its first letter
 *  lowered, and a bold phrase that starts it with it. */
const itemsOf = (entries: WhatsNewEntry[], stale = false): WhatsNewItem[] =>
  entries.flatMap((e) => {
    const lines = e.items.map((text) => lineOf(text, e.bold, e.icon));
    if (!e.try) return lines;
    if (!stale) return [...lines, lineOf(e.try, e.bold, e.icon)];
    const bold = (e.bold ?? []).map((b) => (e.try!.startsWith(b) ? lowerFirst(b) : b));
    return [...lines, { ...lineOf(lowerFirst(e.try), bold, e.icon), refresh: true as const }];
  });

/** The items in `served` (the deployed list) that `known` (this tab's own
 *  bundle) didn't have, newest first. Empty when a deploy added no entry —
 *  the banner then reads as it always did. */
export function newSince(served: WhatsNewEntry[], known: WhatsNewEntry[]): WhatsNewItem[] {
  const seen = new Set(known.map(key));
  return itemsOf(
    served.filter((e) => !seen.has(key(e))),
    true,
  );
}

/** The day the since-last-visit record shipped (with the assemblies entry). */
export const RECORD_SINCE = "2026-11-13";

/** For a page just loaded: the items of `entries` (this build's list) the
 *  visitor hasn't seen, and the seen keys to store for next time. `seen` is
 *  what was stored, or null when nothing was. With nothing stored, a first
 *  visit shows nothing (all of it is new to them) and only records what's
 *  there now; but someone who used the app before this record existed
 *  (`returning`) last loaded a build from before `recordSince`, so they get
 *  every entry from that day on — and always the newest. */
export function sinceLastVisit(
  entries: WhatsNewEntry[],
  seen: string[] | null,
  returning = false,
  recordSince = RECORD_SINCE,
): { items: WhatsNewItem[]; seen: string[] } {
  const keys = entries.map(key);
  if (seen === null && !returning) return { items: [], seen: keys };
  const had = new Set(seen ?? entries.filter((e, i) => i > 0 && e.date < recordSince).map(key));
  return { items: itemsOf(entries.filter((e) => !had.has(key(e)))), seen: keys };
}

/** `text` cut into runs, each bold or not, for the phrases in `bold`. */
export function boldRuns(text: string, bold: string[]): { text: string; bold: boolean }[] {
  const runs: { text: string; bold: boolean }[] = [];
  let rest = text;
  while (rest) {
    // The earliest phrase next; the longer one where two start together.
    let at = -1;
    let hit = "";
    for (const b of bold) {
      const i = rest.indexOf(b);
      if (i >= 0 && (at < 0 || i < at || (i === at && b.length > hit.length))) [at, hit] = [i, b];
    }
    if (at < 0) {
      runs.push({ text: rest, bold: false });
      break;
    }
    if (at > 0) runs.push({ text: rest.slice(0, at), bold: false });
    runs.push({ text: hit, bold: true });
    rest = rest.slice(at + hit.length);
  }
  return runs;
}
