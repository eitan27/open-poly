// What renders first when the page arrived through a share link: a short
// "loading" while the bundle is fetched and stored (boot.ts), then the app —
// or, if the link is dead, a page that says so.
import { useEffect, useState, type ReactNode } from "react";
import { COPY_PARAM, copyShareIntoWorkspace, loadShareIntoViewer } from "./boot";
import { ShareGoneError } from "./shareClient";
import "./share.css";

type State = { kind: "loading" } | { kind: "ready" } | { kind: "error"; message: string; gone: boolean };

// Once per page, not per mount: StrictMode mounts twice in development, and
// a copy run twice would import everything twice.
let started: Promise<void> | null = null;

export function ShareBoot({ mode, id, children }: { mode: "view" | "copy"; id: string; children: ReactNode }) {
  const [state, setState] = useState<State>({ kind: "loading" });
  useEffect(() => {
    started ??= mode === "view" ? loadShareIntoViewer(id).then(() => undefined) : copyShareIntoWorkspace(id);
    started.then(
      () => {
        if (mode === "copy") {
          const url = new URL(location.href);
          url.searchParams.delete(COPY_PARAM);
          history.replaceState(history.state, "", url.toString());
        }
        setState({ kind: "ready" });
      },
      (e: unknown) =>
        setState({
          kind: "error",
          message: e instanceof Error ? e.message : String(e),
          gone: e instanceof ShareGoneError,
        }),
    );
  }, [mode, id]);

  if (state.kind === "ready") return <>{children}</>;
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
              {state.gone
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
                {mode === "copy" ? "Go to your documents" : "Open Open Poly"}
              </a>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
