import { describe, expect, it } from "vitest";
import { issuesText } from "./issues";

describe("issuesText", () => {
  it("names the thing and its kind, once", () => {
    expect(issuesText([{ key: "a", title: "Base", kind: "Extrude", message: "No profile" }])).toBe(
      "Base (Extrude): No profile",
    );
    expect(issuesText([{ key: "a", title: "Extrude 1", kind: "Extrude", message: "No profile" }])).toBe(
      "Extrude 1: No profile",
    );
    expect(issuesText([{ key: "a", title: "Kernel error", message: "out of memory" }])).toBe(
      "Kernel error: out of memory",
    );
  });

  it("puts several on a line each", () => {
    expect(
      issuesText([
        { key: "a", title: "Extrude 1", message: "x" },
        { key: "b", title: "w", kind: "Variable", message: "y" },
      ]),
    ).toBe("Extrude 1: x\nw (Variable): y");
  });
});
