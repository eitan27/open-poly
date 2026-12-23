import { describe, expect, it } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { registerBridgeTools } from "../../mcp-server/src/tools";
import { buildManifest } from "./relayManifest";
import { runRelayTool } from "./relayTools";
import { narrowSummary } from "./summaryFilter";
import type { ToolResult } from "./mcpTools";
import type { AssemblySummary, SceneSummary } from "./operations";

describe("the tools agents see", () => {
  it("are the same through the relay as on the local server", async () => {
    const server = new McpServer({ name: "t", version: "0" });
    registerBridgeTools(server, { request: () => Promise.reject(new Error("unused")) });
    const client = new Client({ name: "t", version: "0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    const local = (await client.listTools()).tools;
    const relayed = buildManifest("1").tools.filter((t) => !["get_modeling_guide", "report_issue"].includes(t.name));
    const essentials = (t: { name: string; description?: string; inputSchema: unknown; annotations?: unknown }) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
      annotations: t.annotations,
    });
    expect(relayed.map(essentials)).toEqual(local.map(essentials));
  });

  it("fit in one WebSocket message and one storage value with room to spare", () => {
    expect(JSON.stringify(buildManifest("1")).length).toBeLessThan(500_000);
  });
});

describe("runRelayTool", () => {
  const handlers = (result: unknown) => ({
    handleApply: () => result,
    handleRead: () => result,
    openDocument: () => "doc",
  });
  const run = async (name: string, result: unknown) =>
    (await runRelayTool({ name, arguments: {} }, handlers(result))).result as ToolResult;

  it("marks a failed operation, and turns a throw into an error result", async () => {
    expect((await run("add_primitive", { ok: false, error: "no" })).isError).toBe(true);
    const thrown = await runRelayTool(
      { name: "add_primitive", arguments: {} },
      {
        handleApply: () => {
          throw new Error("bad args");
        },
        handleRead: () => null,
        openDocument: () => "doc",
      },
    );
    expect(thrown.result).toEqual({ content: [{ type: "text", text: "bad args" }], isError: true });
  });

  it("refuses a result too big to send rather than cutting it", async () => {
    const r = await run("get_scene_summary", { bodies: "x".repeat(200_000) });
    expect(r.isError).toBe(true);
    expect(JSON.stringify(r)).toMatch(/too large[\s\S]*sections/);
  });
});

describe("runRelayTool's payload and document", () => {
  const setup = () => {
    const ran: unknown[] = [];
    let open = "a";
    const record = (p: unknown) => {
      ran.push(p);
      if ((p as { op?: string }).op === "openDocument") open = "b";
      return { ok: true };
    };
    const call = (name: string, args: Record<string, unknown> = {}, known?: string) =>
      runRelayTool(
        { name, arguments: args },
        { handleApply: record, handleRead: record, openDocument: () => open },
        known,
      );
    return { ran, call };
  };

  it("runs the tool that was called, whatever its arguments say", async () => {
    const { ran, call } = setup();
    await call("rename", { op: "delete", featureId: "x" });
    await call("get_scene_summary", { read: "document" });
    expect(ran).toMatchObject([{ op: "rename" }, { read: "sceneSummary" }]);
  });

  it("holds every change in another document until something is read there", async () => {
    const { ran, call } = setup();
    for (let i = 0; i < 3; i++) {
      const refused = await call("add_primitive", {}, "old");
      expect(refused.documentId).toBeUndefined();
      expect(JSON.stringify(refused.result)).toContain("was not run");
    }
    expect(ran).toHaveLength(0);
    const read = await call("get_scene_summary", {}, "old");
    expect(read.documentId).toBe("a");
    expect(JSON.stringify(read.result)).toContain("another document");
    expect((await call("add_primitive", {}, "a")).documentId).toBe("a");
    expect((await call("open_document", { id: "b" }, "a")).documentId).toBe("b");
  });
});

describe("narrowSummary", () => {
  it("keeps a part's named bodies and sections, and what identifies it", () => {
    const part = {
      documentId: "d",
      errors: {},
      bodies: [{ id: "a" }, { id: "b" }],
      sketches: [],
      planes: [],
    } as unknown as SceneSummary;
    expect(narrowSummary(part, { sections: ["bodies"], ids: ["b"] })).toEqual({
      documentId: "d",
      errors: {},
      bodies: [{ id: "b" }],
    });
    expect(narrowSummary(part, {})).toEqual(part);
  });

  it("keeps an assembly's named instances with their parts and mates", () => {
    const asm = {
      kind: "assembly",
      parts: [{ key: "p" }, { key: "q" }],
      instances: [
        { id: "1", part: "p" },
        { id: "2", part: "q" },
        { id: "3", part: "q" },
      ],
      mates: [
        { id: "m", a: { instanceId: "1" }, b: { instanceId: "2" } },
        { id: "n", a: { instanceId: "2" }, b: { instanceId: "3" } },
      ],
    } as unknown as AssemblySummary;
    const r = narrowSummary(asm, { ids: ["1"] });
    expect([r.parts.length, r.instances.length, r.mates.map((m) => m.id)]).toEqual([1, 1, ["m"]]);
  });
});
