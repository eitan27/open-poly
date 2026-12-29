import { describe, expect, it } from "vitest";
import { createDocument } from "../document/document";
import type { Document, SketchEntity } from "../document/types";
import type { ShapeMeshPayload } from "../kernel/types";
import { edgeCurve, edgeCurveRef, resolveCurve, sketchCurves } from "./partCurves";
import { PathCurve } from "./path";

const doc = (entities: SketchEntity[], more: unknown[] = []): Document => {
  const features = [
    {
      id: "s",
      name: "Sketch 1",
      type: "sketch",
      suppressed: false,
      plane: { kind: "datum", id: "plane-front" },
      entities,
      constraints: [],
    },
    ...more,
  ] as Document["features"];
  return { ...createDocument(), features, rollbackIndex: features.length };
};
const line = (id: string, a: [number, number], b: [number, number]): SketchEntity => ({ type: "line", id, a, b });

describe("a sketch's curves", () => {
  it("joins lines, arcs and splines into runs, whichever way each was drawn", () => {
    const curves = sketchCurves(
      doc([
        line("a", [0, 0], [50, 0]),
        { type: "arc", id: "b", c: [50, 20], r: 20, start: -Math.PI / 2, end: 0 },
        line("c", [70, 60], [70, 20]),
        { type: "circle", id: "o", c: [200, 0], r: 10 },
        { type: "point", id: "p", p: [1, 1] },
      ]),
      "body",
    );
    expect(curves.map((c) => c.label)).toEqual(["Sketch 1 · curve", "Sketch 1 · circle"]);
    expect([...curves[0].entityIds].sort()).toEqual(["a", "b", "c"]);
    expect(new PathCurve(curves[0].cubics).length).toBeCloseTo(50 + 10 * Math.PI + 40, 3);
    expect(new PathCurve(curves[1].cubics).length).toBeCloseTo(20 * Math.PI, 3);
  });

  it("stops where three meet", () => {
    const curves = sketchCurves(
      doc([line("a", [0, 0], [9, 0]), line("b", [9, 0], [9, 9]), line("c", [9, 0], [20, 0])]),
      "x",
    );
    expect(curves).toHaveLength(3);
  });

  it("goes along when the part was moved after", () => {
    const move = {
      id: "t",
      name: "Move",
      type: "transform",
      suppressed: false,
      targetId: "body",
      tx: "10",
      ty: "0",
      tz: "5",
      angle: "0",
      axis: "z",
      pivot: [0, 0, 0],
      copy: false,
      scale: "1",
    };
    const body = {
      id: "body",
      name: "Box",
      type: "primitive",
      kind: "box",
      params: { width: "5", depth: "5", height: "5" },
      suppressed: false,
      color: 0,
      opacity: 1,
    };
    const at = (part: string) => sketchCurves(doc([line("a", [0, 0], [9, 0])], [body, move]), part)[0].cubics[0];
    const [still, moved] = [at("other"), at("body")];
    expect(moved[0].map((v, i) => v - still[0][i]).map((v) => Math.round(v * 1e6) / 1e6 + 0)).toEqual([10, 0, 5]);
  });

  it("is found by its entity, else by where it was, else said to be gone", () => {
    const d = doc([
      {
        type: "spline",
        id: "e",
        points: [
          [0, 0],
          [20, 10],
          [40, 0],
        ],
      },
    ]);
    const part = { mesh: {} as ShapeMeshPayload, curves: () => sketchCurves(d, "x") };
    const ref = { kind: "sketch", sketchId: "s", entityId: "e" } as const;
    expect(resolveCurve(part, ref)).toMatchObject({ rematched: false });
    const old = { ...ref, entityId: "gone" };
    expect(resolveCurve(part, old)).toMatch(/gone/);
    const center = part.curves()[0].cubics[1][0];
    expect(resolveCurve(part, { ...old, center })).toMatchObject({ rematched: true });
  });
});

describe("an edge chain's curve", () => {
  const mesh = (chord: number) => {
    const lines: number[] = [];
    const n = 90 / chord;
    const p = (i: number) => [
      30 * Math.cos((i * chord * Math.PI) / 180),
      30 * Math.sin((i * chord * Math.PI) / 180),
      0,
    ];
    // Two edges in one chain: a straight run-in, then the arc.
    lines.push(30, -40, 0, 30, 0, 0);
    for (let i = 0; i < n; i++) lines.push(...p(i), ...p(i + 1));
    return {
      faces: {},
      edges: {
        lines: new Float32Array(lines),
        edgeGroups: [
          { start: 0, count: 2, edgeId: 1, name: "e1", chainId: 7 },
          { start: 2, count: 2 * n, edgeId: 2, name: "e2", chainId: 7 },
        ],
      },
    } as unknown as ShapeMeshPayload;
  };

  it("runs along the whole chain, smoother than its chords", () => {
    const m = mesh(15);
    const c = new PathCurve(edgeCurve(m.edges, 2)!);
    expect(c.length).toBeCloseTo(40 + 15 * Math.PI, 0);
    const ref = edgeCurveRef(m, 1)!;
    expect(resolveCurve({ mesh: m }, { ...ref, name: "renamed" })).toMatchObject({ rematched: true });
  });
});
