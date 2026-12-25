// AI agents (docs/PLAN.md, "Agent"): the top bar's button and badge, and the
// dialog behind them, which says how to connect one, lists the ones allowed,
// and disconnects them. Any MCP client can connect; the steps for the
// best-known ones are in agentGuides.tsx.
import { useState } from "react";
import { Modal } from "./Modal";
import { AGENT_GUIDES } from "./agentGuides";
import { timeAgo } from "../storage/docNames";
import { endPairing, pairingSecret, requestDisconnect } from "../agent/pairing";
import type { AgentLink } from "../agent/useAgentBridge";
import type { AgentInfo } from "../agent/relayProtocol";
import "./DocumentsDialog.css";
import "./DriveDialog.css";
import "../share/share.css";
import "./AgentDialog.css";

const agentName = (a: AgentInfo) => a.name || "An agent";

export const AgentIcon = () => (
  <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true" fill="none" stroke="currentColor">
    <g strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
      <rect x="2.6" y="5" width="10.8" height="8" rx="2" />
      <path d="M8 5V2.6M1 8v2M15 8v2" />
      <path d="M6 8.4v1.2M10 8.4v1.2" />
    </g>
  </svg>
);

/** The badge's words, which narrow windows swap for the icon (chrome.css). */
const BadgeLabel = ({ children }: { children: string }) => (
  <>
    <span className="agent-badge-icon">
      <AgentIcon />
    </span>
    <span className="agent-badge-text">{children}</span>
  </>
);

interface ButtonProps {
  link: AgentLink;
  /** Agents can connect through this site. */
  available: boolean;
  onClaim: () => void;
  onClick: () => void;
}

export function AgentButton({ link, available, onClaim, onClick }: ButtonProps) {
  const connected = link.status === "connected";
  if (link.via === "relay") {
    if (connected && !link.driver) {
      return (
        <span className="agent-elsewhere">
          <button className="agent-badge agent-badge--idle" title="Agent is in another tab" onClick={onClick}>
            <BadgeLabel>Agent is in another tab</BadgeLabel>
          </button>
          <button
            className="text-btn"
            title="Have the agent work in this tab, on the document open here"
            onClick={onClaim}
          >
            Use this tab
          </button>
        </span>
      );
    }
    const { agents, lastCall } = link;
    const label = !connected
      ? "Agent: reconnecting…"
      : agents.length > 1
        ? `● ${agents.length} agents connected`
        : agents.length
          ? `● ${agentName(agents[0])} connected`
          : "Agent: connecting…";
    return (
      <button
        className={"agent-badge" + (connected && agents.length ? "" : " agent-badge--idle")}
        title={lastCall ? `${label}. Last command: ${lastCall.tool}, ${timeAgo(lastCall.at)}` : label}
        onClick={onClick}
      >
        <BadgeLabel>{label}</BadgeLabel>
      </button>
    );
  }
  if (link.via === "local" && connected) {
    return (
      <button className="agent-badge" title="An agent on this computer is connected to this tab" onClick={onClick}>
        <BadgeLabel>● Agent connected</BadgeLabel>
      </button>
    );
  }
  if (!available) return null;
  return (
    <button
      className="text-btn agent-btn"
      title="Have Claude, ChatGPT or another AI agent model here while you watch"
      aria-label="Connect AI agent"
      onClick={onClick}
    >
      <AgentIcon />
      <span className="agent-btn-label">Connect AI agent</span>
    </button>
  );
}

interface DialogProps {
  link: AgentLink;
  available: boolean;
  onClaim: () => void;
  onClose: () => void;
}

