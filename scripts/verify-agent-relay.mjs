// @needs api relay  (read by verify-all.mjs: see scripts/README.md)
// Connecting an agent through the hosted relay, end to end
// (docs/MCP-RELAY-DESIGN.md): a real MCP client is given nothing but the /mcp
// address, finds its way through OAuth, the user allows it in the browser, and
// it drives the open tab — through reloads and several tabs, until disconnected.
//
// Needs all three dev servers:
//   npm run dev:relay      # the relay Worker (Durable Object) on :8790
//   npm run dev:api        # Pages Functions on :8788
//   npm run dev            # the app; proxies /mcp, /.well-known and /api
//   node scripts/verify-agent-relay.mjs
import http from "node:http";
import { chromium } from "playwright";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import { DEFAULT_URL, checker } from "./lib/harness.mjs";

const ORIGIN = new URL(DEFAULT_URL).origin;
const { check, done } = checker();
const SHOTS = process.env.SHOTS;
const shot = (page, name) => (SHOTS ? page.screenshot({ path: `${SHOTS}/${name}.png` }) : Promise.resolve());
const textOf = (r) => r.content.find((c) => c.type === "text")?.text ?? "";

const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
const context = await browser.newContext({ viewport: { width: 1500, height: 900 }, deviceScaleFactor: 2 });
async function open(path = "/") {
  const page = await context.newPage();
  page.on("pageerror", (e) => console.log(`[pageerror] ${e.message}`));
  await page.goto(ORIGIN + path, { waitUntil: "domcontentloaded" });
  return page;
}

// --- an agent: the MCP SDK's client, with a loopback callback ------------------
let answered;
const callback = http.createServer((req, res) => {
  const u = new URL(req.url, "http://localhost");
  if (u.pathname === "/cb") answered?.(u.searchParams);
  res.end("Back in the agent.");
});
await new Promise((r) => callback.listen(0, r));
const port = callback.address().port;

