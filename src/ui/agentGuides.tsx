// How to add Open Poly to the best-known agents, for the agent dialog. Any
// other agent works too: `other` is the general wording. Checked against each
// product's own documentation in December 2026. Menus move, so each step names
// as little of them as it can.
import type { ReactNode } from "react";

export interface AgentGuide {
  id: string;
  name: string;
  /** Where to talk to it ("ask the agent in …"), when the name doesn't say. */
  place?: string;
  /** What to do, before the text to copy. */
  step: ReactNode;
  /** The text to copy, when it isn't the address itself. */
  copy?: (url: string) => string;
  /** What to do after pasting it. */
  then?: ReactNode;
  /** Who can't use it, or what else to know. */
  note?: ReactNode;
}

const link = (href: string, text: string) => (
  <a href={href} target="_blank" rel="noopener noreferrer">
    {text}
  </a>
);

export const AGENT_GUIDES: AgentGuide[] = [
  {
    id: "claude",
    name: "Claude",
    step: (
      <>
        Open {link("https://claude.ai/customize/connectors", "Claude's connectors")}, choose <b>Add</b>, then{" "}
        <b>Add custom connector</b>, and paste this address:
      </>
    ),
    note: "On a Team or Enterprise plan, an owner adds it first, in the organization's settings.",
  },
  {
    id: "chatgpt",
    name: "ChatGPT",
    step: (
      <>
        On ChatGPT's website, open <b>Plugins</b>, choose <b>+</b>, then <b>Add custom MCP server</b>, and paste this
        address:
      </>
    ),
    note: "OpenAI offers this on Business, Enterprise and Edu plans. Other plans may not show it.",
  },
  {
    id: "gemini",
    name: "Gemini",
    step: (
      <>
        On {link("https://gemini.google.com", "Gemini's website")}, open <b>Settings</b>, <b>Connected Apps</b>, then{" "}
        <b>Add a custom app</b>, and paste this address:
      </>
    ),
    note: "Google doesn't offer custom apps to every account yet.",
  },
  {
    id: "grok",
    name: "Grok",
    step: (
      <>
        Open {link("https://grok.com/connectors", "Grok's connectors")}, choose <b>New Connector</b>, then <b>Custom</b>
        , and paste this address:
      </>
    ),
    note: "On a Business or Enterprise plan, an admin adds it first.",
  },
  {
    id: "claude-code",
    name: "Claude Code",
    step: "Run this in a terminal:",
    copy: (url) => `claude mcp add --transport http open-poly ${url}`,
    then: (
      <>
        Then start Claude Code, enter <code>/mcp</code>, and sign in to open-poly.
      </>
    ),
  },
  {
    id: "codex",
    name: "Codex",
    step: "Run this in a terminal:",
    copy: (url) => `codex mcp add open-poly --url ${url}`,
    then: (
      <>
        If it doesn't ask you to sign in, run <code>codex mcp login open-poly</code>.
      </>
    ),
  },
  {
    id: "cursor",
    name: "Cursor",
    step: (
      <>
        Add this to the file <code>~/.cursor/mcp.json</code>:
      </>
    ),
    copy: (url) => `{ "mcpServers": { "open-poly": { "url": "${url}" } } }`,
    then: (
      <>
        If the file already lists servers, add only the <code>open-poly</code> part to them. Then connect it in Cursor's
        MCP settings.
      </>
    ),
  },
  {
    id: "vscode",
    name: "VS Code",
    step: (
      <>
        In the Command Palette, run <b>MCP: Add Server</b>, choose <b>HTTP</b>, and paste this address:
      </>
    ),
  },
  {
    id: "other",
    name: "Another agent",
    place: "its own app",
    step: "In your agent's settings, add a custom connector (or “remote MCP server”) with this address:",
    note: "Any agent that supports remote MCP servers can connect. If it asks how to sign in, choose OAuth.",
  },
];
