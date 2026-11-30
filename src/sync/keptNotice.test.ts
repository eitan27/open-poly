import { describe, expect, it } from "vitest";
import { keptMessage } from "./keptNotice";

describe("keptMessage", () => {
  it("says nothing when everything was removed", () => {
    expect(keptMessage([])).toBeNull();
  });

  it("names one kept document and why", () => {
    expect(keptMessage([{ id: "a", name: "Bracket", why: "changed" }])).toBe(
      "“Bracket” is still on this device: it has changes Google Drive doesn't have yet.",
    );
  });

  it("lists several, each with its reason", () => {
    expect(
      keptMessage([
        { id: "a", name: "Bracket", why: "notInDrive" },
        { id: "b", name: "Lid", why: "needsDecision" },
      ]),
    ).toBe(
      "2 documents are still on this device, so nothing is lost: “Bracket” (isn't in Google Drive), “Lid” (needs a decision in Review first).",
    );
  });
});
