import { describe, expect, it } from "vitest";
import { exactLoop, wallsOf, type P2 } from "./exactLoops";
import { gearOutline } from "./gearProfile";
import { currentName, legacyNamesOf, profileWalls } from "../kernel/legacyNames";
import { refsToday } from "./namedIn";
import type { ResolvedFeature } from "../kernel/types";

const ring = (n: number, r: number, c: P2 = [0, 0]): P2[] =>
  Array.from({ length: n }, (_, i) => [
    c[0] + r * Math.cos((2 * Math.PI * i) / n),
    c[1] + r * Math.sin((2 * Math.PI * i) / n),
  ]);
const FRAME = { origin: [0, 0, 0], uAxis: [1, 0, 0], vAxis: [0, 1, 0], normal: [0, 0, 1] } as const;

describe("exactLoop", () => {
  it("reads a loop off one circle as that circle", () => {
    const [c, ...rest] = exactLoop(ring(96, 5), Array(96).fill("c"), () => ({ c: [0, 0], r: 5 }));
    expect(rest).toEqual([]);
    expect(c).toMatchObject({ kind: "circle", r: 5, ccw: true, first: 0, count: 96 });
  });

  it("leaves a polygon somebody drew alone", () => {
    const curves = exactLoop(ring(96, 5), undefined, () => null);
    expect(curves).toHaveLength(96);
    expect(curves.every((c) => c.kind === "line")).toBe(true);
  });

  it("keeps an arc that wraps past the first point whole", () => {
    // A half disc whose outline starts in the middle of its arc.
    const half = Array.from({ length: 9 }, (_, i): P2 => [
      2 * Math.cos((Math.PI * i) / 8),
      2 * Math.sin((Math.PI * i) / 8),
    ]);
    const outline = [...half.slice(4), ...half.slice(0, 4)];
    const ids = ["a", "a", "a", "a", "line", "a", "a", "a", "a"];
    const curves = exactLoop(outline, ids, (id) => (id === "a" ? { c: [0, 0], r: 2 } : null));
    expect(curves.map((c) => [c.kind, c.first, c.count])).toEqual([
      ["line", 4, 1],
      ["arc", 5, 8],
    ]);
  });
});

describe("gear arcs", () => {
  it("tags every edge, and every tagged edge lies on its circle", () => {
    for (const bore of [undefined, { kind: "dflat", diameter: 8, acrossFlat: 7 } as const]) {
      const g = gearOutline(
        { teeth: 17, module: 2, pressureAngle: 20, profileShift: 0, backlash: 0, rootFillet: 0.38 },
        { bore, rotation: 0.3 },
      );
      for (const [loop, tags] of [
        [g.outline, g.arcs.outline] as const,
        ...g.holes.map((h, i) => [h, g.arcs.holes[i]] as const),
      ]) {
        expect(tags).toHaveLength(loop.length);
        tags.forEach((key, i) => {
          if (!key) return;
          const { c, r } = g.arcs.circles.get(key)!;
          for (const p of [loop[i], loop[(i + 1) % loop.length]])
            expect(Math.abs(Math.hypot(p[0] - c[0], p[1] - c[1]) - r)).toBeLessThan(1e-9);
        });
      }
      const curves = exactLoop(g.outline, g.arcs.outline, (k) => g.arcs.circles.get(k) ?? null);
      // Tip, root and two fillets a tooth.
      expect(curves.filter((c) => c.kind === "arc")).toHaveLength(17 * 4);
    }
  });
});

describe("retired names", () => {
  const circle = exactLoop(ring(96, 5), Array(96).fill("c"), () => ({ c: [0, 0], r: 5 }));
  const bore = exactLoop(ring(96, 2), Array(96).fill("b"), () => ({ c: [0, 0], r: 2 }));
  const square: P2[] = [
    [-9, -9],
    [9, -9],
    [9, 9],
    [-9, 9],
  ];
  const sides = exactLoop(square, undefined, () => null);
  const extrude = (outline: typeof circle, holes: (typeof circle)[]): ResolvedFeature =>
    ({
      id: "e",
      type: "extrude",
      profiles: [{ kind: "sketchRegion", outline: [], frame: FRAME, curves: { outline, holes } }],
    }) as unknown as ResolvedFeature;

  it("keeps straight walls' numbers and gives a hole its first strip's", () => {
    const w = wallsOf(sides, [bore]);
    expect(w.outline).toEqual([0, 1, 2, 3]);
    expect(w.holes).toEqual([[4]]);
    expect(w.retired).toEqual([[4, 99, 4]]);
  });

  it("reads every strip of a wall as the wall, and nothing else", () => {
    const legacy = legacyNamesOf([extrude(sides, [bore])]);
    expect(currentName(legacy, "e/side50")).toEqual({ name: "e/side4", converted: true, seam: false });
    expect(currentName(legacy, "e/side50#2").name).toBe("e/side4#2");
    for (const same of ["e/side3", "e/side100", "e/end", "x/side50"])
      expect(currentName(legacy, same)).toEqual({ name: same, converted: false, seam: false });
  });

  it("reads a rim's chords as one edge and a line between strips as none", () => {
    const legacy = legacyNamesOf([extrude(circle, [])]);
    const chords = Array.from({ length: 96 }, (_, i) => [`e/side${i}`, "e/end"].sort().join("∩"));
    const { names, refs } = refsToday(
      legacy,
      [...chords, "e/side7∩e/side8"],
      chords.map((name) => ({ name, length: 1 })),
    );
    expect(names).toEqual(["e/end∩e/side0"]);
    expect(refs).toHaveLength(1);
    expect(currentName(legacy, "e/side7∩e/side8").seam).toBe(true);
  });

  it("retires a gear bore's own names with it", () => {
    const g = gearOutline(
      { teeth: 20, module: 2, pressureAngle: 20, profileShift: 0, backlash: 0, rootFillet: 0 },
      { bore: { kind: "dflat", diameter: 8, acrossFlat: 7 } },
    );
    const at = (k: string) => g.arcs.circles.get(k) ?? null;
    const walls = profileWalls({
      kind: "sketchRegion",
      outline: g.outline,
      holes: g.holes,
      edgeNames: g.edgeNames,
      frame: FRAME,
      curves: {
        outline: exactLoop(g.outline, g.arcs.outline, at),
        holes: g.holes.map((h, i) => exactLoop(h, g.arcs.holes[i], at)),
      },
    } as unknown as Parameters<typeof profileWalls>[0])!;
    expect([...walls.holes[0]].sort()).toEqual(["bore0", "boreFlat"]);
    const legacy = { e: walls.retired };
    expect(currentName(legacy, "e/bore17").name).toBe("e/bore0");
    expect(currentName(legacy, "e/boreFlat").name).toBe("e/boreFlat");
  });
});
