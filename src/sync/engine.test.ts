// The sync engine against the real IndexedDB layer (fake-indexeddb) and the
// mock Drive (server/drive/mockDrive.ts) used as `fetch` — the same mock the
// local dev server serves, so these flows are the ones `npm run dev:api`
// exercises in the browser. Two "devices" are two IndexedDB factories sharing
// one Drive; `on(device, fn)` swaps the globals the storage modules read.
import { beforeEach, describe, expect, it } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import {
  __resetDBForTests,
  listMeta,
  loadDoc,
  putDoc,
  renameDoc,
  deleteDoc,
  moveDoc,
  setThumb,
  type StoredDoc,
} from "../storage/db";
import { addFeature, createDocument, seedDocument } from "../document/document";
import { __resetFoldersForTests, listFolders, deleteFolder, putFolder, type Folder } from "../storage/folders";
import { createFolder, deleteFolderKeepContents, moveDocument, moveFolder, renameFolder } from "../storage/folderOps";
import type { Document } from "../document/types";
import { handleMockDrive } from "../../server/drive/mockDrive";
import { memoryKV, type KVLike } from "../../server/drive/kv";
import { mockAccessToken } from "../../server/drive/oauth";
import { createDriveApi, DriveError, type DriveApi } from "./driveApi";
import { __resetSyncStoreForTests, listSyncLinks } from "./syncStore";
import { ReauthError, SyncEngine, type SyncHost } from "./engine";
import { docHash } from "./docHash";
import type { AssemblyDoc } from "../assembly/types";
import { createAssembly } from "../assembly/assembly";
import { IDENTITY } from "../assembly/placement";
import { __resetOriginsForTests, getOrigin, putOrigins, type Origin } from "../share/origins";

const BASE = "http://drive.test/api/mock-drive";

let kv: KVLike & { data: Map<string, string> };
beforeEach(() => {
  kv = memoryKV();
});

function driveFetch(): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) =>
    handleMockDrive(new Request(input, init), kv)) as typeof fetch;
}

function apiFor(email: string, over: Partial<Parameters<typeof createDriveApi>[0]> = {}): DriveApi {
  return createDriveApi({
    apiBase: BASE,
    getToken: async () => mockAccessToken(email, Math.floor(Date.now() / 1000) + 3600),
    fetch: driveFetch(),
    sleep: async () => {},
    ...over,
  });
}

interface Device {
  idb: IDBFactory;
  engine: SyncEngine;
  host: SyncHost & { replaced: StoredDoc[]; renamed: string[]; active: string | null; dirty: boolean };
  onboarded: boolean;
}

let current: Device | null = null;
function switchTo(d: Device) {
  if (current === d) return;
  globalThis.indexedDB = d.idb;
  __resetDBForTests();
  __resetSyncStoreForTests();
  __resetFoldersForTests();
  __resetOriginsForTests();
  current = d;
}
async function on<T>(d: Device, fn: () => Promise<T>): Promise<T> {
  switchTo(d);
  return fn();
}

function device(email = "a@example.com", api?: DriveApi, onboarded = false): Device {
  const d = { idb: new IDBFactory(), onboarded } as Device;
  const host = {
    replaced: [] as StoredDoc[],
    renamed: [] as string[],
    active: null as string | null,
    dirty: false,
    getActiveId: () => host.active,
    flushActive: async () => {},
    canReplaceActive: () => !host.dirty,
    activeReplaced: (r: StoredDoc) => host.replaced.push(r),
    activeRenamed: (name: string) => host.renamed.push(name),
    deleteDocument: (id: string) => deleteDoc(id),
  };
  d.host = host;
  d.engine = new SyncEngine(api ?? apiFor(email), email, host, {
    isOnboarded: () => d.onboarded,
    setOnboarded: () => (d.onboarded = true),
    withLock: (fn) => fn(),
  });
  return d;
}

let clock = 1_000;
const tick = () => (clock += 1000);
function rec(id: string, name: string, doc: Document = createDocument()): StoredDoc {
  const t = tick();
  return { id, name, doc, createdAt: t, updatedAt: t };
}
const withVar = (value: string): Document => ({
  ...createDocument(),
  variables: [{ id: "v1", name: "w", expression: value }],
});
/** An edit as autosave would persist it: new content, new updatedAt. */
async function edit(id: string, value: string) {
  const r = (await loadDoc(id))!;
  await putDoc({ ...r, doc: withVar(value), updatedAt: tick() });
}

/** Every doc file in the shared mock Drive, by name. */
function driveFiles() {
  return [...kv.data.entries()]
    .filter(([k]) => k.startsWith("mockdrive:"))
    .map(([, v]) => JSON.parse(v) as { id: string; name: string; trashed: boolean; version: string; content?: string })
    .filter((f) => f.name.endsWith(".openpoly.json"));
}
const driveVar = (name: string) => {
  const f = driveFiles().find((x) => x.name === `${name}.openpoly.json` && !x.trashed);
  return f ? (JSON.parse(f.content!).doc.variables[0]?.expression ?? null) : undefined;
};
const localVar = async (id: string) => (await loadDoc(id))?.doc.variables[0]?.expression ?? null;

describe("first connect (onboarding)", () => {
  it("with no name clash, uploads every local document without asking", async () => {
    const a = device();
    await on(a, async () => {
      await putDoc(rec("d1", "Bracket", withVar("10")));
      await putDoc(rec("d2", "Scratch"));
      await a.engine.sync();
      expect(a.engine.snapshot.onboarding).toBeNull();
      expect(a.onboarded).toBe(true);
      expect(driveVar("Bracket")).toBe("10");
      expect(driveVar("Scratch")).toBe(null);
      expect(a.engine.snapshot.docStates).toEqual({ d1: "synced", d2: "synced" });
    });
  });

  it("with nothing local, onboarding is skipped", async () => {
    const a = device();
    await on(a, async () => {
      await a.engine.sync();
      expect(a.engine.snapshot.onboarding).toBeNull();
      expect(a.onboarded).toBe(true);
    });
  });

  it("with a name clash, lists every local document and honours upload and keep-local", async () => {
    const a = device();
    await on(a, async () => {
      await putDoc(rec("a1", "Bracket", withVar("1")));
      await a.engine.sync();
    });
    const b = device();
    await on(b, async () => {
      await putDoc(rec("b1", "Bracket", withVar("2")));
      await putDoc(rec("b2", "Plate"));
      await putDoc(rec("b3", "Scratch"));
      await b.engine.sync();
      expect(b.engine.snapshot.onboarding?.map((d) => d.name).sort()).toEqual(["Bracket", "Plate", "Scratch"]);
      expect(driveFiles().map((f) => f.name)).toEqual(["Bracket.openpoly.json"]); // nothing before the choice
      await b.engine.completeOnboarding({
        b1: { kind: "rename", name: "Bracket (laptop)" },
        b2: { kind: "upload" },
        b3: { kind: "localOnly" },
      });
      expect(b.onboarded).toBe(true);
      expect(driveVar("Plate")).toBe(null);
      expect(driveVar("Scratch")).toBeUndefined();
      expect(b.engine.snapshot.docStates).toEqual({ b1: "synced", b2: "synced", b3: "localOnly" });
    });
  });

  it("flags a same-named Drive document and honours each choice", async () => {
    // Device A already put "Bracket" (v=1) in Drive.
    const a = device();
    await on(a, async () => {
      await putDoc(rec("a1", "Bracket", withVar("1")));
      await a.engine.sync();
      await a.engine.completeOnboarding({});
    });
    // Device B made its own, different "Bracket" before ever connecting.
    for (const [choice, expectLocal, expectDrive, expectNames] of [
      [{ kind: "rename", name: "Bracket (laptop)" }, "2", "1", ["Bracket", "Bracket (laptop)"]],
      [{ kind: "keepCloud" }, "1", "1", ["Bracket"]],
      [{ kind: "keepLocal" }, "2", "2", ["Bracket"]],
    ] as const) {
      // Reset Drive's Bracket to v=1 for each choice.
      const b = device();
      await on(b, async () => {
        await putDoc(rec("b1", "Bracket", withVar("2")));
        await b.engine.sync();
        const ob = b.engine.snapshot.onboarding!;
        expect(ob[0].collision).toBeTruthy();
        await b.engine.completeOnboarding({ b1: choice });
        expect(await localVar("b1")).toBe(expectLocal);
        expect(b.engine.snapshot.docStates.b1).toBe("synced");
      });
      const names = driveFiles()
        .filter((f) => !f.trashed)
        .map((f) => f.name.replace(".openpoly.json", ""))
        .sort();
      expect(names).toEqual([...expectNames]);
      if (choice.kind !== "rename") expect(driveVar("Bracket")).toBe(expectDrive);
      // Clean up B's extra upload and restore A's content for the next round.
      for (const [k, v] of [...kv.data]) {
        const f = JSON.parse(v);
        if (k.startsWith("mockdrive:") && f.name === "Bracket (laptop).openpoly.json") kv.data.delete(k);
        if (k.startsWith("mockdrive:") && f.name === "Bracket.openpoly.json" && choice.kind === "keepLocal") {
          await on(a, async () => {
            await a.engine.sync(); // A pulls v=2…
            await edit("a1", "1"); // …and puts v=1 back
            await a.engine.sync();
          });
        }
      }
    }
  });
});

