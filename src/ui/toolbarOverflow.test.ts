import { describe, expect, it } from "vitest";
import {
  fitCount,
  fitLabels,
  splitFace,
  matchScore,
  nextEnabledIndex,
  searchRows,
  toRows,
  type ToolbarItem,
  type ToolbarRow,
} from "./toolbarOverflow";

const noop = () => {};

function items(): ToolbarItem[] {
  return [
    { id: "sketch", icon: "✎", label: "Sketch", shortcut: "S", title: "Start a sketch", onSelect: noop },
    {
      id: "body",
      icon: "◧",
      label: "Body",
      shortcut: "N",
      title: "New body",
      keywords: ["primitive"],
      onSelect: noop,
      choices: [
        { id: "box", label: "Box", onSelect: noop },
        { id: "cylinder", label: "Cylinder", onSelect: noop },
      ],
    },
    { id: "extrude", icon: "⬆", label: "Extrude", shortcut: "E", title: "Extrude", disabled: true, onSelect: noop },
    {
      id: "chamfer",
      icon: "◣",
      label: "Chamfer",
      shortcut: "C",
      title: "Chamfer",
      keywords: ["bevel"],
      onSelect: noop,
    },
  ];
}

function row(label: string, keywords: string[] = [], disabled = false): ToolbarRow {
  return { id: label, itemId: label, icon: "", label, title: label, disabled, keywords, onSelect: noop };
}

describe("fitCount", () => {
  it("keeps every button when they fit beside the always-present More button", () => {
    // More (60) + 3 × (4 gap + 50) = 222
    expect(fitCount([50, 50, 50], 4, 222, 60)).toBe(3);
  });

  it("reserves room for the More button even when the buttons alone would fit", () => {
    // 158 would hold all three buttons on their own (3×50 + 2×4), but More is
    // always on the bar, so only one 50px button fits beside it.
    expect(fitCount([50, 50, 50], 4, 158, 60)).toBe(1);
  });

  it("reserves room for the More button once anything overflows", () => {
    // 157 available: More (60 + gap) is reserved and only one 50px button fits
    // alongside it (60 + 4 + 50 = 114).
    expect(fitCount([50, 50, 50], 4, 157, 60)).toBe(1);
    // A narrower More button buys back room for a second real button.
    expect(fitCount([50, 50, 50], 4, 157, 40)).toBe(2);
  });

  it("hides everything when even one button cannot share the row with More", () => {
    expect(fitCount([50, 50], 4, 80, 60)).toBe(0);
  });

  it("tolerates sub-pixel measurement error", () => {
    // 60 More + 2 × (4 + 50.2) = 168.4, just over the 168.3 available.
    expect(fitCount([50.2, 50.2], 4, 168.3, 60)).toBe(2);
  });

  it("handles an empty toolbar", () => {
    expect(fitCount([], 4, 100, 60)).toBe(0);
  });
});

