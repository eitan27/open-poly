import { describe, expect, it } from "vitest";
import { assemblyProgress, exportProgress, partProgress, stepFraction } from "./buildProgressModel";

describe("build progress", () => {
  it("names the timeline step a part is building", () => {
    const v = partProgress({ phase: "build", index: 3, total: 12, featureId: "f4", name: "Fillet 2" });
    expect(v).toMatchObject({ title: "Building step 4 of 12", detail: "Fillet 2" });
    expect(v.fraction).toBeCloseTo(0.8 * (3 / 12));
  });

  it("then the meshing, with a large body's face progress inside its share", () => {
    const one = partProgress({ phase: "mesh", index: 0, total: 1, featureId: "b" });
    expect(one).toMatchObject({ title: "Preparing the view", detail: null, fraction: 0.8 });
    const half = partProgress({ phase: "mesh", index: 0, total: 1, featureId: "b" }, { done: 50, total: 100 });
    expect(half.fraction).toBeCloseTo(0.9);
    expect(partProgress({ phase: "mesh", index: 1, total: 3, featureId: "b" }).detail).toBe("Body 2 of 3");
  });

  it("only ever moves forward through a build", () => {
    const steps = [
      stepFraction(null),
      ...[0, 1, 2].map((index) => stepFraction({ phase: "build", index, total: 3, featureId: "x" })),
      ...[0, 1].map((index) => stepFraction({ phase: "mesh", index, total: 2, featureId: "x" })),
      stepFraction({ phase: "mesh", index: 1, total: 2, featureId: "x" }, { done: 9, total: 10 }),
    ];
    for (let i = 1; i < steps.length; i++) expect(steps[i]).toBeGreaterThanOrEqual(steps[i - 1]);
    expect(steps.at(-1)).toBeLessThanOrEqual(1);
  });

  it("an export names the file, then each step, then the writing", () => {
    expect(exportProgress("Plate.stl", null)).toEqual({ title: "Exporting Plate.stl", detail: null, fraction: 0 });
    const b = exportProgress("Plate.stl", { phase: "build", index: 1, total: 4, featureId: "f", name: "Extrude 1" });
    expect(b).toMatchObject({ title: "Exporting Plate.stl", detail: "Building step 2 of 4: Extrude 1" });
    expect(b.fraction).toBeCloseTo(0.8 * (1 / 4));
    const w = exportProgress("Plate.stl", { phase: "mesh", index: 0, total: 1, featureId: "b" });
    expect(w).toMatchObject({ detail: "Writing the file", fraction: 0.8 });
  });

  it("has a title before the first step arrives", () => {
    expect(partProgress(null)).toEqual({ title: "Opening the model…", detail: null, fraction: 0 });
  });

  it("counts an assembly's part documents, naming the one being built", () => {
    const v = assemblyProgress([{ name: "Wheel", ready: true }, { name: "Axle", ready: false }, { ready: false }], {
      phase: "build",
      index: 1,
      total: 4,
      featureId: "s",
    });
    expect(v).toMatchObject({ title: "Loading part 2 of 3", detail: "Axle, step 2 of 4" });
    expect(v.fraction).toBeCloseTo((1 + 0.8 * (1 / 4)) / 3);
  });

  it("then places the parts", () => {
    expect(assemblyProgress([{ name: "Wheel", ready: true }], null)).toEqual({
      title: "Placing parts",
      detail: "Solving mates and relations",
      fraction: 1,
    });
    expect(assemblyProgress([], null).title).toBe("Opening the assembly…");
  });
});