describe("steady state", () => {
  async function pair() {
    const a = device();
    const b = device();
    await on(a, async () => {
      await putDoc(rec("d1", "Bracket", withVar("10")));
      await a.engine.sync();
      await a.engine.completeOnboarding({});
    });
    await on(b, async () => {
      await b.engine.sync(); // empty → onboarded
      expect(b.engine.snapshot.cloudOnly.map((r) => r.name)).toEqual(["Bracket"]);
      const id = await b.engine.download(b.engine.snapshot.cloudOnly[0].fileId);
      expect(id).toBe("d1"); // same identity on every device
    });
    return { a, b };
  }

  it("pushes a local edit, and the other device pulls it", async () => {
    const { a, b } = await pair();
    await on(a, async () => {
      await edit("d1", "20");
      await a.engine.sync();
    });
    expect(driveVar("Bracket")).toBe("20");
    await on(b, async () => {
      await b.engine.sync();
      expect(await localVar("d1")).toBe("20");
      expect(b.engine.snapshot.docStates.d1).toBe("synced");
    });
  });

  it("carries where a copy of a share link came from to the other device", async () => {
    const origin = (sharedAt: number): Origin => ({
      docId: "d1",
      copyId: "c1",
      shareId: "abcdefghijkl",
      sourceId: "owner-doc",
      root: true,
      sharedAt,
      givenName: "Bracket",
      base: { name: "Bracket", doc: withVar(String(sharedAt)) },
      undo: {
        changed: true,
        base: { name: "Bracket", doc: createDocument() },
        sharedAt: 0,
        givenName: "Bracket",
        after: { name: "Bracket", doc: createDocument() },
      },
    });
    const { a, b } = await pair();
    await on(a, async () => {
      await putOrigins([origin(1)]);
      await edit("d1", "11");
      await a.engine.sync();
    });
    await on(b, async () => {
      await b.engine.sync();
      const got = await getOrigin("d1");
      expect(got).toMatchObject({ copyId: "c1", shareId: "abcdefghijkl", sharedAt: 1 });
      expect(got!.undo).toBeUndefined(); // an undo stays on its device
    });
    // The copy takes an update on A: B learns the new version too.
    await on(a, async () => {
      await putOrigins([origin(2)]);
      await edit("d1", "12");
      await a.engine.sync();
    });
    await on(b, async () => {
      await b.engine.sync();
      expect((await getOrigin("d1"))!.sharedAt).toBe(2);
      // Deleting the document forgets it.
      await deleteDoc("d1");
      expect(await getOrigin("d1")).toBeUndefined();
    });
  });

  it("re-saving identical content uploads nothing", async () => {
    const { a } = await pair();
    const before = driveFiles()[0].version;
    await on(a, async () => {
      const r = (await loadDoc("d1"))!;
      await putDoc({ ...r, updatedAt: tick() }); // a regen re-persisting meshes
      await a.engine.sync();
    });
    expect(driveFiles()[0].version).toBe(before);
  });

  it("a rename on either side syncs as a rename", async () => {
    const { a, b } = await pair();
    await on(a, async () => {
      await renameDoc("d1", "Bracket v2"); // renames don't bump updatedAt
      await a.engine.sync();
    });
    expect(driveFiles()[0].name).toBe("Bracket v2.openpoly.json");
    await on(b, async () => {
      await b.engine.sync();
      expect((await listMeta())[0].name).toBe("Bracket v2");
    });
  });

  it("a rename made in Drive's own UI is pulled", async () => {
    const { a } = await pair();
    const f = driveFiles()[0];
    await handleMockDrive(
      new Request(`${BASE}/drive/v3/files/${f.id}`, {
        method: "PATCH",
        headers: {
          authorization: `Bearer ${mockAccessToken("a@example.com", 9e9)}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ name: "Renamed in Drive.openpoly.json" }),
      }),
      kv,
    );
    await on(a, async () => {
      await a.engine.sync();
      expect((await loadDoc("d1"))!.name).toBe("Renamed in Drive");
    });
  });

  it("edits on both sides become a conflict, never a silent overwrite", async () => {
    for (const [resolution, expectLocal, expectDrive, copies] of [
      [{ kind: "keepLocal" }, "B", "B", 0],
      [{ kind: "keepCloud" }, "A", "A", 0],
      [{ kind: "keepBoth" }, "A", "A", 1],
    ] as const) {
      kv = memoryKV();
      const { a, b } = await pair();
      await on(a, async () => {
        await edit("d1", "A");
        await a.engine.sync();
      });
      await on(b, async () => {
        await edit("d1", "B");
        await b.engine.sync();
        expect(b.engine.snapshot.docStates.d1).toBe("conflict");
        expect(b.engine.snapshot.issues).toMatchObject([{ kind: "conflict", docId: "d1" }]);
        expect(await localVar("d1")).toBe("B"); // untouched until the user chooses
        await b.engine.resolve("d1", resolution);
        expect(await localVar("d1")).toBe(expectLocal);
        const metas = await listMeta();
        const copy = metas.find((m) => m.name === "Bracket (conflict copy)");
        expect(copy ? 1 : 0).toBe(copies);
        if (copy) expect(await localVar(copy.id)).toBe("B");
        expect(b.engine.snapshot.issues).toEqual([]);
      });
      expect(driveVar("Bracket")).toBe(expectDrive);
      if (copies) expect(driveVar("Bracket (conflict copy)")).toBe("B");
    }
  });

  it("the same edit made on both sides converges without a conflict", async () => {
    const { a, b } = await pair();
    await on(a, async () => {
      await edit("d1", "same");
      await a.engine.sync();
    });
    await on(b, async () => {
      await edit("d1", "same");
      await b.engine.sync();
      expect(b.engine.snapshot.docStates.d1).toBe("synced");
    });
  });

  it("never overwrites the open document while it has unflushed edits", async () => {
    const { a, b } = await pair();
    await on(a, async () => {
      await edit("d1", "remote");
      await a.engine.sync();
    });
    await on(b, async () => {
      b.host.active = "d1";
      b.host.dirty = true;
      await b.engine.sync();
      expect(await localVar("d1")).toBe("10");
      expect(b.engine.snapshot.docStates.d1).toBe("pending");
      b.host.dirty = false;
      await b.engine.sync();
      expect(await localVar("d1")).toBe("remote");
      expect(b.host.replaced.map((r) => r.id)).toEqual(["d1"]);
    });
  });

  it("removing from one device leaves it in Drive, listed as Drive-only", async () => {
    const { b } = await pair();
    await on(b, async () => {
      await deleteDoc("d1"); // the app's delete; the link lives in another DB
      await b.engine.sync();
      expect(b.engine.snapshot.cloudOnly.map((r) => r.name)).toEqual(["Bracket"]);
      expect(await listSyncLinks()).toEqual([]);
    });
    expect(driveVar("Bracket")).toBe("10");
  });

  it("delete everywhere moves the Drive file to the trash", async () => {
    const { a, b } = await pair();
    await on(a, async () => {
      await a.engine.deleteEverywhere("d1");
      expect(await loadDoc("d1")).toBeUndefined();
    });
    expect(driveFiles()[0].trashed).toBe(true);
    await on(b, async () => {
      await b.engine.sync();
      expect(b.engine.snapshot.issues).toMatchObject([{ kind: "remoteGone", docId: "d1" }]);
      expect(await localVar("d1")).toBe("10"); // B's copy survives until B decides
      await b.engine.resolve("d1", { kind: "deleteLocal" });
      expect(await loadDoc("d1")).toBeUndefined();
    });
  });

  it("a document deleted in Drive can be uploaded again or kept local", async () => {
    const { a } = await pair();
    const trash = async () => {
      const f = driveFiles().find((x) => !x.trashed)!;
      await handleMockDrive(
        new Request(`${BASE}/drive/v3/files/${f.id}`, {
          method: "PATCH",
          headers: {
            authorization: `Bearer ${mockAccessToken("a@example.com", 9e9)}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ trashed: true }),
        }),
        kv,
      );
    };
    await trash();
    await on(a, async () => {
      await a.engine.sync();
      expect(a.engine.snapshot.docStates.d1).toBe("remoteGone");
      await a.engine.resolve("d1", { kind: "keepLocal" });
      expect(a.engine.snapshot.docStates.d1).toBe("synced");
    });
    expect(driveVar("Bracket")).toBe("10");
    await trash();
    await on(a, async () => {
      await a.engine.sync();
      await a.engine.resolve("d1", { kind: "localOnly" });
      expect(a.engine.snapshot.docStates.d1).toBe("localOnly");
      await edit("d1", "private");
      await a.engine.sync();
    });
    expect(driveVar("Bracket")).toBeUndefined();
  });

  it("relinks by document id after links are lost, without re-uploading", async () => {
    const { a } = await pair();
    const before = driveFiles().length;
    // A disconnect + reconnect as another session: same account, no links.
    const fresh = device("a@example.com", undefined, true);
    fresh.idb = a.idb;
    current = null;
    await on(fresh, async () => {
      for (const l of await listSyncLinks()) {
        const { deleteSyncLink } = await import("./syncStore");
        await deleteSyncLink(l.docId);
      }
      await fresh.engine.sync();
      expect(fresh.engine.snapshot.docStates.d1).toBe("synced");
    });
    expect(driveFiles().length).toBe(before);
  });

  it("new documents upload automatically once onboarded, unless their name collides", async () => {
    const { a, b } = await pair();
    await on(a, async () => {
      await putDoc(rec("d2", "Plate"));
      await a.engine.sync();
      expect(a.engine.snapshot.docStates.d2).toBe("synced");
    });
    await on(b, async () => {
      await putDoc(rec("b2", "Plate")); // B's own Plate; A's is Drive-only here
      await b.engine.sync();
      expect(b.engine.snapshot.docStates.b2).toBe("nameCollision");
      await b.engine.resolve("b2", { kind: "rename", name: "Plate 2" });
      expect(b.engine.snapshot.docStates.b2).toBe("synced");
    });
    expect(
      driveFiles()
        .map((f) => f.name)
        .sort(),
    ).toEqual(["Bracket.openpoly.json", "Plate 2.openpoly.json", "Plate.openpoly.json"]);
  });
});

