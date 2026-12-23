// /agent/authorize: an agent asking to connect sends the user's browser here
// (it's the OAuth authorization endpoint, server/agent/http.ts). A page of the
// app, so that Allow ties the agent to THIS browser, whose documents it will
// work on: the app's other tabs share the pairing (pairing.ts).
import { useEffect, useState } from "react";
import { buildManifest } from "./relayManifest";
import { keepPairing, newPairingSecret, pairingSecret } from "./pairing";
import "../share/share.css";
import "../ui/DriveDialog.css";
import "../ui/AgentDialog.css";

type State =
  | { kind: "loading" }
  | { kind: "ask"; name: string; via: string; denyUrl: string; busy?: boolean; error?: string }
  | { kind: "done"; allowed: boolean }
  | { kind: "error"; message: string; redirect?: string };

const UNREACHABLE = "Couldn't reach Open Poly's server. Check your connection and try again.";
const OFF = "Agents can't connect to this copy of Open Poly.";

async function call(path: string, body: object): Promise<Record<string, string>> {
  const res = await fetch(`/api/agent/${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ query: window.location.search, ...body }),
  });
  if (res.status === 503) throw new Error(OFF);
  if (!res.ok) throw new Error(UNREACHABLE);
  return (await res.json()) as Record<string, string>;
}

/** Another site must not show this page inside its own, where it could trick a
 *  click on Allow. (public/_headers says so too; this covers the offline copy.) */
const FRAMED = window.top !== window.self;

/** False until this page has been in front for a moment. A site could lay a
 *  window over it that closes halfway through a double click, so that the
 *  second click lands on Allow before anyone has read the page. */
function useSettledFocus(): boolean {
  const [settled, setSettled] = useState(false);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const restart = () => {
      clearTimeout(timer);
      setSettled(false);
      timer = setTimeout(() => setSettled(true), 600);
    };
    restart();
    window.addEventListener("focus", restart);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("focus", restart);
    };
  }, []);
  return settled;
}

export function AuthorizePage() {
  const [state, setState] = useState<State>({ kind: "loading" });
  const settled = useSettledFocus();

  useEffect(() => {
    if (FRAMED) return;
    let stale = false;
    call("request", {}).then(
      (r) => {
        if (stale) return;
        if (r.error) setState({ kind: "error", message: r.error, redirect: r.redirect });
        else setState({ kind: "ask", name: r.name || "An agent", via: r.via, denyUrl: r.denyUrl });
      },
      (e: unknown) => {
        if (!stale) setState({ kind: "error", message: e instanceof TypeError ? UNREACHABLE : (e as Error).message });
      },
    );
    return () => {
      stale = true;
    };
  }, []);

  const allow = async () => {
    if (state.kind !== "ask") return;
    setState({ ...state, busy: true, error: undefined });
    try {
      const secret = pairingSecret() ?? newPairingSecret();
      const r = await call("approve", { secret, manifest: buildManifest(__BUILD_ID__) });
      if (r.error) {
        setState({ kind: "error", message: r.error, redirect: r.redirect });
        return;
      }
      keepPairing(secret);
      leave(r.redirect, true);
    } catch (e) {
      setState({ ...state, busy: false, error: e instanceof TypeError ? UNREACHABLE : (e as Error).message });
    }
  };

  /** Back to the agent. If that opens an app, this page stays where it is. */
  const leave = (url: string, allowed: boolean) => {
    setState({ kind: "done", allowed });
    window.location.assign(url);
  };

  if (FRAMED) return null;
  return (
    <div className="share-boot">
      <div className="share-boot-card agent-ask">
        <div className="share-boot-logo">Open Poly</div>
        {state.kind === "loading" && <p>One moment…</p>}
        {state.kind === "ask" && (
          <>
            <h1>Let {state.name} use Open Poly?</h1>
            <p className="agent-ask-via">
              Your answer goes to <strong>{state.via}</strong>.
            </p>
            <p>It will be able to:</p>
            <ul>
              <li>read the documents in this browser, and see pictures of the model;</li>
              <li>change them while Open Poly is open here (you can undo its modeling), and make new ones.</li>
            </ul>
            <p>It can't delete your documents. It stays connected until you disconnect it in Open Poly.</p>
            <p className="share-note">
              Only allow this if you have just asked {state.name === "An agent" ? "an agent" : state.name} to connect.
              Its provider receives what it reads. <a href="/privacy#agents">Privacy</a>
            </p>
            {state.error && <p className="share-warn">{state.error}</p>}
            <div className="share-actions">
              <button className="text-btn" disabled={state.busy} onClick={() => leave(state.denyUrl, false)}>
                Deny
              </button>
              <button className="text-btn drive-primary" disabled={state.busy || !settled} onClick={() => void allow()}>
                {state.busy ? "Connecting…" : "Allow"}
              </button>
            </div>
          </>
        )}
        {state.kind === "done" && (
          <>
            <h1>{state.allowed ? "Allowed" : "Not allowed"}</h1>
            <p>
              {state.allowed
                ? "Go back to the agent, and keep Open Poly open in a tab of this browser while it works."
                : "The agent wasn't given access. You can close this page."}
            </p>
            <a className="share-boot-link" href="/">
              Go to Open Poly
            </a>
          </>
        )}
        {state.kind === "error" && (
          <>
            <h1>This agent can't connect</h1>
            <p>{state.message}</p>
            <div className="share-boot-actions agent-ask">
              {state.redirect && (
                <a className="share-boot-link" href={state.redirect}>
                  Back to the agent
                </a>
              )}
              <a className="share-boot-link" href="/">
                Go to Open Poly
              </a>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
