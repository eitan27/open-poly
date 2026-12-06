import { describe, expect, it } from "vitest";
import { transformModeFor } from "./useTransformSession";

const base = { tx: "0", ty: "0", tz: "0", angle: "0", scale: "1" };

describe("transformModeFor", () => {
  it("defaults to move for an untouched transform", () => {
    expect(transformModeFor(base)).toBe("translate");
  });
  it("opens rotate for a rotation", () => {
    expect(transformModeFor({ ...base, angle: "90" })).toBe("rotate");
  });
  it("opens scale for a scale", () => {
    expect(transformModeFor({ ...base, scale: "2" })).toBe("scale");
  });
  it("opens move for a translation", () => {
    expect(transformModeFor({ ...base, tx: "10" })).toBe("translate");
  });
  it("treats an expression as set", () => {
    expect(transformModeFor({ ...base, angle: "a * 2" })).toBe("rotate");
  });
  it("treats rounded identity values as unset", () => {
    expect(transformModeFor({ ...base, angle: "0.000", scale: "1.0" })).toBe("translate");
  });
});
