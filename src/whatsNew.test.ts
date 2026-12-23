import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { boldRuns, entryKey, newSince, parseWhatsNew, sinceLastVisit, type WhatsNewEntry } from "./whatsNew";

const nov: WhatsNewEntry = {
  date: "2026-11-05",
  items: ["Sync documents with Google Drive", "Improved mobile device support"],
};
const oct: WhatsNewEntry = { date: "2026-10-23", items: ["Work offline after your first visit"] };

describe("whatsNew", () => {
  it("the repo's whatsnew.json is valid", () => {
    expect(() => parseWhatsNew(JSON.parse(readFileSync("whatsnew.json", "utf8")))).not.toThrow();
  });

  it("rejects malformed entries", () => {
    expect(() => parseWhatsNew({})).toThrow(/array/);
    expect(() => parseWhatsNew([{ date: "5 Nov", items: ["x"] }])).toThrow(/YYYY-MM-DD/);
    expect(() => parseWhatsNew([{ date: "2026-11-05", items: [] }])).toThrow(/non-empty/);
    expect(() => parseWhatsNew([{ date: "2026-11-05", items: ["  "] }])).toThrow(/non-empty/);
  });

  it("shows only what this tab's bundle didn't have, newest first", () => {
    const texts = (a: WhatsNewEntry[], b: WhatsNewEntry[]) => newSince(a, b).map((i) => i.text);
    expect(texts([nov, oct], [oct])).toEqual(nov.items);
    expect(texts([nov, oct], [])).toEqual([...nov.items, ...oct.items]);
  });

  it("a deploy with no new entry has nothing to show (the plain banner)", () => {
    expect(newSince([nov, oct], [nov, oct])).toEqual([]);
    expect(newSince([], [])).toEqual([]);
  });

  it("takes bold phrases that appear in the entry's items, and nothing else", () => {
    expect(parseWhatsNew([{ date: "2026-11-13", items: ["Assemblies: mates"], bold: ["Assemblies"] }])[0].bold).toEqual(
      ["Assemblies"],
    );
    expect(() => parseWhatsNew([{ date: "2026-11-13", items: ["Assemblies"], bold: ["Sketch"] }])).toThrow(/bold/);
    expect(() => parseWhatsNew([{ date: "2026-11-13", items: ["Assemblies"], bold: "Assemblies" }])).toThrow(/bold/);
  });

  it("gives each item the bold phrases in it", () => {
    const e: WhatsNewEntry = {
      date: "2026-11-13",
      items: ["Assemblies: mates", "Press New → Assembly"],
      bold: ["Assemblies", "New → Assembly"],
    };
    expect(newSince([e], [])).toEqual([
      { text: "Assemblies: mates", bold: ["Assemblies"] },
      { text: "Press New → Assembly", bold: ["New → Assembly"] },
    ]);
  });

  it("an entry's bold doesn't change which entries a tab already has", () => {
    // Tabs on builds before `bold` know the entry without it: still the same entry.
    const e: WhatsNewEntry = { date: "2026-11-13", items: ["Assemblies"], bold: ["Assemblies"] };
    expect(newSince([e], [{ date: e.date, items: e.items }])).toEqual([]);
  });

  describe("a try line", () => {
    const rack: WhatsNewEntry = {
      date: "2026-12-01",
      items: ["Rack and pinion: a straight toothed rack"],
      try: "Press G and pick Rack as the type",
      bold: ["Rack and pinion", " G "],
    };

    it("in a tab still on the old build, follows a Refresh link, lower-cased", () => {
      expect(newSince([rack], [])).toEqual([
        { text: "Rack and pinion: a straight toothed rack", bold: ["Rack and pinion"] },
        { text: "press G and pick Rack as the type", bold: [" G "], refresh: true },
      ]);
    });

    it("on a page already running the new build, reads as written", () => {
      expect(sinceLastVisit([rack], [], true).items).toEqual([
        { text: "Rack and pinion: a straight toothed rack", bold: ["Rack and pinion"] },
        { text: "Press G and pick Rack as the type", bold: [" G "] },
      ]);
    });

    it("a bold phrase that starts it is lowered with it", () => {
      const e: WhatsNewEntry = { date: "2026-12-01", items: ["Threads"], try: "Press J to cut one", bold: ["Press J"] };
      expect(newSince([e], [])[1]).toEqual({ text: "press J to cut one", bold: ["press J"], refresh: true });
    });

    it("isn't part of the entry's key, and bold may sit in it", () => {
      expect(entryKey(rack)).toBe(entryKey({ date: rack.date, items: rack.items }));
      expect(parseWhatsNew([rack])[0]).toEqual(rack);
    });

    it("must be a line of text", () => {
      expect(() => parseWhatsNew([{ date: "2026-12-01", items: ["x"], try: "  " }])).toThrow(/try/);
      expect(() => parseWhatsNew([{ date: "2026-12-01", items: ["x"], try: 3 }])).toThrow(/try/);
    });
  });

  it("puts an icon on the line that has its phrase, and rejects one with no place", () => {
    const icon = { after: "the robot", name: "agent" };
    const entry = { date: "2026-12-23", items: ["Agents"], try: "Click the robot button", icon };
    expect(newSince(parseWhatsNew([entry]), [])).toEqual([
      { text: "Agents", bold: [] },
      { text: "click the robot button", bold: [], icon, refresh: true },
    ]);
    expect(() => parseWhatsNew([{ ...entry, icon: { after: "the cat", name: "agent" } }])).toThrow(/icon/);
    expect(() => parseWhatsNew([{ ...entry, icon: null }])).toThrow(/icon/);
  });

  it("cuts text into bold and plain runs", () => {
    expect(boldRuns("Assemblies: join parts", ["Assemblies"])).toEqual([
      { text: "Assemblies", bold: true },
      { text: ": join parts", bold: false },
    ]);
    expect(boldRuns("Just press New → Assembly and insert", ["New → Assembly"])).toEqual([
      { text: "Just press ", bold: false },
      { text: "New → Assembly", bold: true },
      { text: " and insert", bold: false },
    ]);
    expect(boldRuns("plain", [])).toEqual([{ text: "plain", bold: false }]);
  });

  describe("since the last visit", () => {
    it("a first visit shows nothing, and records what's there", () => {
      expect(sinceLastVisit([nov, oct], null)).toEqual({ items: [], seen: [entryKey(nov), entryKey(oct)] });
    });
    it("someone who used the app before the record existed gets the newest entry", () => {
      expect(sinceLastVisit([nov, oct], null, true)).toEqual({
        items: nov.items.map((text) => ({ text, bold: [] })),
        seen: [entryKey(nov), entryKey(oct)],
      });
    });
    it("a later visit shows the entries added since, once", () => {
      const first = sinceLastVisit([oct], null);
      const second = sinceLastVisit([nov, oct], first.seen);
      expect(second.items.map((i) => i.text)).toEqual(nov.items);
      expect(sinceLastVisit([nov, oct], second.seen).items).toEqual([]);
    });
    it("a returning visitor gets every entry since the record shipped, not just the newest", () => {
      const asm: WhatsNewEntry = { date: "2026-11-13", items: ["Assemblies"] };
      const gears: WhatsNewEntry = { date: "2026-11-20", items: ["Gears"] };
      expect(sinceLastVisit([gears, asm, nov, oct], null, true).items.map((i) => i.text)).toEqual([
        "Gears",
        "Assemblies",
      ]);
      // An entry from the record's own day counts, even when it's the second.
      const sameDay: WhatsNewEntry = { date: "2026-11-13", items: ["Gears"] };
      expect(sinceLastVisit([sameDay, asm, nov], null, true).items.map((i) => i.text)).toEqual(["Gears", "Assemblies"]);
    });
    it("bolds a phrase with its spaces, so a lone letter key only matches as a word", () => {
      expect(boldRuns("Gears: press G to try", [" G "])).toEqual([
        { text: "Gears: press", bold: false },
        { text: " G ", bold: true },
        { text: "to try", bold: false },
      ]);
    });
    it("carries each item's bold phrases", () => {
      const e: WhatsNewEntry = { date: "2026-11-13", items: ["Assemblies: mates"], bold: ["Assemblies"] };
      expect(sinceLastVisit([e, oct], [entryKey(oct)]).items).toEqual([
        { text: "Assemblies: mates", bold: ["Assemblies"] },
      ]);
    });
  });
});