describe("accounts, failures, big files", () => {
  it("links made under another account are ignored", async () => {
    const a = device("a@example.com");
    await on(a, async () => {
      await putDoc(rec("d1", "Bracket"));
      await a.engine.sync();
      await a.engine.completeOnboarding({});
    });
    const other = device("z@example.com");
    other.idb = a.idb;
    current = null;
    await on(other, async () => {
      await other.engine.sync();
      // z's Drive is empty and a's link to d1 means nothing for z, so d1 uploads
      // again as z's own file — a reused link would have found no such file.
      expect(other.engine.snapshot.docStates).toEqual({ d1: "synced" });
      expect(driveFiles().filter((f) => f.name === "Bracket.openpoly.json")).toHaveLength(2);
    });
  });

  it("a delete that went through isn't reported failed when the pass after it can't reach Drive", async () => {
    let dropAfterTrash = false;
    let dropped = false;
    const flaky = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (dropped) throw new TypeError("Failed to fetch");
      const res = await handleMockDrive(new Request(input, init), kv);
      // The connection drops right after the trash request succeeds.
      if (dropAfterTrash && init?.method === "PATCH" && String(init.body ?? "").includes("trashed")) dropped = true;
      return res;
    }) as typeof fetch;
    const a = device("a@example.com", apiFor("a@example.com", { fetch: flaky }));
    await on(a, async () => {
      await putDoc(rec("d1", "Bracket", withVar("1")));
      await a.engine.sync();
      expect(a.engine.snapshot.inDrive).toEqual({ d1: true });
      dropAfterTrash = true;
      await a.engine.deleteEverywhere("d1"); // resolves: the delete happened
      expect(await loadDoc("d1")).toBeUndefined();
      expect(a.engine.snapshot.status).toBe("offline"); // …and the status says why sync stopped
    });
    expect(driveFiles()[0].trashed).toBe(true);
  });

  it("goes offline, recovers, and retries rate limits", async () => {
    let offline = true;
    const flaky = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (offline) throw new TypeError("Failed to fetch");
      return handleMockDrive(new Request(input, init), kv);
    }) as typeof fetch;
    const a = device("a@example.com", apiFor("a@example.com", { fetch: flaky }));
    await on(a, async () => {
      await expect(a.engine.sync()).rejects.toBeInstanceOf(DriveError);
      expect(a.engine.snapshot.status).toBe("offline");
      offline = false;
      kv.data.set("mockdrive-fail:a@example.com", JSON.stringify({ status: 429, count: 2 }));
      await a.engine.sync();
      expect(a.engine.snapshot.status).toBe("idle");
    });
  });

  it("a dead grant surfaces as reauth", async () => {
    const api = apiFor("a@example.com", {
      getToken: async () => {
        throw new ReauthError();
      },
    });
    const a = device("a@example.com", api);
    await on(a, async () => {
      await expect(a.engine.sync()).rejects.toBeInstanceOf(ReauthError);
      expect(a.engine.snapshot.status).toBe("reauth");
    });
  });

  it("documents over Drive's multipart limit go through a resumable upload", async () => {
    const big = { ...createDocument(), variables: [{ id: "v", name: "x", expression: "1".repeat(5_000_000) }] };
    const a = device();
    const b = device();
    await on(a, async () => {
      await putDoc(rec("big", "Imported STEP", big));
      await a.engine.sync();
      await a.engine.completeOnboarding({});
    });
    await on(b, async () => {
      await b.engine.sync();
      await b.engine.download(b.engine.snapshot.cloudOnly[0].fileId);
      expect((await localVar("big"))?.length).toBe(5_000_000);
    });
  });
});

describe("auto-named documents", () => {
  it("an untouched starter document stays on this device until it's edited", async () => {
    const a = device();
    await on(a, async () => {
      await putDoc(rec("d1", "Untitled"));
      await a.engine.sync();
      expect(a.engine.snapshot.onboarding).toBeNull();
      expect(a.engine.snapshot.docStates).toEqual({ d1: "blank" });
      expect(driveFiles()).toHaveLength(0);
      await edit("d1", "5");
      await a.engine.sync();
      expect(a.engine.snapshot.docStates).toEqual({ d1: "synced" });
      expect(driveVar("Untitled")).toBe("5");
    });
  });

  it("the first-load seed box counts as untouched; any change to it doesn't", async () => {
    const a = device();
    await on(a, async () => {
      await putDoc(rec("d1", "Untitled", seedDocument()));
      await a.engine.sync();
      expect(a.engine.snapshot.docStates).toEqual({ d1: "blank" });
      const r = (await loadDoc("d1"))!;
      await putDoc({ ...r, doc: addFeature(r.doc, "sphere").doc, updatedAt: tick() });
      await a.engine.sync();
      expect(a.engine.snapshot.docStates).toEqual({ d1: "synced" });
    });
  });

  it("a starter document renamed by the user uploads even while empty", async () => {
    const a = device();
    await on(a, async () => {
      await putDoc(rec("d1", "Untitled"));
      await a.engine.sync();
      await renameDoc("d1", "Bracket");
      await a.engine.sync();
      expect(a.engine.snapshot.docStates).toEqual({ d1: "synced" });
      expect(driveVar("Bracket")).toBe(null);
    });
  });

  it("a second device's starter document neither asks nor clashes, and takes the next free name once edited", async () => {
    const a = device();
    await on(a, async () => {
      await putDoc(rec("a1", "Untitled", withVar("1")));
      await a.engine.sync();
    });
    const b = device();
    await on(b, async () => {
      await putDoc(rec("b1", "Untitled"));
      b.host.active = "b1";
      await b.engine.sync();
      expect(b.engine.snapshot.onboarding).toBeNull();
      expect(b.engine.snapshot.issues).toEqual([]);
      expect(b.engine.snapshot.docStates).toEqual({ b1: "blank" });

      await edit("b1", "2");
      await b.engine.sync();
      expect(b.engine.snapshot.issues).toEqual([]);
      expect(b.engine.snapshot.docStates).toEqual({ b1: "synced" });
      expect((await loadDoc("b1"))!.name).toBe("Untitled 2");
      expect(b.host.renamed).toEqual(["Untitled 2"]);
      expect(b.host.replaced).toEqual([]); // renamed in place: undo history kept
      expect(driveVar("Untitled")).toBe("1");
      expect(driveVar("Untitled 2")).toBe("2");
    });
  });

  it("the next free name skips names taken on either side", async () => {
    const a = device();
    await on(a, async () => {
      await putDoc(rec("a1", "Untitled", withVar("1")));
      await putDoc(rec("a2", "Untitled 2", withVar("1")));
      await a.engine.sync();
    });
    const b = device();
    await on(b, async () => {
      await putDoc(rec("b1", "Untitled", withVar("2")));
      await putDoc(rec("b2", "Untitled 3", withVar("3")));
      await b.engine.sync();
      expect(b.engine.snapshot.onboarding).toBeNull();
      expect((await loadDoc("b1"))!.name).toBe("Untitled 4");
      expect(driveVar("Untitled 4")).toBe("2");
      expect(driveVar("Untitled 3")).toBe("3");
    });
  });

  it("the open document isn't renamed mid-edit; the next pass does it", async () => {
    const a = device();
    await on(a, async () => {
      await putDoc(rec("a1", "Untitled", withVar("1")));
      await a.engine.sync();
    });
    const b = device();
    await on(b, async () => {
      await putDoc(rec("b1", "Untitled", withVar("2")));
      b.host.active = "b1";
      b.host.dirty = true;
      await b.engine.sync();
      expect(b.engine.snapshot.docStates).toEqual({ b1: "pending" });
      expect((await loadDoc("b1"))!.name).toBe("Untitled");
      b.host.dirty = false;
      await b.engine.sync();
      expect(b.engine.snapshot.docStates).toEqual({ b1: "synced" });
      expect(b.host.renamed).toEqual(["Untitled 2"]);
    });
  });

  it("a real clash still asks at first connect; an auto-named clash in the same list is already renamed", async () => {
    const a = device();
    await on(a, async () => {
      await putDoc(rec("a1", "Bracket", withVar("1")));
      await putDoc(rec("a2", "Untitled", withVar("1")));
      await a.engine.sync();
    });
    const b = device();
    await on(b, async () => {
      await putDoc(rec("b1", "Bracket", withVar("2")));
      await putDoc(rec("b2", "Untitled", withVar("2")));
      await b.engine.sync();
      const list = b.engine.snapshot.onboarding!;
      expect(list.find((d) => d.id === "b1")!.collision).toBeDefined();
      expect(list.find((d) => d.id === "b2")).toMatchObject({ name: "Untitled 2" });
      expect(list.find((d) => d.id === "b2")!.collision).toBeUndefined();
    });
  });
});

