// Mounts the agent command layer into the live app. Builds an AgentContext that
// reads the latest committed state through refs (never a stale closure — mirrors
// Viewport's selectionRef) and routes mutations through the undo setter. Owns the
// WebSocket bridge client: it dials the hosted relay (once the user has allowed
// an agent) or the local hub, services requests via the command layer, and
// surfaces the connection for the "Agent connected" badge. Also exposes `window.__openpoly = { apply, read }` in dev for manual
// console testing without any networking.
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import {
  animateMate,
  animateMotion,
  applyOperation,
  checkInterferenceRead,
  getDocument,
  readSceneSummary,
  getSelection,
  listDocuments,
  listFolderTree,
  screenshot,
  type AgentContext,
  type AgentMesh,
  type RegenSettle,
} from "./commands";
import {
  operationSchema,
  readQuerySchema,
  OPERATION_NAMES,
  READ_NAMES,
  type DocumentListing,
  type Operation,
  type OpResult,
  type ReadQuery,
  type AssemblySummary,
  type SceneSummary,
} from "./operations";
import { BridgeClient, type BridgeStatus } from "./bridgeClient";
import { BRIDGE_URL, PROTOCOL_VERSION, type HelloMsg, type RequestMsg } from "./protocol";
import {
  CLOSE_OFF,
  CLOSE_UNPAIRED,
  RELAY_KEY_PREFIX,
  RELAY_PING,
  RELAY_PROTOCOL_VERSION,
  RELAY_SUBPROTOCOL,
  type AgentInfo,
  type RelayHello,
  type RelayRequest,
  type RelayState,
} from "./relayProtocol";
import { forgetPairing, pairingSecret, settleDisconnects, subscribePairing } from "./pairing";
import { buildManifest } from "./relayManifest";
import { relayRunner } from "./relayTools";
import { narrowSummary } from "./summaryFilter";
import type { AssemblyAgentState } from "./assemblySummary";
import type { AssemblyDoc } from "../assembly/types";
import { genId } from "../document/document";
import type { Document } from "../document/types";
import type { SectionViewState } from "../document/sectionView";
import type { Selection } from "../selection/types";
import type { ViewName, ViewportApi } from "../viewport/types";
import { READ_ONLY } from "../share/viewMode";

interface BridgeDeps {
  /** The saved document has loaded. Before that, an agent would be working on
   *  a placeholder that's about to be replaced. */
  ready: boolean;
  doc: Document;
  /** The useHistory setter — each agent op becomes its own undo step. */
  setDoc: (next: Document) => void;
  selection: Selection[];
  setSelection: (sel: Selection[]) => void;
  /** Section view — pure viewport state, like selection (no undo/regen). */
  sectionView: SectionViewState;
  setSectionView: (next: SectionViewState) => void;
  /** Latest regenerated bodies, fed synchronously when regen settles. */
  meshesRef: RefObject<AgentMesh[]>;
  /** Merged per-feature error map (resolve + kernel), refreshed each regen. */
  errorsRef: RefObject<Record<string, string>>;
  warningsRef: RefObject<Record<string, string>>;
  /** Resolves after the next kernel regen settles. */
  waitForRegen: () => Promise<RegenSettle>;
  viewApiRef: RefObject<ViewportApi | null>;
  /** Multi-document workspace API. App refreshes the ref each
   *  render so the getters/actions always see the latest switch-flow closures. */
  docApiRef: RefObject<AgentContext["documents"]>;
  /** The open assembly's state (null: a part is open). App refreshes it each
   *  render, like docApiRef. */
  assemblyRef: RefObject<AssemblyAgentState | null>;
  /** Editing the open assembly (App refreshes it each render). */
  assemblyEditRef: RefObject<AgentContext["assemblyEdit"]>;
}

/** The dev-console handle. `apply` validates the op with the shared zod schema
 *  (so console typos get readable errors) and resolves once regen settles;
 *  `read` runs a typed read query. */
