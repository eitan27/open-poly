// What renders first when the page arrived through a share link: a short
// "loading" while the bundle is fetched and stored (boot.ts), then the app —
// or, if the link is dead, a page that says so.
import { useEffect, useState, type ReactNode } from "react";
import { COPY_PARAM, copyShareIntoWorkspace, loadShareIntoViewer, type CopyOutcome } from "./boot";
import { setActiveDocId } from "../storage/db";
import { ShareGoneError } from "./shareClient";
import "./share.css";

type State =
  | { kind: "loading" }
  | { kind: "ready" }
  | { kind: "existing"; docId: string; name: string }
  | { kind: "error"; message: string; gone: boolean; disabled?: boolean };

// Once per page, not per mount: StrictMode mounts twice in development, and
// a copy run twice would import everything twice.
let started: Promise<CopyOutcome> | null = null;

export function ShareBoot({ mode, id, children }: { mode: "view" | "copy"; id: string; children: ReactNode }) {
  const [state, setState] = useState<State>({ kind: "loading" });
  const run = (again: boolean) => {
    started ??=
      mode === "view"
        ? loadShareIntoViewer(id).then(() => ({ kind: "copied" as const }))
        : copyShareIntoWorkspace(id, { again });
    started.then(
      (outcome) => {
        if (outcome.kind === "existing") {
          started = null; // a choice to make: either answer runs again
          setState({ kind: "existing", docId: outcome.docId, name: outcome.name });
          return;
        }
        ready();
      },
      (e: unknown) =>
        setState({
          kind: "error",
          message: e instanceof Error ? e.message : String(e),
          gone: e instanceof ShareGoneError,
          disabled: e instanceof ShareGoneError && e.disabled,
        }),
    );
  };
  const ready = () => {
    if (mode === "copy") {
      const url = new URL(location.href);
      url.searchParams.delete(COPY_PARAM);
      history.replaceState(history.state, "", url.toString());
    }
    setState({ kind: "ready" });
  };
  useEffect(() => {
    run(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, id]);

  if (state.kind === "ready") return <>{children}</>;
  if (state.kind === "existing") {
    return (
      <div className="share-boot">
        <div className="share-boot-card">
          <div className="share-boot-logo">Open Poly</div>
          <h1>You already have a copy</h1>
          <p>
            “{state.name}” in your documents is a copy of this link. Open it to keep working on it: if the owner has
            shared a newer version, you can bring their changes into it there.
          </p>
          <div className="share-boot-actions">
            <button
              className="share-boot-link"
              onClick={() => {
                setActiveDocId(state.docId);
                ready();
              }}
            >
              Open my copy
            </button>
            <button
              className="share-boot-link"
              onClick={() => {
                setState({ kind: "loading" });
                run(true);
              }}
            >
              Make another copy
            </button>
            <a className="share-boot-link" href={`/view/${encodeURIComponent(id)}`}>
              Back to the shared document
            </a>
          </div>
        </div>
      </div>
    );
  }
  return (
    <div className="share-boot">
      <div className="share-boot-card">
        <div className="share-boot-logo">Open Poly</div>
        {state.kind === "loading" ? (
          <p>
            <span className="status-spinner" aria-hidden />{" "}
            {mode === "view" ? "Opening the shared document…" : "Copying it into your documents…"}
          </p>
        ) : (
          <>
            <h1>
              {state.disabled
                ? "This link has been disabled"
                : state.gone
                  ? "This link no longer works"
                  : mode === "copy"
                    ? "Couldn't copy this document"
                    : "Couldn't open this link"}
            </h1>
            <p>{state.message}</p>
            <div className="share-boot-actions">
              {/* A dead link stays dead; anything else (offline, busy) may
                  work on a second try. */}
              {!state.gone && (
                <button className="share-boot-link" onClick={() => location.reload()}>
                  Try again
                </button>
              )}
              {mode === "copy" && !state.gone && (
                <a className="share-boot-link" href={`/view/${encodeURIComponent(id)}`}>
                  Back to the shared document
                </a>
              )}
              <a className="share-boot-link" href="/">
                {mode === "copy" ? "Go to your documents" : "Go to Open Poly"}
              </a>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
