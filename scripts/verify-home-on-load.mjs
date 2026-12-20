// Loading the page frames the open document as Home (H) does. The camera isn't
// saved, so without this a reload starts at the default view about the origin,
// where a large or off-centre part is out of frame.
import { checker, launch, openPoly } from "./lib/harness.mjs";

const { page, errors, close } = await launch();
const { apply, read, settle } = openPoly(page);
const { check, done } = checker();
await settle();

// A large box well away from the origin, out of the default view.
await apply({ op: "addPrimitive", kind: "box", params: { width: "2000", depth: "400", height: "300" } });
await apply({ op: "transform", targetId: (await read({ read: "document" })).features.at(-1).id, tx: 3000 });
await settle();

const canvas = await page.locator("canvas").first().boundingBox();
/** Both far corners of the box project inside the canvas. */
const framed = async () => {
  const pts = await page.evaluate(() =>
    [
      [2000, -200, 0],
      [4000, 200, 300],
    ].map((c) => window.__openpoly.worldToScreen(c)),
  );
  const inside = pts.every((p) => p && p.x >= 0 && p.y >= 0 && p.x <= canvas.width && p.y <= canvas.height);
  return { inside, at: JSON.stringify(pts.map((p) => p && [Math.round(p.x), Math.round(p.y)])) };
};

await page.keyboard.press("h");
await page.waitForTimeout(1200);
const home = await framed();
check("H frames the part", home.inside, home.at);

// Let the autosave land, then reload.
await page.waitForTimeout(2500);
await page.reload();
await page.waitForFunction(() => window.__openpoly);
await settle();
await page.waitForTimeout(1200); // the Home tween
const loaded = await framed();
check("after a reload the part is framed", loaded.inside, loaded.at);

check("no page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
await close();
done();