function agent(name) {
  const saved = {};
  const provider = {
    redirectUrl: `http://localhost:${port}/cb`,
    clientMetadata: { client_name: name, redirect_uris: [`http://localhost:${port}/cb`] },
    state: () => "state-123",
    clientInformation: () => saved.client,
    saveClientInformation: (c) => void (saved.client = c),
    tokens: () => saved.tokens,
    saveTokens: (t) => void (saved.tokens = t),
    redirectToAuthorization: (u) => void (saved.authorizeUrl = u),
    saveCodeVerifier: (v) => void (saved.verifier = v),
    codeVerifier: () => saved.verifier,
  };
  const transport = () => new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`), { authProvider: provider });
  return { saved, transport, client: new Client({ name, version: "1.0.0" }) };
}

/** First connection: refused, sent to the browser; the user presses `button`. */
async function ask(a, button) {
  const transport = a.transport();
  const err = await a.client.connect(transport).catch((e) => e);
  if (!(err instanceof UnauthorizedError)) throw err;
  const page = await open(a.saved.authorizeUrl.pathname + a.saved.authorizeUrl.search);
  await page.getByRole("button", { name: "Allow" }).waitFor();
  await shot(page, "authorize");
  const text = await page.locator(".agent-ask").innerText();
  const answer = new Promise((r) => (answered = r));
  await page.getByRole("button", { name: button }).click();
  const params = await answer;
  await page.close();
  return { transport, params, text };
}
async function connect(a) {
  const asked = await ask(a, "Allow");
  await asked.transport.finishAuth(asked.params.get("code"));
  a.client = new Client({ name: "sdk", version: "1.0.0" });
  await a.client.connect(a.transport());
  return asked;
}

// --- deny, then allow -----------------------------------------------------------
const denied = await ask(agent("Nosy"), "Deny");
check("Deny answers access_denied", denied.params.get("error") === "access_denied");

const robo = agent("Robo");
const asked = await connect(robo);
check(
  "the page names the agent and where the answer goes",
  /Let Robo use[\s\S]*an app on this device/.test(asked.text),
);
check(
  "the answer carries state and issuer",
  asked.params.get("state") === "state-123" && asked.params.get("iss") === ORIGIN,
);
const call = (name, args = {}) => robo.client.callTool({ name, arguments: args });

const tools = (await robo.client.listTools()).tools;
check("tools are listed before any tab is open", tools.length > 55, `${tools.length} tools`);
check("…and the guide reads", textOf(await call("get_modeling_guide")).includes("Agent Modeling Guide"));
const nobody = await call("get_scene_summary");
check("with no tab, a call says to open one", nobody.isError && /No Open Poly tab/.test(textOf(nobody)));

// --- one tab ----------------------------------------------------------------------
const badge = (page) => page.locator(".agent-badge");
const ready = async (page) => {
  await page.waitForFunction(() => window.__openpoly, null, { timeout: 30000 });
  await badge(page).waitFor({ timeout: 20000 });
};
const says = (page, text) =>
  badge(page)
    .filter({ hasText: text })
    .waitFor({ timeout: 10000 })
    .then(
      () => true,
      () => false,
    );
const one = await open();
await ready(one);
check("a tab opened later connects by itself", await says(one, "● Robo connected"));

const box = JSON.parse(textOf(await call("add_primitive", { kind: "box", name: "RelayBox" })));
check("add_primitive builds in the tab", box.ok === true, JSON.stringify(box));
const summary = JSON.parse(textOf(await call("get_scene_summary")));
check(
  "…and the summary sees it",
  summary.bodies.some((b) => b.name === "RelayBox"),
);
const narrow = JSON.parse(textOf(await call("get_scene_summary", { sections: ["bodies"], ids: [box.createdId] })));
check(
  "a narrowed summary has only what was asked",
  narrow.bodies.length === 1 && !narrow.sketches && narrow.documentId,
);
const image = (await call("screenshot", { view: "iso" })).content.find((c) => c.type === "image");
const side = await one.evaluate(async ({ data, mimeType }) => {
  const b = await createImageBitmap(await (await fetch(`data:${mimeType};base64,${data}`)).blob());
  return Math.max(b.width, b.height);
}, image);
check(
  "a screenshot arrives, scaled down",
  side === 1024 && image.data.length <= 400_000,
  `${side}px ${image.data.length}`,
);
const bad = await call("set_param", { featureId: "missing", name: "width", value: 1 });
check("a failed operation is an error result", bad.isError === true && /not_found/.test(textOf(bad)));
await shot(one, "connected");

// --- the stateless 2026-07-28 protocol, by hand ------------------------------------
const modern = (method, params, headers = {}, signal) =>
  fetch(`${ORIGIN}/mcp`, {
    method: "POST",
    signal,
    headers: {
      authorization: `Bearer ${robo.saved.tokens.access_token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": method,
      ...headers,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params: { ...params, _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } },
    }),
  });
const discovered = await (await modern("server/discover", {})).json();
check("server/discover answers", discovered.result?.supportedVersions?.includes("2026-07-28"));
const modernCall = await modern(
  "tools/call",
  { name: "list_documents", arguments: {} },
  { "mcp-name": "list_documents" },
);
check("a stateless tools/call works", (await modernCall.json()).result?.resultType === "complete");
check(
  "…and mismatched headers are refused",
  (await modern("tools/call", { name: "list_documents" }, { "mcp-name": "x" })).status === 400,
);

// It cancels by dropping the request. Keep the tab too busy to start any. (Drop
// them within a second, before the answer starts: after that, wrangler's dev
// proxy hides it from the relay. The bare runtime doesn't.)
const add = (name, signal) =>
  modern(
    "tools/call",
    { name: "add_primitive", arguments: { kind: "box", name } },
    { "mcp-name": "add_primitive" },
    signal,
  );
const busy = one.evaluate(() => {
  const until = performance.now() + 5000;
  while (performance.now() < until);
});
const kept = add("Kept");
await new Promise((r) => setTimeout(r, 500));
const drop = new AbortController();
const dropped = [1, 2, 3].map((i) => add(`Dropped${i}`, drop.signal).catch((e) => e.name));
await new Promise((r) => setTimeout(r, 400));
drop.abort();
await Promise.all([busy, kept, ...dropped]);
const built = JSON.parse(textOf(await call("get_scene_summary"))).bodies.map((b) => b.name);
check(
  "requests an agent drops aren't built",
  built.includes("Kept") && !built.some((n) => n.startsWith("Dropped")),
  built.join(", "),
);

