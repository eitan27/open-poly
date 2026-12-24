// What an agent sees and is told: its screenshot shows the whole model without
// moving the user's view, a sketch it hides goes away, and a symmetric extrude
// is `distance` thick in all.
import { checker, launch, openPoly } from "./lib/harness.mjs";

const { page, errors, close } = await launch();
const { apply, applySettled, read, scene, settle, newDocument } = openPoly(page);
const { check, done } = checker();
await settle();
await newDocument();

/** Where the pixels that differ between two captures lie, as fractions of the
 *  picture; null when they're the same. */
const diff = (a, b) =>
  page.evaluate(
    async ([a, b]) => {
      const load = async (src) => {
        const img = new Image();
        img.src = src;
        await img.decode();
        const c = document.createElement("canvas");
        [c.width, c.height] = [img.width, img.height];
        const g = c.getContext("2d");
        g.drawImage(img, 0, 0);
        return g.getImageData(0, 0, c.width, c.height);
      };
      const [p, q] = [await load(a), await load(b)];
      let [x0, x1, y0, y1] = [Infinity, -Infinity, Infinity, -Infinity];
      for (let i = 0; i < p.data.length; i += 4) {
        const d = [0, 1, 2].reduce((n, k) => n + Math.abs(p.data[i + k] - q.data[i + k]), 0);
        if (d < 30) continue;
        const [x, y] = [(i / 4) % p.width, Math.floor(i / 4 / p.width)];
        [x0, x1, y0, y1] = [Math.min(x0, x), Math.max(x1, x), Math.min(y0, y), Math.max(y1, y)];
      }
      return x1 < 0 ? null : { x0: x0 / p.width, x1: x1 / p.width, y0: y0 / p.height, y1: y1 / p.height };
    },
    [a, b],
  );
const shot = (q = {}) => read({ read: "screenshot", ...q });
const corner = () => page.evaluate(() => window.__openpoly.worldToScreen([2000, -200, 0]));
const inside = (d) => !!d && d.x0 > 0.01 && d.x1 < 0.99 && d.y0 > 0.01 && d.y1 < 0.99;

// A sketch far bigger than the default view, and off to one side.
const sk = await applySettled({
  op: "addSketch",
  plane: { datum: "top" },
  entities: [{ shape: "rect", center: [3000, 0], w: 2000, h: 400 }],
});
const region = (await scene()).sketches[0].regions[0].id;
const ex = await applySettled({
  op: "addExtrude",
  profile: { sketchId: sk.createdId, regionId: region },
  distance: 300,
  extent: "symmetric",
});
const z = (await scene()).bodies[0].bbox;
check("symmetric: distance is the total", Math.abs(z.max[2] - z.min[2] - 300) < 0.01, JSON.stringify(z));

/** The body's outline in the picture: what recolouring it changes. */
const outline = async (q) => {
  const a = await shot(q);
  await applySettled({ op: "setAppearance", featureId: ex.createdId, color: 0xff0000 });
  const b = await shot(q);
  await applySettled({ op: "setAppearance", featureId: ex.createdId, color: 0x3366ff });
  return diff(a, b);
};
await applySettled({ op: "setAppearance", featureId: ex.createdId, color: 0x3366ff });
const was = await corner();
const fitted = await outline({});
check("a plain screenshot shows the whole part", inside(fitted), JSON.stringify(fitted));
check("…and leaves the user's view alone", JSON.stringify(await corner()) === JSON.stringify(was));
check("fit: false is the user's view", !inside(await outline({ fit: false })));
for (const view of ["iso", "front", "top", "right"]) {
  const d = await outline({ view });
  check(`${view} shows the whole part`, inside(d), JSON.stringify(d));
}

const before = await shot({ view: "top" });
const r = await applySettled({ op: "setAppearance", featureId: sk.createdId, hidden: true });
const s = await scene();
check("hiding the sketch succeeds, and the part stays", r.ok && s.bodies.length === 1 && s.sketches[0].hidden === true);
check("the sketch is gone from the picture", (await diff(before, await shot({ view: "top" }))) !== null);
await applySettled({ op: "setAppearance", featureId: sk.createdId, hidden: false });
check("and comes back", (await diff(before, await shot({ view: "top" }))) === null);

// A perspective camera sits far enough back to fit a big part that the clip
// planes of the user's own view would cut it off.
await newDocument();
const big = await applySettled({ op: "addPrimitive", kind: "box", params: { width: 1200, depth: 1200, height: 1200 } });
await page.locator(".perspective-toggle").click();
for (const q of [{}, { view: "iso" }]) {
  // The user's view, close in, held long enough for a frame to be drawn.
  const close = async () => {
    await shot({ view: "iso", fit: false });
    await page.waitForTimeout(300);
  };
  await close();
  const a = await shot(q);
  await applySettled({ op: "setAppearance", featureId: big.createdId, color: 0xff0000 });
  await close();
  const d = await diff(a, await shot(q));
  await applySettled({ op: "setAppearance", featureId: big.createdId, color: 0x3366ff });
  check(`perspective${q.view ? `, ${q.view}` : ""}: all of a big part`, inside(d), JSON.stringify(d));
}
await page.locator(".perspective-toggle").click();

// animate_mate's view holds the whole motion, not just where it starts.
await apply({ op: "newDocument", name: "ShotBlock" });
await applySettled({ op: "addPrimitive", kind: "box", params: { width: 30, depth: 30, height: 10 } });
await page.waitForTimeout(1500); // the autosave
const block = (await read({ read: "documents" })).find((d) => d.name === "ShotBlock").id;
await apply({ op: "newDocument", name: "ShotSlide", kind: "assembly" });
await apply({ op: "insertInstance", documentId: block });
await apply({ op: "insertInstance", documentId: block });
const asm = await scene();
const faces = asm.parts[0].faces;
const [side, bottom] = ["/+x", "/-x"].map((end) => faces.find((f) => f.endsWith(end)));
const slide = await apply({
  op: "addMate",
  type: "slider",
  a: { instanceId: asm.instances[0].id, face: side },
  b: { instanceId: asm.instances[1].id, face: bottom },
});
check("a slider mate", slide.ok, JSON.stringify(slide));
const sweep = await read({ read: "animateMate", mateId: slide.createdId, from: 0, to: 400, frames: 2, view: "front" });
const moved = await diff(sweep.frames[0].image, sweep.frames[1].image);
const [slid, canvas] = [
  await page.evaluate(() => window.__openpoly.worldToScreen([430, 0, 5])),
  await page.locator("canvas").first().boundingBox(),
];
check("where the slider ends is in the picture", slid.x > 0 && slid.x < canvas.width, JSON.stringify(slid));
check("the sweep stays in the picture", inside(moved) && moved.x1 - moved.x0 > 0.3, JSON.stringify(moved));

await apply({ op: "newDocument" });
await settle();
check("an empty document can be captured", String(await shot({ view: "iso" })).startsWith("data:image/png"));

check("no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
await close();
done();
