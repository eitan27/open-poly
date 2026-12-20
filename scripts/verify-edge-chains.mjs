// A stored edge selection covering only PART of a rim must still dress the whole
// rim.
//
// A faceted round wall's rim is N tiny straight segments. Clicking it selects the
// whole ring, but the feature saves the literal segment names it had at the time.
// Change how finely walls are faceted and that list quietly means something else:
// a rim saved as 48 names, on a wall now cut into 96, still resolves — every name
// exists — but it is half the rim, so you get half a chamfer with no error and no
// warning. Measured on a real document before the fix: 194 faces on reopen where
// a fresh build gives 290.
//
// Rather than replay that across a code change, this asks the question directly:
// dress HALF a rim's segments and dress ALL of them, and require the same body.
// Same code, same document, one variable.
import { launch, openPoly } from "./lib/harness.mjs";

const { page, close } = await launch({ collectErrors: false });
const { waitIdle, apply, read } = openPoly(page);
// The expansion notice is a per-feature regen warning (the timeline's badge), not
// a console line — the apply result carries it back.
const noticeOf = (r) => JSON.stringify(r?.warnings ?? {}).match(/stored selection covered[^"]*/)?.[0] ?? null;
await waitIdle();

let failures = 0;
const check = (label, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}: ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};

// A boss on a box: the ring where the two meet is one circular edge now. A saved
// document may still hold it as the 96 chords it used to be, or some of them.
async function build(label, take) {
  await apply({ op: "newDocument", name: label });
  await waitIdle();
  const box = await apply({ op: "addPrimitive", kind: "box", params: { width: "40", depth: "40", height: "40" } });
  await waitIdle();
  const boss = await apply({ op: "addPrimitive", kind: "cylinder", params: { radius: "10", height: "30", z: "40" } });
  await waitIdle();
  const fused = await apply({ op: "boolean", kind: "union", operands: [box.createdId, boss.createdId] });
  await waitIdle();
  const sc = await read({ read: "sceneSummary" });
  const body = sc.bodies.find((b) => b.id === fused.createdId) ?? sc.bodies[0];
  const ring = (body?.edges ?? []).filter((e) => e.includes(`${box.createdId}/+z`) && e.includes(boss.createdId));
  const chosen = take(ring);
  const fil = await apply({ op: "dressUp", kind: "fillet", targetId: body.id, edges: chosen, size: "3" });
  const st = await waitIdle();
  const after = await read({ read: "sceneSummary" });
  const b2 = after.bodies.find((b) => b.id === body.id);
  return {
    ring: ring.length,
    chosen: chosen.length,
    ok: fil.ok,
    status: st,
    faces: b2?.faces?.length,
    edges: b2?.edges?.length,
    notice: noticeOf(fil),
  };
}

const whole = await build("whole-ring", (r) => r);
console.log(
  `whole ring: ${whole.chosen}/${whole.ring} segments -> faces=${whole.faces} edges=${whole.edges} ok=${whole.ok}`,
);
check("the joint ring is one edge", whole.ring === 1, `${whole.ring} segments`);
check("dressing the whole ring builds", whole.ok && /up to date/.test(whole.status), whole.status);
check("…and needs no expansion", whole.notice === null, String(whole.notice));

// Half of the old chords, named as they were when the boss's wall was 96 strips
// (f1 … f96): read as the ring, dressed once, with nothing to repair.
const half = await build("half-ring", (r) =>
  Array.from({ length: 48 }, (_, i) => r[0].replace(/\/f1(?=∩|$)/, `/f${2 * i + 1}`)),
);
console.log(`half ring:  ${half.chosen} old chords -> faces=${half.faces} edges=${half.edges} ok=${half.ok}`);
check("dressing half the old chords builds", half.ok && /up to date/.test(half.status), half.status);
check("…and needs no repair either", half.chosen === 48 && half.notice === null, `notice=${String(half.notice)}`);
check(
  "half a stored ring produces the SAME body as the whole ring",
  half.faces === whole.faces && half.edges === whole.edges,
  `half: ${half.faces} faces / ${half.edges} edges vs whole: ${whole.faces} / ${whole.edges}`,
);

// A straight edge is its own chain and must be untouched by any of this.
await apply({ op: "newDocument", name: "straight" });
await waitIdle();
const b = await apply({ op: "addPrimitive", kind: "box", params: { width: "40", depth: "40", height: "40" } });
await waitIdle();
const sc = await read({ read: "sceneSummary" });
const one = (sc.bodies.find((x) => x.id === b.createdId)?.edges ?? []).filter(
  (e) => e.includes("+z") && e.includes("+x"),
);
const ch = await apply({ op: "dressUp", kind: "chamfer", targetId: b.createdId, edges: one.slice(0, 1), size: "4" });
await waitIdle();
const after = await read({ read: "sceneSummary" });
check(
  "a single straight box edge is chamfered alone, not expanded",
  ch.ok && noticeOf(ch) === null && after.bodies.find((x) => x.id === b.createdId)?.faces?.length === 7,
  `faces=${after.bodies.find((x) => x.id === b.createdId)?.faces?.length} (6 + 1 bevel), notice=${noticeOf(ch)}`,
);

console.log(failures === 0 ? "=== ALL CHECKS PASSED ===" : `=== ${failures} CHECK(S) FAILED ===`);
await close();
process.exit(failures === 0 ? 0 : 1);