// --- several tabs -------------------------------------------------------------------
const two = await open();
await ready(two);
await two.evaluate(() => window.__openpoly.apply({ op: "newDocument", name: "Other" }));
check("a newly opened tab takes over", await says(two, "● Robo connected"));
check("…and the other offers itself", await one.getByRole("button", { name: "Use this tab" }).isVisible());
await shot(one, "other-tab");
const refused = await call("add_primitive", { kind: "sphere", name: "Stray" });
check("a change in another document isn't run blind", refused.isError && /was not run/.test(textOf(refused)));
check("…nor is trying again", (await call("add_primitive", { kind: "sphere", name: "Stray" })).isError);
check("a read says it's another document", /another document/.test(textOf(await call("get_scene_summary"))));
check("…and then changes run", JSON.parse(textOf(await call("add_primitive", { kind: "sphere" }))).ok === true);
await one.getByRole("button", { name: "Use this tab" }).click();
check("Use this tab brings it back", (await says(one, "● Robo connected")) && (await says(two, "another tab")));
await one.reload({ waitUntil: "domcontentloaded" });
await ready(one);
check("it's still connected after a reload", await says(one, "● Robo connected"));

// The bar must keep all its buttons in reach at laptop sizes. (Narrower, it can
// be too full without an agent; then the agent takes no more than its icon.)
for (const width of [1440, 1280, 1100]) {
  for (const [page, what] of [
    [one, "with the agent"],
    [two, "with the agent elsewhere"],
  ]) {
    await page.setViewportSize({ width, height: 800 });
    const over = await page.evaluate(() => {
      const bar = document.querySelector(".topbar");
      const agent = document.querySelector(".agent-elsewhere, .agent-badge");
      return window.innerWidth < 1280 ? agent.offsetWidth - 30 : bar.scrollWidth - bar.clientWidth;
    });
    check(`the agent fits the top bar at ${width}px ${what}`, over <= 0, `${over}px over`);
    await shot(page, `bar-${width}-${what.replaceAll(" ", "-")}`);
  }
}
for (const page of [one, two]) await page.setViewportSize({ width: 1500, height: 900 });

await one.close();
check("closing the tab hands over to the one left", await says(two, "● Robo connected"));
await call("get_scene_summary");

// --- a second agent, and tokens -------------------------------------------------------
const helper = agent("Helper");
await connect(helper);
check("a second agent can share the browser", await says(two, "● 2 agents connected"));
const refresh = (a) =>
  fetch(`${ORIGIN}/api/agent/token`, {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: a.saved.tokens.refresh_token,
      client_id: a.saved.client.client_id,
    }),
  });
const renewed = await (await refresh(helper)).json();
check(
  "a refresh token gets new ones",
  !!renewed.access_token && renewed.refresh_token !== helper.saved.tokens.refresh_token,
);

await badge(two).click();
await two.locator(".agent-dialog").waitFor();
await shot(two, "dialog-connected");
await two.locator(".agent-list li", { hasText: "Helper" }).getByRole("button", { name: "Disconnect" }).click();
check("disconnecting one leaves the other", await says(two, "● Robo connected"));
check("…its refresh token is dead", (await refresh({ saved: { ...helper.saved, tokens: renewed } })).status === 400);
check("…and Robo still works", !(await call("get_scene_summary")).isError);

await two.locator(".agent-list li").getByRole("button", { name: "Disconnect" }).click();
await two.locator(".agent-badge").waitFor({ state: "detached", timeout: 10000 });
check(
  "disconnecting the last forgets the pairing",
  (await two.evaluate(() => localStorage.getItem("openpoly.agentPairing"))) === null,
);
await shot(two, "dialog-connect");
const after = await fetch(`${ORIGIN}/mcp`, {
  method: "POST",
  headers: { authorization: `Bearer ${robo.saved.tokens.access_token}` },
  body: "{}",
});
check(
  "…and its access token gets a 401 with where to sign in",
  after.status === 401 && /resource_metadata=/.test(after.headers.get("www-authenticate") ?? ""),
);

await browser.close();
callback.close();
done();