export function AgentDialog({ link, available, onClaim, onClose }: DialogProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const disconnect = async (id?: string) => {
    const secret = pairingSecret();
    if (!secret) return;
    setBusy(true);
    setError(null);
    if (id === undefined) await endPairing(secret);
    else if (!(await requestDisconnect(secret, id))) {
      setError("Couldn't reach Open Poly's server. Try again when you're online.");
    }
    setBusy(false);
  };

  const relay = link.via === "relay";
  return (
    <Modal onClose={onClose} ariaLabel="AI agents" className="docs-dialog drive-dialog agent-dialog" escapeCapture>
      <div className="docs-header">
        <h2>{relay ? "AI agents" : "Connect an AI agent"}</h2>
        <button className="row-icon docs-close" title="Close (Esc)" onClick={onClose}>
          ✕
        </button>
      </div>

      {relay && (
        <>
          <p className="share-note agent-subtitle">
            Agents stay connected, across restarts too, until you disconnect them.
          </p>
          <ul className="agent-list">
            {link.agents.map((a) => (
              <li key={a.id}>
                <span className="agent-list-icon">
                  <AgentIcon />
                </span>
                <span className="agent-list-name">
                  <strong>{agentName(a)}</strong>
                  <span className="share-note">
                    via {a.via} · connected {timeAgo(a.connectedAt)}
                  </span>
                </span>
                <button className="text-btn" disabled={busy} onClick={() => void disconnect(a.id)}>
                  Disconnect
                </button>
              </li>
            ))}
          </ul>
          {link.status !== "connected" ? (
            <p>Reconnecting to Open Poly's server…</p>
          ) : link.driver ? (
            link.lastCall && (
              <p className="share-note">
                Last command: {link.lastCall.tool}, {timeAgo(link.lastCall.at)}
              </p>
            )
          ) : (
            <p className="agent-row">
              Agents are working in another tab: they use one at a time, and a newly opened tab takes over.
              <button className="text-btn drive-primary" onClick={onClaim}>
                Use this tab
              </button>
            </p>
          )}
          {/* Also the way out when the server, which knows who they are, can't be
              reached. */}
          {(link.agents.length !== 1 || link.status !== "connected") && (
            <div className="share-actions">
              <button className="text-btn" disabled={busy} onClick={() => void disconnect()}>
                Disconnect all
              </button>
            </div>
          )}
        </>
      )}
      {link.via === "local" && link.status === "connected" && (
        <p>An agent on this computer is connected to this tab through the local MCP server.</p>
      )}

      {available && <HowTo another={relay} />}
      {error && <p className="share-warn">{error}</p>}
    </Modal>
  );
}

function HowTo({ another }: { another: boolean }) {
  const url = `${window.location.origin}/mcp`;
  const [guideId, setGuideId] = useState(AGENT_GUIDES[0].id);
  const guide = AGENT_GUIDES.find((g) => g.id === guideId) ?? AGENT_GUIDES[0];
  const text = guide.copy?.(url) ?? url;
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* the field is selectable as a fallback */
    }
  };
  return (
    <>
      {another ? (
        <h3 className="agent-another">Connect another</h3>
      ) : (
        <p>
          An AI agent can model in Open Poly while you watch: ask it for a part and it builds it here, step by step.
        </p>
      )}
      <label className="agent-pick">
        Your agent
        <select
          className="set-select"
          value={guide.id}
          onChange={(e) => {
            setGuideId(e.target.value);
            setCopied(false);
          }}
        >
          {AGENT_GUIDES.map((g) => (
            <option key={g.id} value={g.id}>
              {g.name}
            </option>
          ))}
        </select>
      </label>
      <ol className="agent-steps">
        <li>
          {guide.step}
          <div className="share-link-row">
            <input
              readOnly
              value={text}
              aria-label={guide.copy ? "Text to copy" : "MCP server address"}
              onFocus={(e) => e.currentTarget.select()}
            />
            <button className="text-btn drive-primary" onClick={() => void copy()}>
              {copied ? "Copied" : "Copy"}
            </button>
          </div>
          {guide.then && <div className="agent-then">{guide.then}</div>}
          {guide.note && <div className="share-note agent-then">{guide.note}</div>}
        </li>
        <li>It opens a page here that asks for your permission. Open it in this browser, and choose Allow.</li>
        <li>Keep Open Poly open in a tab, and ask the agent in {guide.place ?? guide.name} to model something.</li>
      </ol>
      <p className="share-note">
        While it's connected, the agent can read and change the documents in this browser, and its provider receives
        what it reads. <a href="/privacy#agents">Privacy</a>
      </p>
    </>
  );
}
