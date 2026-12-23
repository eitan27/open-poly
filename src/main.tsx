import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import { requestPersistentStorage, startServiceWorker } from "./pwa";
import { applyTheme, loadSettings, resolveTheme } from "./settings/settings";
import { VIEW_SHARE_ID } from "./share/viewMode";
import { COPY_PARAM } from "./share/boot";
import { ShareBoot } from "./share/ShareBoot";
import { AuthorizePage } from "./agent/AuthorizePage";
import "./index.css";

// Before the first render, so the app never paints a frame of the wrong theme
// (React's effects run after the browser has already shown that frame).
applyTheme(resolveTheme(loadSettings().theme));

startServiceWorker();
// A share link's viewer holds only a throwaway copy: nothing worth asking
// the browser to keep.
if (!VIEW_SHARE_ID) requestPersistentStorage();

// A share link (share/boot.ts) prepares the documents before the app reads
// them: the viewer's copy, or Copy to my workspace's import.
const copyId = new URLSearchParams(location.search).get(COPY_PARAM);
const shareBoot = VIEW_SHARE_ID
  ? { mode: "view" as const, id: VIEW_SHARE_ID }
  : copyId && /^(?:[A-Za-z0-9_-]{12}|[A-Za-z0-9_-]{22})$/.test(copyId)
    ? { mode: "copy" as const, id: copyId }
    : null;

// An agent asking to connect sent the user here (server/agent/http.ts).
const authorizing = /^\/agent\/authorize\/?$/.test(location.pathname);

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    {authorizing ? (
      <AuthorizePage />
    ) : shareBoot ? (
      <ShareBoot mode={shareBoot.mode} id={shareBoot.id}>
        <App />
      </ShareBoot>
    ) : (
      <App />
    )}
  </StrictMode>,
);