describe("connecting brings down the most recent Drive documents", () => {
  /** Device A puts `names` in Drive, oldest first (distinct modifiedTimes). */
  async function driveWith(names: string[]) {
    const a = device();
    await on(a, async () => {
      for (const name of names) {
        await putDoc(rec(`x-${name}`, name, withVar(name)));
        await a.engine.sync();
        await new Promise((r) => setTimeout(r, 5));
      }
    });
  }

  it("a device with only a starter gets the newest, newest first, and is told so", async () => {
    await driveWith(["Older", "Middle", "Newest"]);
    const b = device();
    await on(b, async () => {
      await putDoc(rec("s1", "Untitled", seedDocument()));
      await b.engine.sync();
      const r = await b.engine.downloadRecent(10);
      expect(r.onlyStarters).toBe(true);
      expect(r.inDrive).toBe(3);
      expect(r.downloaded.map((d) => d.name)).toEqual(["Newest", "Middle", "Older"]);
      expect(await localVar("x-Newest")).toBe("Newest");
      expect(b.engine.snapshot.cloudOnly).toEqual([]);
      expect(b.engine.snapshot.docStates["x-Older"]).toBe("synced");
    });
  });

  it("only the `limit` most recent come down; the rest stay listed", async () => {
    await driveWith(["d1", "d2", "d3", "d4"]);
    const b = device();
    await on(b, async () => {
      await b.engine.sync();
      const r = await b.engine.downloadRecent(2);
      expect(r.inDrive).toBe(4);
      expect(r.downloaded.map((d) => d.name)).toEqual(["d4", "d3"]);
      expect(b.engine.snapshot.cloudOnly.map((c) => c.name).sort()).toEqual(["d1", "d2"]);
      expect(await loadDoc("x-d1")).toBeUndefined();
    });
  });

  it("a device with work of its own gets them too, and says it had work", async () => {
    await driveWith(["Older"]);
    const b = device();
    await on(b, async () => {
      await putDoc(rec("s1", "Untitled", seedDocument()));
      await putDoc(rec("w1", "Mine", withVar("1")));
      await b.engine.sync();
      const r = await b.engine.downloadRecent(10);
      expect(r.onlyStarters).toBe(false);
      expect(r.downloaded.map((d) => d.name)).toEqual(["Older"]);
    });
  });

  it("an empty Drive brings nothing", async () => {
    const b = device();
    await on(b, async () => {
      await putDoc(rec("s1", "Untitled"));
      await b.engine.sync();
      expect(await b.engine.downloadRecent(10)).toEqual({ downloaded: [], inDrive: 0, onlyStarters: true });
    });
  });
});

describe("thumbnails", () => {
  it("a document's thumbnail goes to Drive with it, and another device gets a link to it", async () => {
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 250, 251, 252]);
    const a = device();
    await on(a, async () => {
      await putDoc(rec("d1", "Bracket", withVar("1")));
      await setThumb("d1", new Blob([jpeg], { type: "image/jpeg" }));
      await a.engine.sync();
    });
    const b = device();
    await on(b, async () => {
      await b.engine.sync();
      const [remote] = b.engine.snapshot.cloudOnly;
      expect(remote.thumbnailUrl).toMatch(/\/thumbnail\//);
      const res = await driveFetch()(`http://drive.test${remote.thumbnailUrl}`);
      expect(res.headers.get("content-type")).toBe("image/jpeg");
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(jpeg);
    });
  });

  it("a document without a thumbnail uploads without one", async () => {
    const a = device();
    await on(a, async () => {
      await putDoc(rec("d1", "Bracket", withVar("1")));
      await a.engine.sync();
      const [remote] = await apiFor("a@example.com").listDocs();
      expect(remote.thumbnailUrl).toBeUndefined();
    });
  });
});

describe("thumbnail catch-up", () => {
  const jpeg = (n: number) =>
    new Blob([new Uint8Array(Array.from({ length: n }, (_, i) => i % 256))], { type: "image/jpeg" });
  const driveThumbLen = (name: string) => {
    const f = driveFiles().find((x) => x.name === `${name}.openpoly.json`) as
      { thumbnail?: { image: string } } | undefined;
    return f?.thumbnail ? atob(f.thumbnail.image.replace(/-/g, "+").replace(/_/g, "/")).length : 0;
  };

  it("a thumbnail captured after the upload follows on its own, without re-uploading the content", async () => {
    const a = device();
    await on(a, async () => {
      await putDoc(rec("d1", "Bracket", withVar("1")));
      await a.engine.sync();
      expect(driveThumbLen("Bracket")).toBe(0);
      const before = driveFiles().find((x) => x.name === "Bracket.openpoly.json")!.content;
      await setThumb("d1", jpeg(40));
      await a.engine.sync();
      expect(driveThumbLen("Bracket")).toBe(40);
      expect(driveFiles().find((x) => x.name === "Bracket.openpoly.json")!.content).toBe(before);
      // Recorded: the next pass neither resends it nor mistakes the version bump for an edit.
      await a.engine.sync();
      expect(a.engine.snapshot.docStates.d1).toBe("synced");
      expect(await localVar("d1")).toBe("1");
    });
  });

  it("a document pulled from Drive doesn't push its stale local thumbnail over Drive's", async () => {
    const a = device();
    await on(a, async () => {
      await putDoc(rec("d1", "Bracket", withVar("1")));
      await setThumb("d1", jpeg(40));
      await a.engine.sync();
    });
    const b = device();
    await on(b, async () => {
      await b.engine.sync();
      await b.engine.download(b.engine.snapshot.cloudOnly[0].fileId);
      await setThumb("d1", jpeg(25)); // B's picture of the same version
    });
    await on(a, async () => {
      await edit("d1", "2");
      await setThumb("d1", jpeg(60)); // A's picture of the new version
      await a.engine.sync();
    });
    await on(b, async () => {
      await b.engine.sync(); // pulls v2; B's thumbnail (25) still shows v1
      expect(await localVar("d1")).toBe("2");
      await b.engine.sync();
      expect(driveThumbLen("Bracket")).toBe(60);
    });
  });

  it("a thumbnail Drive rejects never blocks the document", async () => {
    const reject400: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (typeof init?.body === "string" && init.body.includes("contentHints")) {
        return new Response(JSON.stringify({ error: { code: 400, message: "Bad thumbnail" } }), { status: 400 });
      }
      return driveFetch()(input, init);
    }) as typeof fetch;
    const a = device("a@example.com", apiFor("a@example.com", { fetch: reject400 }));
    await on(a, async () => {
      await putDoc(rec("d1", "Bracket", withVar("1")));
      await setThumb("d1", jpeg(40));
      await a.engine.sync();
      expect(a.engine.snapshot.docStates.d1).toBe("synced");
      expect(driveVar("Bracket")).toBe("1");
      await a.engine.sync(); // and the rejected preview isn't retried into an error
      expect(a.engine.snapshot.status).toBe("idle");
    });
  });
});

