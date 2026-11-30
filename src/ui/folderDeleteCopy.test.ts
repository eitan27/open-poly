import { describe, expect, it } from "vitest";
import { folderDeleteCopy, type FolderDeleteFacts } from "./folderDeleteCopy";

const facts = (over: Partial<FolderDeleteFacts> = {}): FolderDeleteFacts => ({
  name: "Bracket designs",
  parentName: null,
  docs: 2,
  folders: 1,
  drive: false,
  inDrive: 0,
  usedIn: [],
  ...over,
});

describe("folderDeleteCopy", () => {
  it("without Drive: where things go, and that it can't be undone", () => {
    const c = folderDeleteCopy(facts());
    expect(c.title).toBe("Delete “Bracket designs”?");
    expect(c.holds).toBe("It holds 2 documents and 1 folder.");
    expect(c.keepNote).toBe("Its documents and folders move up to the top level.");
    expect(c.allNote).toBe("This can't be undone.");
    expect(c.used).toBeNull();
  });

  it("names the parent a nested folder's contents move to", () => {
    expect(folderDeleteCopy(facts({ parentName: "Parts", folders: 0 })).keepNote).toBe(
      "Its documents move up to “Parts”.",
    );
    expect(folderDeleteCopy(facts({ docs: 1, folders: 0 })).keepNote).toBe("Its document moves up to the top level.");
    expect(folderDeleteCopy(facts({ docs: 0, folders: 3 })).holds).toBe("It holds 3 folders.");
    expect(folderDeleteCopy(facts({ docs: 0, folders: 1 })).keepNote).toBe("Its folder moves up to the top level.");
  });

  it("with Drive: every device, Drive's trash, and what isn't in Drive", () => {
    const c = folderDeleteCopy(facts({ drive: true, inDrive: 2 }));
    expect(c.keepNote).toBe("Its documents and folders move up to the top level, on every device.");
    expect(c.allNote).toBe("Also moves them to Google Drive's trash.");
    expect(folderDeleteCopy(facts({ drive: true, inDrive: 1 })).allNote).toBe(
      "Also moves them to Google Drive's trash. 1 of them isn't in Google Drive and is deleted for good.",
    );
    expect(folderDeleteCopy(facts({ drive: true, docs: 3, inDrive: 1 })).allNote).toBe(
      "Also moves them to Google Drive's trash. 2 of them aren't in Google Drive and are deleted for good.",
    );
    // Connected, but nothing in it reached Drive: nothing goes to Drive's trash.
    expect(folderDeleteCopy(facts({ drive: true, inDrive: 0 })).allNote).toBe("This can't be undone.");
  });

  it("warns when assemblies elsewhere use parts in it", () => {
    expect(folderDeleteCopy(facts({ usedIn: ["Gearbox", "Arm"] })).used).toBe(
      "Parts in it are used in “Gearbox”, “Arm”.",
    );
  });
});