describe("toRows", () => {
  it("flattens dropdown choices into one searchable row each", () => {
    const rows = toRows(items());
    expect(rows.map((r) => r.label)).toEqual(["Sketch", "Body ▸ Box", "Body ▸ Cylinder", "Extrude", "Chamfer"]);
    // Choice rows keep the parent item's identity so the flyout knows whether
    // the button they came from is currently hidden.
    expect(rows[1].itemId).toBe("body");
    expect(rows[1].id).toBe("body/box");
  });

  it("propagates the parent's disabled state to its choices", () => {
    const disabledParent: ToolbarItem[] = [
      {
        id: "body",
        icon: "◧",
        label: "Body",
        title: "New body",
        disabled: true,
        onSelect: noop,
        choices: [{ id: "box", label: "Box", onSelect: noop }],
      },
    ];
    expect(toRows(disabledParent)[0].disabled).toBe(true);
  });

  it("replaces the parent row for a choicesSearchOnly item, exactly like a dropdown", () => {
    const transform: ToolbarItem[] = [
      {
        id: "transform",
        icon: "✥",
        label: "Transform",
        title: "Transform a body",
        onSelect: noop,
        choicesSearchOnly: true,
        choices: [
          { id: "move", label: "Move", onSelect: noop },
          { id: "rotate", label: "Rotate", onSelect: noop },
        ],
      },
    ];
    const rows = toRows(transform);
    expect(rows.map((r) => r.label)).toEqual(["Transform ▸ Move", "Transform ▸ Rotate"]);
    // Every row still points back at the button, so the flyout's default
    // listing shows them only when Transform itself is off the bar.
    expect(rows.every((r) => r.itemId === "transform")).toBe(true);
  });

  it("gives a choice the parent's keywords plus its own", () => {
    const withKeywords: ToolbarItem[] = [
      {
        id: "transform",
        icon: "✥",
        label: "Transform",
        title: "Transform a body",
        keywords: ["place"],
        onSelect: noop,
        choices: [
          { id: "rotate", label: "Rotate", keywords: ["spin"], onSelect: noop },
          { id: "scale", label: "Scale", keywords: ["resize"], onSelect: noop },
        ],
      },
    ];
    const rows = toRows(withKeywords);
    expect(rows[0].keywords).toEqual(["place", "spin"]);
    // "spin" belongs to Rotate alone — it must not drag Scale along with it.
    expect(rows[1].keywords).toEqual(["place", "resize"]);
  });

  it("lets a choice override the derived tooltip", () => {
    const titled: ToolbarItem[] = [
      {
        id: "transform",
        icon: "✥",
        label: "Transform",
        title: "Transform (T): move / rotate / scale a body",
        onSelect: noop,
        choices: [
          { id: "move", label: "Move", title: "Move (Transform): move a body", onSelect: noop },
          { id: "scale", label: "Scale", onSelect: noop },
        ],
      },
    ];
    const rows = toRows(titled);
    expect(rows[0].title).toBe("Move (Transform): move a body");
    expect(rows[1].title).toBe("Transform (T): move / rotate / scale a body — Scale");
  });
});

describe("matchScore", () => {
  it("ranks a label prefix above a word match above a bare substring", () => {
    expect(matchScore(row("Extrude"), "ex")).toBe(0);
    expect(matchScore(row("Body ▸ Cylinder"), "cyl")).toBe(1);
    expect(matchScore(row("Chamfer"), "amf")).toBe(2);
  });

  it("matches keywords below label text", () => {
    const chamfer = row("Chamfer", ["bevel"]);
    expect(matchScore(chamfer, "bev")).toBe(3);
    expect(matchScore(row("Boolean", ["subtract"]), "btrac")).toBe(4);
  });

  it("falls back to a subsequence so abbreviations still hit", () => {
    expect(matchScore(row("Fillet"), "flt")).toBe(5);
  });

  it("rejects a non-match", () => {
    expect(matchScore(row("Fillet"), "zq")).toBeNull();
  });

  it("is case-insensitive and ignores surrounding whitespace", () => {
    expect(matchScore(row("Revolve"), "  REV ")).toBe(0);
  });
});

describe("searchRows", () => {
  const rows = toRows(items());

  it("returns everything, in order, for an empty query", () => {
    expect(searchRows(rows, "  ")).toEqual(rows);
  });

  it("orders best match first and keeps toolbar order within a tier", () => {
    const hits = searchRows(rows, "b");
    // "Body ▸ Box"/"Body ▸ Cylinder" start with b; "Chamfer" only via bevel.
    expect(hits.map((r) => r.label)).toEqual(["Body ▸ Box", "Body ▸ Cylinder", "Chamfer"]);
  });

  it("drops non-matching rows", () => {
    expect(searchRows(rows, "cylinder").map((r) => r.label)).toEqual(["Body ▸ Cylinder"]);
  });

  it("keeps disabled tools in the results (they're discoverable, just not usable)", () => {
    expect(searchRows(rows, "extrude").map((r) => r.disabled)).toEqual([true]);
  });
});

