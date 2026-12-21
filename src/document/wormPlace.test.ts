import { describe, expect, it } from "vitest";
import { addGear, createDocument, evaluateVariables, resolveDocument } from "./document";
import {
  bakeWorm,
  DEFAULT_GEAR_SETTINGS,
  resolveGear,
  WORM_DEFAULTS,
  WORM_WHEEL_DEFAULTS,
  wheelSlideRange,
  type GearSettings,
} from "./gear";
import type { SketchPlaneRef } from "./planes";
import type { Document, GearFeature } from "./types";
import { wormInside, wormMesh, wormWheelMesh } from "../geom/worm";
import { add, cross, dot, scale, sub, type Vec3 } from "../geom/gearAlign";

const FRONT: SketchPlaneRef = { kind: "datum", id: "plane-front" };
const TOP: SketchPlaneRef = { kind: "datum", id: "plane-top" };

function pair(
  wormOver: Partial<GearSettings> = {},
  wormParams: Partial<GearSettings["params"]> = {},
  wheelParams: Partial<GearSettings["params"]> = {},
  plane: SketchPlaneRef = FRONT,
) {
  let doc: Document = createDocument();
  const w = addGear(doc, plane, {
    ...DEFAULT_GEAR_SETTINGS,
    gearType: "worm",
    ...wormOver,
    params: { ...DEFAULT_GEAR_SETTINGS.params, ...WORM_DEFAULTS, module: "1", wormDiameter: "16", ...wormParams },
  });
  doc = w.doc;
  const h = addGear(doc, plane, {
    ...DEFAULT_GEAR_SETTINGS,
    gearType: "wormWheel",
    meshWith: w.id,
    placeBeside: true,
    params: { ...DEFAULT_GEAR_SETTINGS.params, ...WORM_WHEEL_DEFAULTS, teeth: "20", thickness: "10", ...wheelParams },
  });
  doc = h.doc;
  const scope = evaluateVariables(doc.variables).scope;
  const frames = resolveDocument(doc).planeFrames;
  const g = (id: string) => doc.features.find((f) => f.id === id) as GearFeature;
  return {
    doc,
    worm: bakeWorm(doc, g(w.id), scope, frames),
    wheel: bakeWorm(doc, g(h.id), scope, frames),
    ids: [w.id, h.id],
  };
}

/** Wheel vertices (world) inside the worm, the worm thinned by 0.02 mm. */
function overlaps(p: ReturnType<typeof pair>): number {
  const { worm, wheel } = p;
  const m = wormWheelMesh(wheel.wheel!);
  const wy = cross(wheel.axis, wheel.u);
  const ey = cross(worm.axis, worm.u);
  const inside = wormInside(worm.worm, -0.02);
  let n = 0;
  for (const [x, y, z] of m.vertices) {
    const pW: Vec3 = add(add(add(wheel.origin, scale(wheel.u, x)), scale(wy, y)), scale(wheel.axis, z));
    const r = sub(pW, worm.origin);
    const zl = dot(r, worm.axis);
    if (zl < 0 || zl > worm.length!) continue;
    if (inside(dot(r, worm.u), dot(r, ey), zl)) n++;
  }
  return n;
}