describe("recent downloads and the existing rules", () => {
  it("an auto-named document clashing with one already on this device takes the next free name", async () => {
    const a = device();
    await on(a, async () => {
      await putDoc(rec("a1", "Untitled", withVar("1")));
      await a.engine.sync();
    });
    const b = device();
    await on(b, async () => {
      await putDoc(rec("w1", "Mine", withVar("w")));
      await putDoc(rec("b1", "Untitled")); // untouched: stays local for now
      await b.engine.sync();
      await b.engine.downloadRecent(10); // A's "Untitled" is now here, linked
      await edit("b1", "2");
      await b.engine.sync();
      expect((await loadDoc("b1"))!.name).toBe("Untitled 2");
      expect((await loadDoc("a1"))!.name).toBe("Untitled");
      expect(driveVar("Untitled 2")).toBe("2");
    });
  });

  it("a Drive document in a name clash isn't brought down before the user chooses", async () => {
    const a = device();
    await on(a, async () => {
      await putDoc(rec("a1", "Bracket", withVar("1")));
      await putDoc(rec("a2", "Plate", withVar("1")));
      await a.engine.sync();
    });
    const b = device("a@example.com", undefined, true); // onboarded: the clash becomes an issue
    await on(b, async () => {
      await putDoc(rec("b1", "Bracket", withVar("2")));
      await b.engine.sync();
      expect(b.engine.snapshot.issues.map((i) => i.kind)).toEqual(["nameCollision"]);
      const r = await b.engine.downloadRecent(10);
      expect(r.downloaded.map((d) => d.name)).toEqual(["Plate"]);
      expect(await loadDoc("a1")).toBeUndefined();
    });
  });
});

describe("recency follows edits, not uploads", () => {
  it("documents uploaded together at connect keep their edit order in Drive", async () => {
    const a = device();
    await on(a, async () => {
      // Edited oldest → newest, but all uploaded in one pass at connect.
      await putDoc({ ...rec("p1", "First edited", withVar("1")), updatedAt: Date.UTC(2026, 0, 1) });
      await putDoc({ ...rec("p2", "Edited since", withVar("1")), updatedAt: Date.UTC(2026, 0, 2) });
      await putDoc({ ...rec("p3", "Edited last", withVar("1")), updatedAt: Date.UTC(2026, 0, 3) });
      await a.engine.sync();
    });
    const b = device();
    await on(b, async () => {
      await b.engine.sync();
      const r = await b.engine.downloadRecent(2);
      expect(r.downloaded.map((d) => d.name)).toEqual(["Edited last", "Edited since"]);
    });
  });
});

describe("assemblies", () => {
  const withInstances = (n: number): AssemblyDoc => ({
    ...createAssembly(),
    instances: Array.from({ length: n }, (_, i) => ({
      id: `i${i}`,
      name: `Bracket <${i + 1}>`,
      source: { docId: "p1", partId: "ext1" },
      transform: IDENTITY,
    })),
  });

  it("travel to another device as assemblies, and their edits follow", async () => {
    const a = device();
    const b = device();
    await on(a, async () => {
      await putDoc({ ...rec("asm", "Arm"), assembly: withInstances(1) });
      await a.engine.sync();
    });
    await on(b, async () => {
      await b.engine.sync();
      await b.engine.download(b.engine.snapshot.cloudOnly[0].fileId);
      expect((await loadDoc("asm"))?.assembly).toEqual(withInstances(1));
      expect((await listMeta())[0].kind).toBe("assembly");
    });
    await on(a, async () => {
      const r = (await loadDoc("asm"))!;
      await putDoc({ ...r, assembly: withInstances(2), updatedAt: tick() });
      await a.engine.sync();
    });
    await on(b, async () => {
      await b.engine.sync();
      expect((await loadDoc("asm"))?.assembly).toEqual(withInstances(2));
      expect(b.engine.snapshot.docStates.asm).toBe("synced");
    });
  });

  it("opening one from Drive brings down the part documents it uses", async () => {
    const a = device();
    const b = device();
    await on(a, async () => {
      await putDoc(rec("p1", "Bracket", withVar("10")));
      await putDoc(rec("other", "Unrelated"));
      await putDoc({ ...rec("asm", "Arm"), assembly: withInstances(2) });
      await a.engine.sync();
    });
    await on(b, async () => {
      await b.engine.sync();
      const asm = b.engine.snapshot.cloudOnly.find((r) => r.name === "Arm")!;
      await b.engine.download(asm.fileId);
      expect((await loadDoc("p1"))?.doc).toEqual(withVar("10"));
      expect(b.engine.snapshot.docStates.p1).toBe("synced");
      // Only what the assembly uses: the rest stays in Drive.
      expect(b.engine.snapshot.cloudOnly.map((r) => r.name)).toEqual(["Unrelated"]);
    });
  });

  it("an edit made elsewhere doesn't undo a removal here; an instance it adds brings its part", async () => {
    const a = device();
    const b = device();
    const twoSources = (): AssemblyDoc => ({
      ...withInstances(1),
      instances: [
        ...withInstances(1).instances,
        { id: "j", name: "Pin <1>", source: { docId: "p2", partId: "ext1" }, transform: IDENTITY },
      ],
    });
    await on(a, async () => {
      await putDoc(rec("p1", "Bracket"));
      await putDoc(rec("p2", "Pin"));
      await putDoc({ ...rec("asm", "Arm"), assembly: withInstances(1) });
      await a.engine.sync();
    });
    await on(b, async () => {
      await b.engine.sync();
      await b.engine.download(b.engine.snapshot.cloudOnly.find((r) => r.name === "Arm")!.fileId);
      await b.engine.removeFromDevice(["p1"]);
    });
    await on(a, async () => {
      const r = (await loadDoc("asm"))!;
      await putDoc({ ...r, assembly: twoSources(), updatedAt: tick() });
      await a.engine.sync();
    });
    await on(b, async () => {
      await b.engine.sync();
      expect((await loadDoc("asm"))?.assembly).toEqual(twoSources());
      expect(await loadDoc("p1")).toBeFalsy();
      expect(await loadDoc("p2")).toBeTruthy();
    });
  });

  it("a part taken off this device comes back when its assembly asks for it", async () => {
    const a = device();
    const b = device();
    await on(a, async () => {
      await putDoc(rec("p1", "Bracket"));
      await putDoc({ ...rec("asm", "Arm"), assembly: withInstances(1) });
      await a.engine.sync();
    });
    await on(b, async () => {
      await b.engine.sync();
      await b.engine.download(b.engine.snapshot.cloudOnly.find((r) => r.name === "Arm")!.fileId);
      await b.engine.removeFromDevice(["p1"]);
      await b.engine.sync();
      // A pass alone doesn't undo the removal…
      expect(await loadDoc("p1")).toBeFalsy();
      // …opening the assembly does.
      await b.engine.pullSources(["p1"]);
      expect(await loadDoc("p1")).toBeTruthy();
    });
  });

  it("an untouched new assembly stays on this device; a placed part makes it upload", async () => {
    const a = device();
    await on(a, async () => {
      await putDoc({ ...rec("asm", "Untitled"), assembly: createAssembly() });
      await a.engine.sync();
      expect(a.engine.snapshot.docStates.asm).toBe("blank");
      const r = (await loadDoc("asm"))!;
      await putDoc({ ...r, assembly: withInstances(1), updatedAt: tick() });
      await a.engine.sync();
      expect(a.engine.snapshot.docStates.asm).toBe("synced");
    });
  });

  it("a part's hash is unchanged by the assembly field existing", async () => {
    const doc = withVar("10");
    expect(await docHash("Bracket", doc)).toBe(await docHash("Bracket", doc, undefined));
    expect(await docHash("Bracket", doc, createAssembly())).not.toBe(await docHash("Bracket", doc));
  });
});

