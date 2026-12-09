#!/usr/bin/env node
// Turning off an account's share links, for Open Poly's operator
// (docs/SHARING-PLAN.md, "Takedown"). A link leads to the Google account that
// made it; blocking that account turns off every link it has made, now and
// later, and stops it making new ones. Nothing is deleted: unblocking brings
// the links back. Drive sync isn't touched.
//
//   node scripts/share-admin.mjs lookup  <link or id>
//   node scripts/share-admin.mjs block   <link or id> [--reason "…"]
//   node scripts/share-admin.mjs block   --account <account id> [--reason "…"]
//   node scripts/share-admin.mjs unblock <link or id>   (or --account <id>)
//   node scripts/share-admin.mjs list
//
// Against the deployed site: --namespace-id <DRIVE_KV's id> (or
// OPENPOLY_KV_NAMESPACE_ID), with wrangler logged in or CLOUDFLARE_API_TOKEN
// set. Against `npm run dev:api`: --local. A block reaches every view within
// about two minutes (the view cache's minute, and KV's minute to spread).
import { spawnSync } from "node:child_process";

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(`--${name}`);
  if (i < 0) return undefined;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
};
const local = args.includes("--local");
if (local) args.splice(args.indexOf("--local"), 1);
const namespace = flag("namespace-id") ?? process.env.OPENPOLY_KV_NAMESPACE_ID ?? (local ? "DRIVE_KV" : undefined);
const account = flag("account");
const reason = flag("reason");
const [command, target] = args;

function usage(message) {
  if (message) console.error(message);
  console.error(
    "Usage: node scripts/share-admin.mjs lookup|block|unblock <link or id> | --account <id> [--reason …]\n" +
      "       node scripts/share-admin.mjs list\n" +
      "Options: --namespace-id <id> (or OPENPOLY_KV_NAMESPACE_ID), or --local for npm run dev:api",
  );
  process.exit(2);
}
if (!command) usage();
if (!namespace) usage("Which KV namespace? Pass --namespace-id (DRIVE_KV's id in Cloudflare), or --local.");

function wrangler(...rest) {
  const r = spawnSync(
    "npx",
    ["wrangler", "kv", "key", ...rest, "--namespace-id", namespace, local ? "--local" : "--remote"],
    {
      encoding: "utf8",
    },
  );
  if (r.status !== 0) {
    console.error(r.stderr || r.stdout);
    process.exit(1);
  }
  return r.stdout.trim();
}
const get = (key) => {
  const out = wrangler("get", key, "--text");
  return out === "" || out === "Value not found" ? null : out;
};
const put = (key, value) => wrangler("put", key, value);
const del = (key) => wrangler("delete", key);

/** A link, a /view/ URL or a bare id → the id. */
function linkId(s) {
  if (!s) usage("Give a link or its id, or --account.");
  const m = /\/view\/([A-Za-z0-9_-]+)/.exec(s);
  const id = m ? m[1] : s;
  if (!/^(?:[A-Za-z0-9_-]{12}|[A-Za-z0-9_-]{22})$/.test(id)) usage(`Not a link id: ${s}`);
  return id;
}

function ownerOf(id) {
  const raw = get(`share:${id}`);
  if (!raw) {
    console.error(`No link ${id}: its owner stopped it, or it never existed.`);
    process.exit(1);
  }
  return JSON.parse(raw);
}

/** What's known about an account: its email only while it's connected. */
function describe(sub) {
  const user = get(`user:${sub}`);
  const email = user ? JSON.parse(user).email : null;
  const blocked = get(`blocked:${sub}`);
  console.log(`account  ${sub}`);
  console.log(`email    ${email ?? "(unknown: not connected to Open Poly any more)"}`);
  console.log(`blocked  ${blocked ? describeBlock(JSON.parse(blocked)) : "no"}`);
}
const describeBlock = (b) => `yes, since ${new Date(b.at).toISOString()}${b.reason ? ` (${b.reason})` : ""}`;

const subOf = () => account ?? ownerOf(linkId(target)).sub;

switch (command) {
  case "lookup": {
    const id = linkId(target);
    const rec = ownerOf(id);
    console.log(`link     ${id}, made ${new Date(rec.createdAt).toISOString()}, Drive file ${rec.fileId}`);
    describe(rec.sub);
    break;
  }
  case "block": {
    const sub = subOf();
    put(`blocked:${sub}`, JSON.stringify({ at: Date.now(), ...(reason ? { reason } : {}) }));
    describe(sub);
    console.log("Its links stop working within about two minutes.");
    break;
  }
  case "unblock": {
    const sub = subOf();
    del(`blocked:${sub}`);
    describe(sub);
    break;
  }
  case "list": {
    const keys = JSON.parse(wrangler("list", "--prefix", "blocked:"));
    if (!keys.length) console.log("No accounts are blocked.");
    for (const { name } of keys) {
      const sub = name.slice("blocked:".length);
      const b = get(name);
      console.log(`${sub}  ${b ? describeBlock(JSON.parse(b)) : ""}`);
    }
    break;
  }
  default:
    usage(`Unknown command: ${command}`);
}
