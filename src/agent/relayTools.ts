// Running a tool call that came through the hosted relay: the same operations
// and reads as the local bridge, answered as finished MCP content and fitted to
// what remote agents accept in one result.
import { TOOL_DEFS, textResult, toolPayload, toToolResult, type ToolResult } from "./mcpTools";

/** Remote clients cap a result (~150,000 characters at the ones that say). */
export const MAX_TEXT = 140_000;
/** Screenshots go out at most this big: enough to check a model by, and a
 *  fraction of a high-density screen's capture. */
const MAX_IMAGE_SIDE = 1024;
/** Past this many base64 characters a PNG goes as a JPEG instead. */
const MAX_PNG = 400_000;

const byName = new Map(TOOL_DEFS.map((t) => [t.name, t]));

export interface ToolHandlers {
  handleApply: (payload: unknown) => unknown | Promise<unknown>;
  handleRead: (payload: unknown) => unknown | Promise<unknown>;
}

export async function runRelayTool(
  { name, arguments: args }: { name: string; arguments: Record<string, unknown> },
  { handleApply, handleRead }: ToolHandlers,
): Promise<ToolResult> {
  const tool = byName.get(name);
  if (!tool) return textResult(`Unknown tool: ${name}`, true);
  try {
    const payload = await (tool.kind === "apply" ? handleApply : handleRead)(toolPayload(tool, args));
    return await fit(name, toToolResult(tool, { type: "result", id: "", ok: true, payload }));
  } catch (err) {
    return textResult(String((err as Error)?.message ?? err), true);
  }
}

async function fit(name: string, result: ToolResult): Promise<ToolResult> {
  const chars = result.content.reduce((n, c) => n + (c.type === "text" ? c.text.length : 0), 0);
  if (chars > MAX_TEXT) {
    const how =
      name === "get_scene_summary" || name === "get_document"
        ? "Call get_scene_summary with `sections` and/or `ids` to read only the part you need."
        : "Ask for less at once.";
    return textResult(`The result is too large to send (${chars.toLocaleString("en-US")} characters). ${how}`, true);
  }
  const content = await Promise.all(result.content.map((c) => (c.type === "image" ? shrink(c) : c)));
  return { ...result, content };
}

type Image = Extract<ToolResult["content"][number], { type: "image" }>;

async function shrink(image: Image): Promise<Image> {
  const blob = await (await fetch(`data:${image.mimeType};base64,${image.data}`)).blob();
  const bitmap = await createImageBitmap(blob);
  try {
    const scale = Math.min(1, MAX_IMAGE_SIDE / Math.max(bitmap.width, bitmap.height));
    if (scale === 1 && image.data.length <= MAX_PNG) return image;
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    const g = canvas.getContext("2d")!;
    g.imageSmoothingQuality = "high";
    g.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const png = canvas.toDataURL("image/png");
    const url = png.length <= MAX_PNG ? png : canvas.toDataURL("image/jpeg", 0.88);
    const comma = url.indexOf(",");
    return { type: "image", data: url.slice(comma + 1), mimeType: url.slice("data:".length, url.indexOf(";")) };
  } finally {
    bitmap.close();
  }
}
