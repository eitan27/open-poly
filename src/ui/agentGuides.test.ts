import { describe, expect, it } from "vitest";
import { AGENT_GUIDES } from "./agentGuides";

const url = "https://openpoly.dev/mcp";

describe("agent guides", () => {
  it("each give the address to copy, and end with the general one", () => {
    for (const g of AGENT_GUIDES) expect(g.copy?.(url) ?? url, g.id).toContain(url);
    expect(new Set(AGENT_GUIDES.map((g) => g.id)).size).toBe(AGENT_GUIDES.length);
    expect(AGENT_GUIDES.at(-1)?.id).toBe("other");
  });

  it("give Cursor a valid settings file", () => {
    const text = AGENT_GUIDES.find((g) => g.id === "cursor")?.copy?.(url) ?? "";
    expect(JSON.parse(text)).toEqual({ mcpServers: { "open-poly": { url } } });
  });
});
