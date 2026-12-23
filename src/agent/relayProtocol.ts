// The wire format between a browser tab and the hosted relay (server/agent/):
// docs/PLAN.md, "Agent". Imported by both, so keep it dependency-free and
// isomorphic. The local hub's format is protocol.ts.
//
// The relay knows nothing about modelling. The tab brings its own tool list
// (the manifest) and answers each call with finished MCP content, so the relay
// needs no redeploy when an operation changes, and previews can share it.

export const RELAY_PROTOCOL_VERSION = 1;

/** The WebSocket subprotocol. The tab also offers `openpoly.key.<secret>`: the
 *  pairing secret travels in the handshake's headers, never in a URL. */
export const RELAY_SUBPROTOCOL = "openpoly.v1";
export const RELAY_KEY_PREFIX = "openpoly.key.";

/** Keep-alive the relay answers without waking (WebSocket auto-response). */
export const RELAY_PING = "ping";
export const RELAY_PONG = "pong";

/** Close code: this browser has no agents any more (they were disconnected
 *  from another tab, or the approval was never completed). Don't reconnect. */
export const CLOSE_UNPAIRED = 4001;

/** Close code: this site has its agent connection switched off. Don't
 *  reconnect until the page is loaded again, but keep the pairing. */
export const CLOSE_OFF = 4002;

/** A connected agent, as the app lists it. */
export interface AgentInfo {
  id: string;
  /** What it calls itself; self-declared, so display text only. */
  name: string;
  /** Where its approval went back to: "claude.ai", "an app on this device". */
  via: string;
  connectedAt: number;
}

export interface ManifestTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean };
}

/** Everything the relay serves about Open Poly's MCP surface. */
export interface Manifest {
  /** The build that made it. */
  version: string;
  instructions: string;
  tools: ManifestTool[];
  /** Tools the relay answers itself, open tab or not: name → text. */
  staticResults: Record<string, string>;
  /** The modeling guide, served as a resource and a prompt. */
  guide: {
    resource: { name: string; uri: string; title: string; description: string; mimeType: string };
    prompt: { name: string; description: string };
    text: string;
  };
}

/** Tab → relay, first message. */
export interface RelayHello {
  type: "hello";
  protocolVersion: number;
  /** One per page load, so a tab that reconnects replaces its old socket. */
  tabId: string;
  /** Take the agent over: a newly opened tab, or the one that had it before
   *  its connection dropped. Otherwise it only stands by. */
  claim: boolean;
}

/** Tab → relay: "Use this tab". */
export interface RelayClaim {
  type: "claim";
}

/** Tab → relay, when it becomes the driver. */
export interface RelayManifest {
  type: "manifest";
  manifest: Manifest;
}

/** What a tool call came to. */
export interface ToolOutcome {
  /** An MCP CallToolResult. */
  result: unknown;
  /** The document the agent now knows it's working in. Unset when the call was
   *  refused because that's not the one open here. */
  documentId?: string;
}

/** Tab → relay: the outcome of a request. */
export interface RelayResult {
  type: "result";
  id: string;
  ok: boolean;
  payload?: ToolOutcome;
  error?: { message: string };
}

/** Relay → tab: whether this tab gets the agent's calls, and who's connected. */
export interface RelayState {
  type: "state";
  driver: boolean;
  agents: AgentInfo[];
}

/** Relay → tab: run one tool. */
export interface RelayRequest {
  type: "request";
  id: string;
  kind: "tool";
  payload: { name: string; arguments: Record<string, unknown> };
  /** The calling agent's name. */
  agent: string;
  /** Which of its conversations this is, if it says; else the same for all. */
  conversation?: string;
  /** The document it last worked in (ToolOutcome.documentId), in any tab. The
   *  tab won't let it change another one before it has read something there. */
  documentId?: string;
}

/** Relay → tab: nobody is waiting for this request any more. Drop it if it
 *  hasn't started. */
export interface RelayCancel {
  type: "cancel";
  id: string;
}

export type TabToRelay = RelayHello | RelayClaim | RelayManifest | RelayResult;
export type RelayToTab = RelayState | RelayRequest | RelayCancel;
