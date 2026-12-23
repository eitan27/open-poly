// Running a tool call that came through the hosted relay: the same operations
// and reads as the local bridge, answered as finished MCP content and fitted to
// what remote agents accept in one result.
import { TOOL_DEFS, textResult, toolPayload, toToolResult, type ToolResult } from "./mcpTools";
import type { RelayRequest, ToolOutcome } from "./relayProtocol";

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
  /** The id of the document open in this tab. */
  openDocument: () => string;
}

/** The operations that leave another document open, knowingly. */
const SWITCHES = new Set(["openDocument", "newDocument", "duplicateDocument"]);

/** Run one call. `known` is the document this agent last worked in: if another
 *  is open here (the user switched document, or tab), an agent halfway through
 *  a build mustn't carry on in it unawares, so nothing but a read runs until it
 *  has read something. */
export async function runRelayTool(
  { name, arguments: args }: { name: string; arguments: Record<string, unknown> },
  { handleApply, handleRead, openDocument }: ToolHandlers,
  known?: string,
): Promise<ToolOutcome> {
  const documentId = openDocument();
  const moved = known !== undefined && known !== documentId;
  const tool = byName.get(name);
  if (!tool) return { result: textResult(`Unknown tool: ${name}`, true) };
  if (moved && tool.kind !== "read") {
    const text = `${name} was not run: another document is open in Open Poly than the one you last worked in. Call get_scene_summary to see it. Then continue there, or go back with open_document.`;
    return { result: textResult(text, true) };
  }
  let result: ToolResult;
  try {
    const payload = await (tool.kind === "apply" ? handleApply : handleRead)(toolPayload(tool, args));
    result = await fit(name, toToolResult(tool, { type: "result", id: "", ok: true, payload }));
  } catch (err) {
    result = textResult(String((err as Error)?.message ?? err), true);
  }
  if (moved) {
    const note = { type: "text" as const, text: "Note: this is another document than the one you last worked in." };
    result = { ...result, content: [note, ...result.content] };
  }
  return { result, documentId: SWITCHES.has(tool.target) ? openDocument() : documentId };
}

/** Runs a tab's calls in turn, keeping up with agents that send several at
 *  once. All of those carry the document known when they were sent, so after a
 *  new_document among them, the rest would seem to be meant for the old one. */
export function relayRunner(handlers: ToolHandlers) {
  /** By conversation: its calls still sent for `from` belong in `to`. */
  const moves = new Map<string, { from: string | undefined; to: string }>();
  return async ({ payload, documentId: from, conversation }: RelayRequest): Promise<ToolOutcome> => {
    if (conversation === undefined) return runRelayTool(payload, handlers, from);
    const move = moves.get(conversation);
    // The relay has caught up.
    if (move && move.from !== from) moves.delete(conversation);
    const known = move && move.from === from ? move.to : from;
    const outcome = await runRelayTool(payload, handlers, known);
    const switched = SWITCHES.has(byName.get(payload.name)?.target ?? "");
    if (switched && outcome.documentId !== undefined && !(outcome.result as ToolResult).isError) {
      moves.set(conversation, { from, to: outcome.documentId });
    }
    return outcome;
  };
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