describe("worm and wheel, placed", () => {
  it("the worm mesh is the worm wormInside describes", () => {
    const w = { module: 1.5, starts: 2, pitchDiameter: 18, pressureAngle: 20 };
    const m = wormMesh({ ...w, length: 30 });
    // ±0.05 mm: a facet's chord sags a few hundredths off the true helix
    // (64 facets a turn), which shows where the end caps clip the flanks.
    const fat = wormInside(w, 0.1);
    const thin = wormInside(w, -0.1);
    let outside = 0;
    let deep = 0;
    for (const [x, y, z] of m.vertices) {
      const r = Math.hypot(x, y);
      if (r < 1e-9) continue;
      const k = (r - 1e-6) / r; // a hair inside its radius
      if (!fat(x * k, y * k, z)) outside++;
      const rho = Math.hypot(x, y);
      // Flank vertices lie on the thinned thread's edge, not deep inside it.
      if (rho > 9 + 1.5 - 2.25 * 1.5 + 0.05 && rho < 9 + 1.5 - 0.05 && thin(x, y, z)) deep++;
    }
    expect(outside).toBe(0);
    expect(deep).toBe(0);
  });
  for (const [label, over, wp, hp, plane] of [
    ["plain", {}, {}, {}, FRONT],
    ["worm turned 37°, wheel at 120°, slid 3 mm", {}, { rotation: "37" }, { placeAngle: "120", slide: "3" }, FRONT],
    [
      "flipped, on Top, off-centre",
      { flip: true },
      { centerX: "5", centerY: "-4", normalOffset: "2" },
      { placeAngle: "-70" },
      TOP,
    ],
    ["two starts", {}, { teeth: "2" }, { teeth: "31" }, FRONT],
  ] as const)
    it(`meshes without overlap: ${label}`, () => {
      const p = pair(over as Partial<GearSettings>, wp, hp, plane);
      expect(overlaps(p)).toBe(0);
      // And the wheel sits at the centre distance from the worm's axis.
      const r = sub(p.wheel.origin, p.worm.origin);
      const radial = sub(r, scale(p.worm.axis, dot(r, p.worm.axis)));
      expect(Math.hypot(...radial)).toBeCloseTo(p.wheel.wheelDims!.centerDistance, 9);
      expect(Math.abs(dot(p.wheel.axis, p.worm.axis))).toBeLessThan(1e-12);
    });
  it("a mis-phased wheel would overlap (the check can fail)", () => {
    const p = pair();
    const bad = { ...p, wheel: { ...p.wheel, wheel: { ...p.wheel.wheel!, wormAt: p.wheel.wheel!.wormAt + 1.2 } } };
    expect(overlaps(bad)).toBeGreaterThan(20);
  });
  it("extra rotation turns the wheel about its axis: half a tooth clashes, a whole tooth meshes again", () => {
    const p = pair();
    const half = pair({}, {}, { rotation: "9" }); // 20 teeth: 18° a tooth
    const whole = pair({}, {}, { rotation: "18" });
    expect(overlaps(half)).toBeGreaterThan(20);
    expect(overlaps(whole)).toBe(0);
    // Turned about its own axis, in place: same centre and axis, u turned 9°.
    expect(half.wheel.origin).toEqual(p.wheel.origin);
    expect(half.wheel.axis).toEqual(p.wheel.axis);
    expect(Math.acos(Math.min(1, dot(half.wheel.u, p.wheel.u)))).toBeCloseTo(Math.PI / 20, 9);
    expect(Math.abs(dot(half.wheel.u, half.wheel.axis))).toBeLessThan(1e-12);
  });
  it("lowers to a wormGear feature with a bore", () => {
    const p = pair({ bore: "round" }, { boreDiameter: "6" });
    const scope = evaluateVariables(p.doc.variables).scope;
    const frames = resolveDocument(p.doc).planeFrames;
    const r = resolveGear(p.doc, p.doc.features.find((f) => f.id === p.ids[0]) as GearFeature, scope, frames);
    expect(r.type).toBe("wormGear");
    expect(r.type === "wormGear" && r.boreDiameter).toBe(6);
    expect(resolveDocument(p.doc).errors).toEqual({});
  });
  it("says what's wrong", () => {
    expect(() => pair({}, {}, { thickness: "20" })).toThrow(/face width/);
    expect(() => pair({ bore: "dflat" })).toThrow(/round bore/);
    expect(() => pair({}, { thickness: "4" })).toThrow(/length/);
    // The wheel's teeth reach about 6.3 mm each side along the worm (2√(r2·m)).
    expect(() => pair({}, {}, { slide: "13" })).not.toThrow();
    expect(() => pair({}, {}, { slide: "-14" })).toThrow(/runs off the end .* ±13\.68 mm/);
    expect(() => pair({}, { thickness: "10" })).toThrow(/too short .* at least 12\.65 mm/);
  });
  it("tells the dialog how far the wheel can slide, even while it's out of range", () => {
    const p = pair();
    const wheel = p.doc.features.find((f) => f.id === p.ids[1]) as GearFeature;
    const scope = evaluateVariables(p.doc.variables).scope;
    const frames = resolveDocument(p.doc).planeFrames;
    expect(wheelSlideRange(p.doc, wheel, scope, frames)).toBe(13.68);
    const far = { ...wheel, params: { ...wheel.params, slide: "30" } };
    expect(wheelSlideRange(p.doc, far, scope, frames)).toBe(13.68);
    expect(wheelSlideRange(p.doc, { ...wheel, params: { ...wheel.params, teeth: "300" } }, scope, frames)).toBe(-4.49);
  });
});
