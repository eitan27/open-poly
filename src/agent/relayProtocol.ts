// The wire format between a browser tab and the hosted relay (server/agent/):
// docs/MCP-RELAY-DESIGN.md. Imported by both, so keep it dependency-free and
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
  /** The same across reloads of one tab. */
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

/** Tab → relay: the outcome of a request. `payload` is an MCP CallToolResult. */
export interface RelayResult {
  type: "result";
  id: string;
  ok: boolean;
  payload?: unknown;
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
}

export type TabToRelay = RelayHello | RelayClaim | RelayManifest | RelayResult;
export type RelayToTab = RelayState | RelayRequest;