// --- Folders (sync/folderSync.ts) ------------------------------------------

/** Every file in the shared mock Drive (docs and folders), not trashed. */
function driveAll() {
  return [...kv.data.entries()]
    .filter(([k]) => k.startsWith("mockdrive:"))
    .map(
      ([, v]) =>
        JSON.parse(v) as {
          id: string;
          name: string;
          trashed: boolean;
          parents: string[];
          mimeType: string;
          appProperties: Record<string, string>;
        },
    )
    .filter((f) => !f.trashed);
}
/** The Drive path of a live file by name: folder names from "Open Poly" down. */
function drivePath(name: string): string[] {
  const all = driveAll();
  const byId = new Map(all.map((f) => [f.id, f]));
  const f = all.find((x) => x.name === name || x.name === `${name}.openpoly.json`);
  if (!f) return ["<missing>"];
  const path: string[] = [];
  for (let p = byId.get(f.parents[0]); p && p.name !== "Open Poly"; p = byId.get(p.parents[0])) path.unshift(p.name);
  return path;
}
const metaOf = async (id: string) => (await listMeta()).find((m) => m.id === id);
const folderNamed = async (name: string): Promise<Folder | undefined> =>
  (await listFolders()).find((f) => f.name === name);

describe("folders", () => {
  it("a folder and the document filed in it reach Drive and another device, under the same ids", async () => {
    const a = device();
    let folderId = "";
    await on(a, async () => {
      folderId = (await createFolder("Brackets", null)).id;
      await putDoc(rec("d1", "Hinge"), { folderId });
      await a.engine.sync();
      expect(drivePath("Hinge")).toEqual(["Brackets"]);
      expect(driveAll().find((f) => f.name === "Brackets")?.appProperties.openpolyFolderId).toBe(folderId);
    });
    const b = device();
    await on(b, async () => {
      await b.engine.sync();
      expect((await listFolders()).map((f) => [f.id, f.name])).toEqual([[folderId, "Brackets"]]);
      expect(b.engine.snapshot.cloudOnly[0]).toMatchObject({ name: "Hinge", folderId });
      const id = await b.engine.download(b.engine.snapshot.cloudOnly[0].fileId);
      expect((await metaOf(id))?.folderId).toBe(folderId);
    });
  });

  it("empty folders sync too, nested", async () => {
    const a = device();
    await on(a, async () => {
      const top = await createFolder("Top", null);
      await createFolder("Inner", top.id);
      await a.engine.sync();
      expect(drivePath("Inner")).toEqual(["Top"]);
    });
    const b = device();
    await on(b, async () => {
      await b.engine.sync();
      const inner = await folderNamed("Inner");
      expect(inner?.parentId).toBe((await folderNamed("Top"))?.id);
    });
  });

  it("moves and renames travel both ways", async () => {
    const a = device();
    const b = device();
    let x = "";
    let y = "";
    await on(a, async () => {
      x = (await createFolder("X", null)).id;
      y = (await createFolder("Y", null)).id;
      await putDoc(rec("d1", "Part"), { folderId: x });
      await a.engine.sync();
    });
    await on(b, async () => {
      await b.engine.sync();
      await b.engine.download(b.engine.snapshot.cloudOnly[0].fileId);
      // B files the document in Y and renames X.
      await moveDocument("d1", y);
      await renameFolder(x, "X renamed");
      await b.engine.sync();
      expect(drivePath("Part")).toEqual(["Y"]);
      expect(driveAll().some((f) => f.name === "X renamed")).toBe(true);
    });
    await on(a, async () => {
      await a.engine.sync();
      expect((await metaOf("d1"))?.folderId).toBe(y);
      expect((await listFolders()).find((f) => f.id === x)?.name).toBe("X renamed");
      // A moves folder Y inside X: B follows.
      await moveFolder(y, x);
      await a.engine.sync();
      expect(drivePath("Part")).toEqual(["X renamed", "Y"]);
    });
    await on(b, async () => {
      await b.engine.sync();
      expect((await listFolders()).find((f) => f.id === y)?.parentId).toBe(x);
    });
  });

  it("a move doesn't count as a content change (no download, no conflict)", async () => {
    const a = device();
    await on(a, async () => {
      const f = await createFolder("F", null);
      await putDoc(rec("d1", "Part", withVar("1")));
      await a.engine.sync();
      await moveDocument("d1", f.id);
      await a.engine.sync();
      await edit("d1", "2");
      await a.engine.sync();
      expect(a.engine.snapshot.docStates.d1).toBe("synced");
      expect(a.engine.snapshot.issues).toEqual([]);
      expect(driveVar("Part")).toBe("2");
    });
  });

  it("a document the user filed in a Drive folder of their own shows at the top level and stays put in Drive", async () => {
    const a = device();
    await on(a, async () => {
      const f = await createFolder("Ours", null);
      await putDoc(rec("d1", "Part"), { folderId: f.id });
      await a.engine.sync();
    });
    // The user drags the file into a Drive folder the app never made.
    const file = driveAll().find((f) => f.name === "Part.openpoly.json")!;
    const raw = [...kv.data].find(([, v]) => JSON.parse(v).id === file.id)!;
    kv.data.set(raw[0], JSON.stringify({ ...JSON.parse(raw[1]), parents: ["users-own-folder"], version: "99" }));
    await on(a, async () => {
      await a.engine.sync();
      expect((await metaOf("d1"))?.folderId).toBeUndefined();
      await a.engine.sync();
      const after = driveAll().find((f) => f.id === file.id)!;
      expect(after.parents).toEqual(["users-own-folder"]); // not moved back
    });
  });

  it("deleting a folder here (keep documents) trashes it in Drive and moves its documents up", async () => {
    const a = device();
    const b = device();
    let f = "";
    await on(a, async () => {
      f = (await createFolder("Old", null)).id;
      await putDoc(rec("d1", "Part"), { folderId: f });
      await a.engine.sync();
    });
    await on(b, async () => {
      await b.engine.sync();
      await b.engine.download(b.engine.snapshot.cloudOnly[0].fileId);
    });
    await on(a, async () => {
      await deleteFolderKeepContents(f);
      await a.engine.sync();
      expect(driveAll().some((x) => x.name === "Old")).toBe(false);
      expect(drivePath("Part")).toEqual([]);
      expect(driveVar("Part")).not.toBeUndefined(); // the document wasn't trashed with it
    });
    await on(b, async () => {
      await b.engine.sync();
      expect(await listFolders()).toEqual([]);
      expect((await metaOf("d1"))?.folderId).toBeUndefined();
      expect(b.engine.snapshot.issues).toEqual([]);
    });
  });

  it("deleting a folder here never trashes a document in it this device didn't know about", async () => {
    const a = device();
    const b = device();
    let f = "";
    await on(a, async () => {
      f = (await createFolder("Shared", null)).id;
      await a.engine.sync();
    });
    await on(b, async () => {
      await b.engine.sync();
      await putDoc(rec("b1", "From B"), { folderId: f });
      await b.engine.sync();
      expect(drivePath("From B")).toEqual(["Shared"]);
    });
    await on(a, async () => {
      // A hasn't synced since B's upload: it deletes the folder, thinking it empty.
      await deleteFolder(f);
      await a.engine.sync();
      expect(driveAll().some((x) => x.name === "Shared")).toBe(false);
      expect(drivePath("From B")).toEqual([]); // rescued to the top
    });
  });

  it("a folder deleted in Drive goes here too: what Drive never had moves to the top and is reported, synced documents ask", async () => {
    const a = device();
    const b = device();
    let f = "";
    await on(a, async () => {
      f = (await createFolder("Gone", null)).id;
      await putDoc(rec("d1", "Synced"), { folderId: f });
      await a.engine.sync();
    });
    await on(b, async () => {
      await b.engine.sync();
      await b.engine.download(b.engine.snapshot.cloudOnly[0].fileId);
      await putDoc(rec("b2", "Private"), { folderId: f });
      await b.engine.keepLocalOnly("b2");
      // Not synced yet: a document and a folder Drive has never seen.
      await putDoc(rec("b3", "Draft"), { folderId: f });
      await createFolder("Sub", f);
    });
    // A deletes the folder with its document (Delete everywhere, then the folder).
    await on(a, async () => {
      await a.engine.deleteEverywhere("d1");
      await deleteFolder(f);
      await a.engine.sync();
      expect(driveAll().some((x) => x.name === "Gone")).toBe(false);
    });
    await on(b, async () => {
      await b.engine.sync();
      expect((await listFolders()).map((x) => [x.name, x.parentId])).toEqual([["Sub", null]]);
      expect((await metaOf("b2"))?.folderId).toBeUndefined();
      expect((await metaOf("b3"))?.folderId).toBeUndefined();
      expect(b.engine.snapshot.issues).toMatchObject([{ kind: "remoteGone", docId: "d1" }]);
      const [r] = b.engine.snapshot.folderRescues;
      expect(b.engine.snapshot.folderRescues).toHaveLength(1);
      expect(r).toMatchObject({ folder: "Gone", to: null, folders: ["Sub"] });
      expect([...r.docs].sort()).toEqual(["Draft", "Private"]); // not "Synced": it has its own question
      expect(drivePath("Draft")).toEqual([]); // uploaded where it is now
      expect(driveAll().some((x) => x.name === "Gone")).toBe(false); // never made again
      await b.engine.sync();
      expect(b.engine.snapshot.folderRescues).toEqual([]); // reported once
    });
  });

  it("what a deleted folder held goes to the nearest folder that stays", async () => {
    const a = device();
    const b = device();
    let outer = "";
    let inner = "";
    await on(a, async () => {
      outer = (await createFolder("Outer", null)).id;
      inner = (await createFolder("Inner", outer)).id;
      await a.engine.sync();
    });
    await on(b, async () => {
      await b.engine.sync();
      await putDoc(rec("b1", "Draft"), { folderId: inner });
    });
    await on(a, async () => {
      await deleteFolder(inner);
      await a.engine.sync();
    });
    await on(b, async () => {
      await b.engine.sync();
      expect((await metaOf("b1"))?.folderId).toBe(outer);
      expect(b.engine.snapshot.folderRescues).toMatchObject([{ folder: "Inner", to: "Outer", docs: ["Draft"] }]);
      expect(drivePath("Draft")).toEqual(["Outer"]);
    });
  });

  it("a document re-uploaded after its folder was deleted in Drive goes to the top level", async () => {
    const a = device();
    const b = device();
    let f = "";
    await on(a, async () => {
      f = (await createFolder("Phoenix", null)).id;
      await putDoc(rec("d1", "Part"), { folderId: f });
      await a.engine.sync();
    });
    await on(b, async () => {
      await b.engine.sync();
      await b.engine.download(b.engine.snapshot.cloudOnly[0].fileId);
    });
    await on(a, async () => {
      await a.engine.deleteEverywhere("d1");
      await deleteFolder(f);
      await a.engine.sync();
    });
    await on(b, async () => {
      await b.engine.sync();
      expect(b.engine.snapshot.folderRescues).toEqual([]); // synced: it asks instead
      await b.engine.resolve("d1", { kind: "keepLocal" });
      expect(drivePath("Part")).toEqual([]);
      expect(driveAll().some((x) => x.name === "Phoenix")).toBe(false);
    });
  });

  it("a document moved on both devices lands where it was moved last", async () => {
    const a = device();
    const b = device();
    let x = "";
    let y = "";
    let z = "";
    await on(a, async () => {
      x = (await createFolder("X", null)).id;
      y = (await createFolder("Y", null)).id;
      z = (await createFolder("Z", null)).id;
      await putDoc(rec("d1", "Part"), { folderId: x });
      await a.engine.sync();
    });
    await on(b, async () => {
      await b.engine.sync();
      await b.engine.download(b.engine.snapshot.cloudOnly[0].fileId);
    });
    // Round 1: B moves first and syncs; A's move came later → A's wins.
    await on(b, async () => {
      await moveDoc("d1", y, 1_000);
      await b.engine.sync();
      expect(drivePath("Part")).toEqual(["Y"]);
    });
    await on(a, async () => {
      await moveDoc("d1", z, 2_000);
      await a.engine.sync();
      expect(drivePath("Part")).toEqual(["Z"]);
      expect((await metaOf("d1"))?.folderId).toBe(z);
    });
    await on(b, async () => {
      await b.engine.sync();
      expect((await metaOf("d1"))?.folderId).toBe(z);
    });
    // Round 2: B moves (later) and syncs; A's own move was earlier → B's wins.
    await on(b, async () => {
      await moveDoc("d1", y, 4_000);
      await b.engine.sync();
    });
    await on(a, async () => {
      await moveDoc("d1", x, 3_000);
      await a.engine.sync();
      expect(drivePath("Part")).toEqual(["Y"]);
      expect((await metaOf("d1"))?.folderId).toBe(y);
    });
  });

  it("links made before folders existed don't move anything", async () => {
    const a = device();
    await on(a, async () => {
      await putDoc(rec("d1", "Part"));
      await a.engine.sync();
      // Strip the folder bookkeeping, as an older build would have written it.
      const link = (await listSyncLinks()).find((l) => l.docId === "d1")!;
      const { syncedFolderId: _f, syncedParentFile: _p, ...old } = link;
      const { putSyncLink } = await import("./syncStore");
      await putSyncLink(old);
      await a.engine.sync();
      expect(drivePath("Part")).toEqual([]);
      expect((await metaOf("d1"))?.folderId).toBeUndefined();
      expect(a.engine.snapshot.docStates.d1).toBe("synced");
    });
  });

  it("a device that edited offline on a build from before folders keeps its edit and picks up the folder", async () => {
    const a = device();
    const b = device();
    let f = "";
    await on(a, async () => {
      await putDoc(rec("d1", "Part", withVar("1")));
      await a.engine.sync();
    });
    await on(b, async () => {
      await b.engine.sync();
      await b.engine.download(b.engine.snapshot.cloudOnly[0].fileId);
      // B's link as a build from before folders wrote it…
      const link = (await listSyncLinks()).find((l) => l.docId === "d1")!;
      const { syncedFolderId: _f, syncedParentFile: _p, ...old } = link;
      const { putSyncLink } = await import("./syncStore");
      await putSyncLink(old);
      // …and an edit made offline there.
      await edit("d1", "2");
    });
    // Meanwhile A (on the new build) files the document in a folder.
    await on(a, async () => {
      f = (await createFolder("Brackets", null)).id;
      await moveDocument("d1", f);
      await a.engine.sync();
      expect(drivePath("Part")).toEqual(["Brackets"]);
    });
    // B refreshes onto the new build and syncs: its edit goes up, unharmed,
    // and the document is filed where A put it.
    await on(b, async () => {
      await b.engine.sync();
      expect(b.engine.snapshot.issues).toEqual([]);
      expect(driveVar("Part")).toBe("2");
      expect(drivePath("Part")).toEqual(["Brackets"]);
      expect((await metaOf("d1"))?.folderId).toBe(f);
    });
  });

  it("a document downloaded outside a pass, in a folder made since, is filed there by the next pass", async () => {
    const a = device();
    const b = device();
    let f = "";
    await on(a, async () => {
      await putDoc(rec("d1", "Part"));
      await a.engine.sync();
    });
    await on(b, async () => {
      await b.engine.sync(); // B now lists Part as Drive-only, at the top level
    });
    await on(a, async () => {
      f = (await createFolder("Brackets", null)).id;
      await moveDocument("d1", f);
      await a.engine.sync();
    });
    await on(b, async () => {
      // Sync and Open, from B's (stale) list: no pass has seen "Brackets" yet.
      const id = await b.engine.download(b.engine.snapshot.cloudOnly[0].fileId);
      await b.engine.sync();
      expect((await metaOf(id))?.folderId).toBe(f);
      expect(drivePath("Part")).toEqual(["Brackets"]);
    });
  });

  it("Keep both puts the conflict copy next to the original", async () => {
    const a = device();
    const b = device();
    let f = "";
    await on(a, async () => {
      f = (await createFolder("Brackets", null)).id;
      await putDoc(rec("d1", "Part", withVar("0")), { folderId: f });
      await a.engine.sync();
    });
    await on(b, async () => {
      await b.engine.sync();
      await b.engine.download(b.engine.snapshot.cloudOnly[0].fileId);
    });
    await on(a, async () => {
      await edit("d1", "A");
      await a.engine.sync();
    });
    await on(b, async () => {
      await edit("d1", "B");
      await b.engine.sync();
      await b.engine.resolve("d1", { kind: "keepBoth" });
      const copy = (await listMeta()).find((m) => m.name === "Part (conflict copy)");
      expect(copy?.folderId).toBe(f);
      expect(drivePath("Part (conflict copy)")).toEqual(["Brackets"]);
    });
  });

  it("the report of what a deleted folder held survives a pass that fails after it", async () => {
    const a = device();
    const b = device();
    let f = "";
    await on(a, async () => {
      f = (await createFolder("Scratch", null)).id;
      await a.engine.sync();
    });
    await on(b, async () => {
      await b.engine.sync();
      await putDoc(rec("b1", "Draft"), { folderId: f });
      await b.engine.keepLocalOnly("b1");
    });
    await on(a, async () => {
      await deleteFolder(f);
      await a.engine.sync();
    });
    await on(b, async () => {
      // The pass gets as far as folders, then Drive's document listing fails.
      const api = (b.engine as unknown as { api: { listDocs: () => Promise<unknown> } }).api;
      const listDocs = api.listDocs;
      api.listDocs = () => Promise.reject(new Error("offline"));
      await b.engine.sync().catch(() => {});
      api.listDocs = listDocs;
      expect(b.engine.snapshot.folderRescues).toMatchObject([{ folder: "Scratch", docs: ["Draft"] }]);
    });
  });

  it("Remove from this device keeps Drive's copies, in their folder, and only removes what Drive holds", async () => {
    const a = device("a@example.com", undefined, true);
    const b = device("a@example.com", undefined, true);
    let f = "";
    await on(a, async () => {
      f = (await createFolder("Brackets", null)).id;
      await putDoc(rec("d1", "Part", withVar("1")), { folderId: f });
      await putDoc(rec("d2", "Lid", withVar("1")), { folderId: f });
      await putDoc(rec("d3", "Draft", withVar("1")), { folderId: f });
      await a.engine.keepLocalOnly("d3");
      await a.engine.sync();
    });
    await on(b, async () => {
      await b.engine.sync();
      await b.engine.download(b.engine.snapshot.cloudOnly.find((r) => r.name === "Lid")!.fileId);
      await edit("d2", "B");
      await b.engine.sync();
    });
    await on(a, async () => {
      await edit("d2", "A"); // edited in two places: Lid needs a decision first
      await edit("d1", "2"); // edited here only: the removal syncs it first
      const { removed, kept } = await a.engine.removeFromDevice(["d1", "d2", "d3"]);
      expect(removed).toEqual(["d1"]);
      expect(kept).toEqual([
        { id: "d2", name: "Lid", why: "needsDecision" },
        { id: "d3", name: "Draft", why: "notInDrive" },
      ]);
      expect((await listMeta()).map((m) => m.name).sort()).toEqual(["Draft", "Lid"]);
      expect(driveVar("Part")).toBe("2"); // the edit made it to Drive before the copy went
      // Part is a Drive-only row again, still in Brackets, and comes back there.
      const part = a.engine.snapshot.cloudOnly.find((r) => r.name === "Part")!;
      expect(drivePath("Part")).toEqual(["Brackets"]);
      const id = await a.engine.download(part.fileId);
      expect((await metaOf(id))?.folderId).toBe(f);
      expect(await localVar(id)).toBe("2");
    });
  });

  it("a folder two devices each made before syncing becomes one, subfolders merged too", async () => {
    const a = device();
    const b = device();
    let x = "";
    let xOld = "";
    await on(a, async () => {
      x = (await createFolder("Brackets", null)).id;
      xOld = (await createFolder("Old", x)).id;
      await putDoc(rec("d1", "Part"), { folderId: x });
      await a.engine.sync();
    });
    await on(b, async () => {
      // B, not yet connected, makes its own Brackets › Old, and Brackets › New.
      const y = (await createFolder("Brackets", null)).id;
      const yOld = (await createFolder("Old", y)).id;
      await createFolder("New", y);
      await putDoc(rec("d2", "Lid"), { folderId: y });
      await putDoc(rec("d3", "Note"), { folderId: yOld });
      await b.engine.sync();
      const folders = await listFolders();
      expect(folders.map((f) => f.name).sort()).toEqual(["Brackets", "New", "Old"]);
      expect(folders.find((f) => f.name === "Brackets")?.id).toBe(x); // Drive's one stays
      expect(folders.find((f) => f.name === "Old")?.id).toBe(xOld);
      expect(folders.find((f) => f.name === "New")?.parentId).toBe(x);
      expect((await metaOf("d2"))?.folderId).toBe(x);
      expect((await metaOf("d3"))?.folderId).toBe(xOld);
    });
    expect(driveAll().filter((f) => f.name === "Brackets" && !f.trashed)).toHaveLength(1);
    expect(drivePath("Lid")).toEqual(["Brackets"]);
    expect(drivePath("Note")).toEqual(["Brackets", "Old"]);
    await on(a, async () => {
      await a.engine.sync();
      expect((await listFolders()).map((f) => f.name).sort()).toEqual(["Brackets", "New", "Old"]);
      expect(a.engine.snapshot.cloudOnly.map((r) => r.name).sort()).toEqual(["Lid", "Note"]);
    });
  });

  it("two folders that are both in Drive are never merged, even with one name", async () => {
    const a = device();
    const b = device();
    await on(a, async () => {
      await createFolder("Brackets", null);
      await createFolder("Bins", null);
      await a.engine.sync();
    });
    // Renamed in Drive itself to match the other.
    const bins = driveAll().find((f) => f.name === "Bins")!;
    await apiFor("a@example.com").patchMeta(bins.id, { name: "Brackets" });
    await on(b, async () => {
      await b.engine.sync();
      expect((await listFolders()).map((f) => f.name)).toEqual(["Brackets", "Brackets"]);
    });
    await on(a, async () => {
      await a.engine.sync();
      expect((await listFolders()).map((f) => f.name)).toEqual(["Brackets", "Brackets"]);
    });
  });

  it("never merges into a folder Drive no longer has (it is about to be dropped)", async () => {
    const b = device();
    await on(b, async () => {
      await createFolder("Brackets", null);
      await b.engine.sync();
    });
    // Another device deletes it in Drive; meanwhile b has a same-name folder
    // it never uploaded, with a document in it.
    const linked = driveAll().find((f) => f.name === "Brackets")!;
    await apiFor("a@example.com").trash(linked.id);
    await on(b, async () => {
      await putFolder({ id: "mine", name: "Brackets", parentId: null, createdAt: tick(), updatedAt: tick() });
      await putDoc(rec("d1", "Hinge"), { folderId: "mine" });
      await b.engine.sync();
      expect((await listFolders()).map((f) => f.id)).toEqual(["mine"]);
      expect((await listMeta()).find((m) => m.id === "d1")?.folderId).toBe("mine");
    });
  });

  it("a folder synced under another Google account is never merged away", async () => {
    const d = device("a@example.com");
    await on(d, async () => {
      await createFolder("Brackets", null);
      await d.engine.sync();
    });
    const other = device("b@example.com");
    await on(other, async () => {
      await createFolder("Brackets", null);
      await other.engine.sync();
    });
    // The same device signs in to b's account: a's "Brackets" is linked
    // (to a's Drive), so it isn't one this device "made before syncing".
    const e = new SyncEngine(apiFor("b@example.com"), "b@example.com", d.host, {
      isOnboarded: () => true,
      setOnboarded: () => {},
      withLock: (fn) => fn(),
    });
    await on(d, async () => {
      const before = (await listFolders()).map((f) => f.id);
      await e.sync();
      for (const id of before) expect((await listFolders()).some((f) => f.id === id)).toBe(true);
    });
  });

  it("a name clash only counts between documents in the same folder", async () => {
    const a = device();
    let f = "";
    await on(a, async () => {
      f = (await createFolder("V1", null)).id;
      await putDoc(rec("a1", "Bracket", withVar("1")), { folderId: f });
      await a.engine.sync();
    });
    const b = device(undefined, undefined, true);
    await on(b, async () => {
      await putDoc(rec("b1", "Bracket", withVar("2"))); // top level: no clash with V1/Bracket
      await b.engine.sync();
      expect(b.engine.snapshot.issues).toEqual([]);
      expect(b.engine.snapshot.docStates.b1).toBe("synced");
    });
  });

  it("both devices moving the same folder into each other doesn't loop", async () => {
    const a = device();
    const b = device();
    let p = "";
    let q = "";
    await on(a, async () => {
      p = (await createFolder("P", null)).id;
      q = (await createFolder("Q", null)).id;
      await a.engine.sync();
    });
    await on(b, async () => {
      await b.engine.sync();
      await moveFolder(p, q); // B: P inside Q
      await b.engine.sync();
    });
    await on(a, async () => {
      await moveFolder(q, p); // A (not synced yet): Q inside P
      await a.engine.sync();
      const fs = await listFolders();
      const byId = new Map(fs.map((x) => [x.id, x]));
      // Whatever won, there's no cycle.
      expect(!(byId.get(p)!.parentId === q && byId.get(q)!.parentId === p)).toBe(true);
    });
  });
});
