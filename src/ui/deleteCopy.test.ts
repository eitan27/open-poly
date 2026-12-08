import { describe, expect, it } from "vitest";
import { cloudDeleteCopy, docDeleteCopy, folderDeleteCopy, type FolderDeleteFacts } from "./deleteCopy";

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
/** The note of choice `key`. */
const note = (c: { choices: { key: string; note: string }[] }, key: string) =>
  c.choices.find((x) => x.key === key)?.note;

describe("folderDeleteCopy", () => {
  it("without Drive: where things go, and that it can't be undone", () => {
    const c = folderDeleteCopy(facts());
    expect(c.title).toBe("Delete “Bracket designs”?");
    expect(c.message).toBe("It holds 2 documents and 1 folder.");
    expect(c.choices.map((x) => [x.key, x.label, !!x.danger])).toEqual([
      ["keep", "Delete folder, keep what's in it", false],
      ["all", "Delete folder and everything in it", true],
    ]);
    expect(note(c, "keep")).toBe("Its documents and folders move up to the top level.");
    expect(note(c, "all")).toBe("This can't be undone.");
    expect(c.warning).toBeNull();
  });

  it("names the parent a nested folder's contents move to", () => {
    expect(note(folderDeleteCopy(facts({ parentName: "Parts", folders: 0 })), "keep")).toBe(
      "Its documents move up to “Parts”.",
    );
    expect(note(folderDeleteCopy(facts({ docs: 1, folders: 0 })), "keep")).toBe(
      "Its document moves up to the top level.",
    );
    expect(folderDeleteCopy(facts({ docs: 0, folders: 3 })).message).toBe("It holds 3 folders.");
    expect(note(folderDeleteCopy(facts({ docs: 0, folders: 1 })), "keep")).toBe(
      "Its folder moves up to the top level.",
    );
  });

  it("with Drive: every device, Drive's trash, and what isn't in Drive", () => {
    const c = folderDeleteCopy(facts({ drive: true, inDrive: 2 }));
    expect(note(c, "keep")).toBe("Its documents and folders move up to the top level, on every device.");
    expect(note(c, "all")).toBe("Also moves them to Google Drive's trash.");
    expect(note(folderDeleteCopy(facts({ drive: true, inDrive: 1 })), "all")).toBe(
      "Also moves them to Google Drive's trash. 1 of them isn't in Google Drive and is deleted for good.",
    );
    expect(note(folderDeleteCopy(facts({ drive: true, docs: 3, inDrive: 1 })), "all")).toBe(
      "Also moves them to Google Drive's trash. 2 of them aren't in Google Drive and are deleted for good.",
    );
    // Connected, but nothing in it reached Drive: nothing goes to Drive's trash.
    expect(note(folderDeleteCopy(facts({ drive: true, inDrive: 0 })), "all")).toBe("This can't be undone.");
  });

  it("warns when assemblies elsewhere use parts in it", () => {
    expect(folderDeleteCopy(facts({ usedIn: ["Gearbox", "Arm"] })).warning).toBe(
      "Parts in it are used in “Gearbox”, “Arm”.",
    );
  });
});

describe("docDeleteCopy", () => {
  it("not in Drive: one choice, which can't be undone", () => {
    const c = docDeleteCopy({ name: "Hinge", inDrive: false, usedIn: [] });
    expect(c.title).toBe("Delete “Hinge”?");
    expect(c.message).toBeNull();
    expect(c.choices).toEqual([{ key: "delete", label: "Delete", note: "This can't be undone.", danger: true }]);
  });

  it("in Drive: remove it here, or delete it everywhere", () => {
    const c = docDeleteCopy({ name: "Hinge", inDrive: true, usedIn: [] });
    expect(c.choices.map((x) => [x.key, x.label, x.note, !!x.danger])).toEqual([
      ["remove", "Remove from this device", "It stays in Google Drive, ready to open again.", false],
      ["everywhere", "Delete everywhere", "Also moves it to Google Drive's trash.", true],
    ]);
  });

  it("names the assemblies that place it", () => {
    expect(docDeleteCopy({ name: "Hinge", inDrive: false, usedIn: ["Arm"] }).warning).toBe("It's used in “Arm”.");
  });
});

describe("cloudDeleteCopy", () => {
  it("only in Drive: says so, and that it goes to Drive's trash", () => {
    const c = cloudDeleteCopy("Hinge");
    expect(c.message).toBe("It's only in Google Drive, not on this device.");
    expect(c.choices).toEqual([
      { key: "trash", label: "Delete", note: "Moves it to Google Drive's trash.", danger: true },
    ]);
  });
});

describe("offline (no connection to Google Drive)", () => {
  it("a document in Drive: both choices greyed, saying why", () => {
    const c = docDeleteCopy({ name: "Hinge", inDrive: true, usedIn: [], offline: true });
    expect(c.choices.map((x) => [x.key, x.note, !!x.disabled])).toEqual([
      ["remove", "Needs a connection to check Google Drive has your latest copy.", true],
      ["everywhere", "Needs a connection to move it to Google Drive's trash.", true],
    ]);
  });

  it("a document only here can still be deleted", () => {
    const c = docDeleteCopy({ name: "Hinge", inDrive: false, usedIn: [], offline: true });
    expect(c.choices.map((x) => !!x.disabled)).toEqual([false]);
  });

  it("a Drive-only document can't be trashed", () => {
    const c = cloudDeleteCopy("Hinge", true);
    expect(c.choices[0]).toMatchObject({
      disabled: true,
      note: "Needs a connection to move it to Google Drive's trash.",
    });
  });

  it("a folder: keeping its contents still works; deleting what Drive has doesn't", () => {
    const c = folderDeleteCopy(facts({ drive: true, inDrive: 1, offline: true }));
    expect(c.choices.map((x) => [x.key, !!x.disabled])).toEqual([
      ["keep", false],
      ["all", true],
    ]);
    expect(note(c, "all")).toBe("Needs a connection to move them to Google Drive's trash.");
    // Nothing in it is in Drive: nothing needs the connection.
    expect(folderDeleteCopy(facts({ drive: true, inDrive: 0, offline: true })).choices[1].disabled).toBeFalsy();
  });
});

describe("delete copy: share links", () => {
  it("warns that deleting a shared document stops its link", () => {
    expect(docDeleteCopy({ name: "Plate", inDrive: false, usedIn: [], shared: true }).warning).toBe(
      "It has a public link, which stops working when it's deleted.",
    );
    expect(docDeleteCopy({ name: "Plate", inDrive: true, usedIn: ["Rig"], shared: true }).warning).toBe(
      "It's used in “Rig”. It has a public link. Deleting it everywhere stops the link; removing it from this device doesn't.",
    );
    expect(docDeleteCopy({ name: "Plate", inDrive: false, usedIn: [] }).warning).toBeNull();
  });

  it("counts a folder's shared documents", () => {
    const facts = { name: "F", parentName: null, docs: 3, folders: 0, drive: true, inDrive: 3, usedIn: [] };
    expect(folderDeleteCopy({ ...facts, shared: 1 }).warning).toBe(
      "1 document in it has a public link: deleting everything in it stops that link.",
    );
    expect(folderDeleteCopy({ ...facts, shared: 2 }).warning).toBe(
      "2 documents in it have public links: deleting everything in it stops them.",
    );
    expect(folderDeleteCopy(facts).warning).toBeNull();
  });

  it("and a Drive-only one", () => {
    expect(cloudDeleteCopy("Plate", false, true).warning).toMatch(/public link/);
  });
});
