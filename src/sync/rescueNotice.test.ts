import { describe, expect, it } from "vitest";
import { rescueNotice } from "./rescueNotice";

describe("rescueNotice", () => {
  it("says nothing when nothing moved", () => {
    expect(rescueNotice([])).toBeNull();
    expect(rescueNotice([{ folder: "A", to: null, docs: [], folders: [] }])).toBeNull();
  });

  it("names the folder, what was kept and where it went", () => {
    expect(rescueNotice([{ folder: "Brackets", to: null, docs: ["Hinge"], folders: [] }])).toEqual({
      kind: "warn",
      title: "The folder “Brackets” was deleted in Google Drive",
      text: "From “Brackets”: “Hinge” was only on this device, so it was kept and moved to the top level.",
      action: "showDocuments",
    });
    expect(rescueNotice([{ folder: "Inner", to: "Outer", docs: ["A", "B"], folders: ["Sub"] }])?.text).toBe(
      "From “Inner”: “A”, “B” and “Sub” were only on this device, so they were kept and moved to “Outer”.",
    );
  });

  it("shortens long lists and counts folders", () => {
    const n = rescueNotice([
      { folder: "X", to: null, docs: ["a", "b", "c", "d", "e"], folders: [] },
      { folder: "Y", to: null, docs: ["f"], folders: [] },
    ]);
    expect(n?.title).toBe("2 folders were deleted in Google Drive");
    expect(n?.text).toContain("“a”, “b”, “c” and 2 more were");
  });
});
