import { describe, expect, it } from "vitest";
import { createDriveApi } from "./driveApi";

describe("what a share bundle holds", () => {
  const T = 1_790_000_000_123;
  /** One bundle file, patched as Drive does: appProperties merge. */
  function drive() {
    const file = {
      id: "f1",
      name: "Plate.openpoly-share.json",
      version: "1",
      modifiedTime: new Date(T + 5).toISOString(),
      appProperties: {} as Record<string, string>,
    };
    const api = createDriveApi({
      apiBase: "https://drive.test",
      getToken: async () => "t",
      fetch: async (_url, init) => {
        if (init?.method === "PATCH") {
          const meta = JSON.parse(String(init.body)) as Partial<typeof file>;
          Object.assign(file, meta, { appProperties: { ...file.appProperties, ...meta.appProperties } });
        }
        return new Response(JSON.stringify({ files: [file] }));
      },
    });
    return { api, file };
  }

  it("is read back as recorded, within Drive's 124-byte limit", async () => {
    const { api, file } = drive();
    const content = { hash: "a".repeat(64), built: 12 };
    await api.recordShared("f1", T, content);
    expect((await api.listShares())[0]).toMatchObject({ sharedAt: T, content });
    for (const [k, v] of Object.entries(file.appProperties)) expect((k + v).length).toBeLessThanOrEqual(124);
  });

  it("is ignored once an older app has replaced the content", async () => {
    const { api, file } = drive();
    await api.recordShared("f1", T, { hash: "a".repeat(64), built: 0 });
    file.modifiedTime = new Date(T + 60_000).toISOString();
    expect((await api.listShares())[0].content).toBeUndefined();
  });
});