describe("nextEnabledIndex", () => {
  const rows = [row("a"), row("b", [], true), row("c")];

  it("skips disabled rows going down and wraps at the end", () => {
    expect(nextEnabledIndex(rows, 0, 1)).toBe(2);
    expect(nextEnabledIndex(rows, 2, 1)).toBe(0);
  });

  it("skips disabled rows going up and wraps at the start", () => {
    expect(nextEnabledIndex(rows, 2, -1)).toBe(0);
    expect(nextEnabledIndex(rows, 0, -1)).toBe(2);
  });

  it("starts at the first/last enabled row when nothing is active", () => {
    expect(nextEnabledIndex(rows, -1, 1)).toBe(0);
    expect(nextEnabledIndex(rows, -1, -1)).toBe(2);
  });

  it("returns -1 when nothing is selectable", () => {
    expect(nextEnabledIndex([], 0, 1)).toBe(-1);
    expect(nextEnabledIndex([row("a", [], true)], -1, 1)).toBe(-1);
  });
});

describe("fitLabels", () => {
  // Five buttons: 100px with a label, 30px without, 4px gaps, a 30px More.
  const full = [100, 100, 100, 100, 100];
  const compact = [30, 30, 30, 30, 30];
  const fit = (available: number, drop = true) => fitLabels(full, compact, 4, available, 30, drop);

  it("keeps every label when the full row fits", () => {
    expect(fit(550)).toEqual({ visible: 5, compactFrom: 5 });
  });

  it("drops labels one button at a time from the right", () => {
    // Full row needs 30 + 5×104 = 550; each dropped label saves 70.
    expect(fit(549)).toEqual({ visible: 5, compactFrom: 4 });
    expect(fit(480)).toEqual({ visible: 5, compactFrom: 4 });
    expect(fit(479)).toEqual({ visible: 5, compactFrom: 3 });
    expect(fit(200)).toEqual({ visible: 5, compactFrom: 0 });
  });

  it("only moves buttons into More once every button is compact", () => {
    // All compact needs 30 + 5×34 = 200.
    expect(fit(199)).toEqual({ visible: 4, compactFrom: 0 });
    expect(fit(64)).toEqual({ visible: 1, compactFrom: 0 });
    expect(fit(10)).toEqual({ visible: 0, compactFrom: 0 });
  });

  it("is plain overflow, labels kept, without dropLabels", () => {
    expect(fit(549, false)).toEqual({ visible: 4, compactFrom: 5 });
    expect(fit(200, false)).toEqual({ visible: 1, compactFrom: 5 });
  });
});

describe("split buttons", () => {
  const ran: string[] = [];
  const used: string[] = [];
  const tool = (id: string, label: string): ToolbarItem => ({
    id,
    icon: id,
    label,
    shortcut: label[0],
    title: label,
    onSelect: () => ran.push(id),
  });
  const split: ToolbarItem = {
    id: "form",
    icon: "",
    label: "Revolve",
    title: "",
    onSelect: noop,
    variants: [tool("revolve", "Revolve"), tool("sweep", "Sweep"), tool("loft", "Loft")],
    onVariantUsed: (id) => used.push(id),
  };

  it("shows the first tool on its face until another is used", () => {
    expect(splitFace(split).id).toBe("revolve");
    expect(splitFace({ ...split, faceId: "loft" }).id).toBe("loft");
    expect(splitFace({ ...split, faceId: "gone" }).id).toBe("revolve");
  });

  it("gives every tool its own searchable row, owned by the split button", () => {
    const rows = toRows([split]);
    expect(rows.map((r) => [r.id, r.itemId, r.label, r.shortcut])).toEqual([
      ["form/revolve", "form", "Revolve", "R"],
      ["form/sweep", "form", "Sweep", "S"],
      ["form/loft", "form", "Loft", "L"],
    ]);
    expect(searchRows(rows, "sweep")[0].id).toBe("form/sweep");
  });

  it("running a row runs that tool and records it as the one used last", () => {
    toRows([split])[2].onSelect();
    expect(ran).toEqual(["loft"]);
    expect(used).toEqual(["loft"]);
  });
});