export interface OpenPolyApi {
  apply(op: Operation): Promise<OpResult>;
  /** `documents` resolves async (IndexedDB); the rest return synchronously. */
  read(
    query: ReadQuery,
  ): Document | AssemblyDoc | SceneSummary | AssemblySummary | Selection[] | string | null | Promise<DocumentListing[]>;
  document(): Document | AssemblyDoc;
  summary(): SceneSummary | AssemblySummary;
  selection(): Selection[];
  screenshot(view?: ViewName): string | null;
  /** Project a world point to canvas CSS pixels (dev/console + e2e scripts:
   *  lets a test compute where to synthesize a real viewport click). */
  worldToScreen(p: [number, number, number]): { x: number; y: number } | null;
}

declare global {
  interface Window {
    __openpoly?: OpenPolyApi;
  }
}

/** The tab's connection to agents, for the badge and the dialog. */
export interface AgentLink {
  /** The local hub (an agent on this computer, in development), the hosted
   *  relay, or neither. */
  via: "local" | "relay" | null;
  status: BridgeStatus;
  /** Whether agents' commands come to this tab. The relay sends them to one of
   *  the browser's tabs at a time. */
  driver: boolean;
  /** The agents allowed to connect (relay only). */
  agents: AgentInfo[];
  /** The last command run here through the relay. */
  lastCall: { agent: string; tool: string; at: number } | null;
}

const NO_LINK: AgentLink = { via: null, status: "disconnected", driver: false, agents: [], lastCall: null };

export interface AgentBridge {
  ctx: AgentContext;
  link: AgentLink;
  /** Bring the agents' commands to this tab. */
  claim: () => void;
}

/** Well inside the idle limits of the proxies on the way. */
const PING_EVERY_MS = 50_000;
/** Each try costs the site a request out of a daily allowance, and a relay that
 *  is switched off or over its limit can stay away for hours. */
const RELAY_MAX_BACKOFF_MS = 5 * 60_000;

/** Whether this instance is running locally (so the agent bridge, which dials a
 *  hub on 127.0.0.1, is worth starting). True for the Vite dev server and for a
 *  build opened from a loopback / *.local host; false for a public deployment.
 *  TODO: replace this host sniff with an explicit signal — a build-time flag,
 *  an env var, or a user-facing "enable agent" toggle — for a more robust and
 *  generic condition (e.g. so a LAN-hosted dev box or a remote hub can opt in). */
function isLocalDeployment(): boolean {
  if (import.meta.env.DEV) return true;
  if (typeof window === "undefined") return false;
  const h = window.location.hostname;
  return h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "[::1]" || h.endsWith(".local");
}

/** A browser driven by automation (Playwright, WebDriver) that wasn't opened
 *  with `?agent` in its URL. */
function isAutomatedWithoutOptIn(): boolean {
  if (typeof navigator === "undefined" || !navigator.webdriver) return false;
  return !new URLSearchParams(window.location.search).has("agent");
}

export function useAgentBridge(deps: BridgeDeps): AgentBridge {
  // Refs always hold the latest committed state, so ctx getters never close over
  // stale values. `setDoc` also writes docRef synchronously so a chain of ops in
  // one tick composes (each sees the prior op's doc) before React re-renders.
  const docRef = useRef(deps.doc);
  docRef.current = deps.doc;
  const selectionRef = useRef(deps.selection);
  selectionRef.current = deps.selection;
  const setDocRef = useRef(deps.setDoc);
  setDocRef.current = deps.setDoc;
  const setSelectionRef = useRef(deps.setSelection);
  setSelectionRef.current = deps.setSelection;
  const sectionViewRef = useRef(deps.sectionView);
  sectionViewRef.current = deps.sectionView;
  const setSectionViewRef = useRef(deps.setSectionView);
  setSectionViewRef.current = deps.setSectionView;
  const waitForRegenRef = useRef(deps.waitForRegen);
  waitForRegenRef.current = deps.waitForRegen;
  // These refs are owned by App's regen effect (synchronously fresh on settle).
  const meshesRef = deps.meshesRef;
  const errorsRef = deps.errorsRef;
  const warningsRef = deps.warningsRef;
  const viewApiRef = deps.viewApiRef;

  const ctx = useMemo<AgentContext>(
    () => ({
      getDoc: () => docRef.current,
      setDoc: (next) => {
        docRef.current = next;
        setDocRef.current(next);
      },
      getSelection: () => selectionRef.current,
      setSelection: (sel) => {
        selectionRef.current = sel;
        setSelectionRef.current(sel);
      },
      getSectionView: () => sectionViewRef.current,
      setSectionView: (next) => {
        sectionViewRef.current = next;
        setSectionViewRef.current(next);
      },
      getMeshes: () => meshesRef.current,
      getErrors: () => errorsRef.current,
      getWarnings: () => warningsRef.current,
      waitForRegen: () => waitForRegenRef.current(),
      getAssembly: () => deps.assemblyRef.current,
      assemblyEdit: {
        commit: (next) => deps.assemblyEditRef.current.commit(next),
        readSource: (id) => deps.assemblyEditRef.current.readSource(id),
        settle: (before) => deps.assemblyEditRef.current.settle(before),
        // The function itself: it also carries the parts' curves (FrameOf).
        get frameOf() {
          return deps.assemblyEditRef.current.frameOf;
        },
        kernel: () => deps.assemblyEditRef.current.kernel?.() ?? null,
      },
      getViewport: () => viewApiRef.current,
      // Delegate through the ref so the ctx stays stable while App's switch
      // flow callbacks (which close over doc/docName/rawMeshes) are refreshed.
      documents: {
        info: () => deps.docApiRef.current.info(),
        open: (id) => deps.docApiRef.current.open(id),
        create: (kind) => deps.docApiRef.current.create(kind),
        duplicate: (id) => deps.docApiRef.current.duplicate(id),
        rename: (id, name) => deps.docApiRef.current.rename(id, name),
      },
    }),
    [meshesRef, errorsRef, warningsRef, viewApiRef, deps.docApiRef, deps.assemblyRef, deps.assemblyEditRef],
  );

  // Apply/read handlers shared by the WS bridge and the dev console. Validate
  // every payload with the shared zod schemas (same as the MCP server will).
  const handleApply = useMemo(
    () =>
      (payload: unknown): Promise<OpResult> =>
        applyOperation(ctx, operationSchema.parse(payload)),
    [ctx],
  );
  const handleRead = useMemo(
    () => (payload: unknown) => {
      const q = readQuerySchema.parse(payload);
      switch (q.read) {
        case "document":
          return getDocument(ctx);
        case "sceneSummary":
          return narrowSummary(readSceneSummary(ctx), q);
        case "selection":
          return getSelection(ctx);
        case "documents":
          return listDocuments(ctx); // async — the bridge awaits handler results
        case "folders":
          return listFolderTree(); // async
        case "screenshot":
          return screenshot(ctx, { view: q.view, fit: q.fit ?? true });
        case "animateMate":
          return animateMate(ctx, q);
        case "animateMotion":
          return animateMotion(ctx, q);
        case "checkInterference":
          return checkInterferenceRead(ctx, q); // async — the bridge awaits handler results
      }
    },
    [ctx],
  );

  const [link, setLink] = useState<AgentLink>(NO_LINK);
  const sessionIdRef = useRef<string>("");
  if (!sessionIdRef.current) sessionIdRef.current = genId();
  const secret = useSyncExternalStore(subscribePairing, pairingSecret);
  const claimRef = useRef(() => {});
  const { ready } = deps;

  // Disconnects the server hasn't heard of yet.
  useEffect(() => {
    void settleDisconnects();
    const retry = () => void settleDisconnects();
    window.addEventListener("online", retry);
    return () => window.removeEventListener("online", retry);
  }, []);

  // The hosted relay, from the moment the user allows an agent until they
  // disconnect the last one. It wins over the local hub.
  useEffect(() => {
    if (!secret || !ready) return;
    const url = new URL("/api/agent/ws", window.location.href);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    // Take the agent over when the tab opens, and after a dropped connection
    // only if it was here before: other tabs reconnect at the same moment.
    let driver = true;
    let sentManifest = false;
    const run = relayRunner({ handleApply, handleRead, openDocument: () => ctx.documents.info().id });
    const patch = (p: Partial<AgentLink>) => setLink((l) => ({ ...l, via: "relay", ...p }));
    const client = new BridgeClient<RelayRequest>({
      url: url.href,
      protocols: [RELAY_SUBPROTOCOL, RELAY_KEY_PREFIX + secret],
      hello: (): RelayHello => ({
        type: "hello",
        protocolVersion: RELAY_PROTOCOL_VERSION,
        tabId: sessionIdRef.current,
        claim: driver,
      }),
      onRequest: (req) => {
        patch({ lastCall: { agent: req.agent, tool: req.payload.name, at: Date.now() } });
        return run(req);
      },
      onMessage: (msg) => {
        if (msg.type !== "state") return;
        const state = msg as RelayState;
        driver = state.driver;
        patch({ driver, agents: state.agents });
        // It asks nobody else, and skips one it already has.
        if (driver && !sentManifest) client.send({ type: "manifest", manifest: buildManifest(__BUILD_ID__) });
        sentManifest = driver;
      },
      onStatus: (status) => {
        if (status !== "connected") sentManifest = false;
        patch({ status });
      },
      maxBackoffMs: RELAY_MAX_BACKOFF_MS,
      ping: { text: RELAY_PING, everyMs: PING_EVERY_MS },
      final: {
        [CLOSE_UNPAIRED]: () => forgetPairing(secret),
        // The pairing stays: it works again once the site switches agents back on.
        [CLOSE_OFF]: () => setLink(NO_LINK),
      },
    });
    claimRef.current = () => client.send({ type: "claim" });
    client.start();
    return () => {
      client.close();
      claimRef.current = () => {};
      setLink(NO_LINK);
    };
  }, [secret, ready, ctx, handleApply, handleRead]);

  // The local hub: dial it, auto-reconnect, service requests serially.
  useEffect(() => {
    if (secret || !ready) return;
    // It only makes sense when the app runs locally, since the hub it dials
    // lives on 127.0.0.1 (see BRIDGE_URL). On a deployed/public build that
    // connection can never succeed, so skip it — no reconnection churn.
    if (!isLocalDeployment()) return;
    // Nor in a share link's viewer, which is read-only.
    if (READ_ONLY) return;
    // Nor in a test browser (Playwright sets navigator.webdriver): the hub
    // serves one tab at a time, so a verify script would take the bridge from
    // the user's own tab. The bridge's own tests opt back in with `?agent`.
    if (isAutomatedWithoutOptIn()) return;
    const client = new BridgeClient<RequestMsg>({
      url: BRIDGE_URL,
      hello: (): HelloMsg => ({
        type: "hello",
        protocolVersion: PROTOCOL_VERSION,
        sessionId: sessionIdRef.current,
        conventions: { units: "mm", up: "z", operations: OPERATION_NAMES, reads: READ_NAMES },
      }),
      onRequest: (req) => (req.kind === "apply" ? handleApply : handleRead)(req.payload),
      onStatus: (status) => setLink({ ...NO_LINK, via: "local", status, driver: status === "connected" }),
    });
    client.start();
    return () => {
      client.close();
      setLink(NO_LINK);
    };
  }, [secret, ready, handleApply, handleRead]);
  const claim = useMemo(() => () => claimRef.current(), []);

  // Dev-only console handle for manual testing before any networking is up.
  useEffect(() => {
    if (!import.meta.env.DEV) return;
    const api: OpenPolyApi = {
      apply: (op) => applyOperation(ctx, operationSchema.parse(op)),
      read: (query) => handleRead(query) as ReturnType<OpenPolyApi["read"]>,
      document: () => getDocument(ctx),
      summary: () => readSceneSummary(ctx),
      selection: () => getSelection(ctx),
      screenshot: (view) => screenshot(ctx, view ? { view } : undefined),
      worldToScreen: (p) => viewApiRef.current?.worldToScreen(p) ?? null,
    };
    window.__openpoly = api;
    return () => {
      if (window.__openpoly === api) delete window.__openpoly;
    };
  }, [ctx, handleRead, viewApiRef]);

  return { ctx, link, claim };
}
