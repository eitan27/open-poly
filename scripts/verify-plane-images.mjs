// Background images on planes: the standard planes' dialog (double-click on
// Top / Front / Right), the file picker, which way round the picture is drawn,
// calibrating its size, the reference-plane dialog's section, and that none of
// it rebuilds the model or gets in the way of picking.
//
//   node scripts/verify-plane-images.mjs      (dev server on :5173, or URL=…)
//   SHOTS=<dir> also saves screenshots.
import { launch, openPoly, checker, DEFAULT_URL } from "./lib/harness.mjs";

const url = new URL(DEFAULT_URL);
url.searchParams.set("perf", ""); // logs a line per regen
const { page, errors, close } = await launch({ url: url.href });
const op = openPoly(page);
const { check, done } = checker();
let regens = 0;
page.on("console", (m) => m.text().includes("[perf] regen round-trip") && regens++);
const shot = (name) => process.env.SHOTS && page.screenshot({ path: `${process.env.SHOTS}/${name}.png` });

/** A 400×200 picture whose quarters tell its orientation apart:
 *  red | green on top, blue | yellow below. */
const picture = Buffer.from(
  await page.evaluate(() => {
    const c = document.createElement("canvas");
    [c.width, c.height] = [400, 200];
    const g = c.getContext("2d");
    [
      ["#ff0000", 0, 0],
      ["#00ff00", 200, 0],
      ["#0000ff", 0, 100],
      ["#ffff00", 200, 100],
    ].forEach(([color, x, y]) => {
      g.fillStyle = color;
      g.fillRect(x, y, 200, 100);
    });
    return c.toDataURL("image/png").split(",")[1];
  }),
  "base64",
);
const file = { name: "quarters.png", mimeType: "image/png", buffer: picture };

const dialog = page.locator(".feature-dialog");
const title = () => dialog.locator(".ed-title").first().textContent();
const datumRow = (label) => page.locator(".tree-row.datum-row", { hasText: label });
const field = (label) => dialog.locator(".ed-field", { hasText: label }).locator("input");
const button = (name) => dialog.getByRole("button", { name, exact: true });
const choose = async (item) => {
  await dialog.locator(".plane-image-select").click();
  await page.getByRole("menuitem", { name: item }).click();
};
const pickFile = async (item, f = file) => {
  const chooser = page.waitForEvent("filechooser", { timeout: 5000 });
  await choose(item);
  await (await chooser).setFiles(f);
  await page.waitForTimeout(700);
};
const datumImages = async () => (await op.doc()).datumImages ?? {};
/** The main colour drawn at a world point: r, g, b, y (yellow) or "-". */
const colorAt = async (world) => {
  const p = await op.screenOf(world);
  const png = await page.screenshot({ clip: { x: Math.round(p.x) - 2, y: Math.round(p.y) - 2, width: 4, height: 4 } });
  const [r, g, b] = await page.evaluate(async (b64) => {
    const img = new Image();
    img.src = "data:image/png;base64," + b64;
    await img.decode();
    const c = document.createElement("canvas");
    const ctx = c.getContext("2d");
    ctx.drawImage(img, 0, 0);
    return [...ctx.getImageData(1, 1, 1, 1).data];
  }, png.toString("base64"));
  const hi = Math.max(r, g, b);
  if (hi - Math.min(r, g, b) < 40) return "-";
  if (r > hi * 0.7 && g > hi * 0.7) return "y";
  return r === hi ? "r" : g === hi ? "g" : "b";
};
const colorsAt = async (points) => {
  let s = "";
  for (const p of points) s += await colorAt(p);
  return s;
};
const view = async (name) => {
  await page.evaluate((v) => window.__openpoly.read({ read: "screenshot", view: v }), name);
  await page.waitForTimeout(900);
};

await op.newDocument();
await op.applySettled({ op: "addPrimitive", kind: "box", params: { width: 10, depth: 10, height: 10 } });

// --- A standard plane's dialog ---
await datumRow("Origin").dblclick();
check("the origin has no dialog", (await dialog.count()) === 0);
await datumRow("Front").dblclick();
check("double-click on Front opens its dialog", (await title()) === "Front plane", await title());
check("it offers only a background", (await dialog.locator(".ed-field").count()) === 1);
const before = regens;
check("rebuilds are being counted", before > 0, String(before));
await pickFile("Select image…");
check(
  "the picked file shows in the dropdown",
  /quarters\.png/.test(await dialog.locator(".plane-image-select").textContent()),
);
check("it starts 100 mm wide", (await field("Width").inputValue()) === "100");
await field("Position Y").fill("40"); // clear of the box
await dialog.locator('input[type="range"]').fill("1");

// --- Orientation: what the plane's own straight-on view shows ---
await view("front");
const quarters = [
  [-25, 0, 52],
  [25, 0, 52],
  [-25, 0, 28],
  [25, 0, 28],
];
check("Front: the picture reads the right way round", (await colorsAt(quarters)) === "rgby", await colorsAt(quarters));
await shot("front");
await field("Mirror").check();
await page.waitForTimeout(300);
check("Mirror flips it left to right", (await colorsAt(quarters)) === "gryb", await colorsAt(quarters));
await field("Mirror").uncheck();

// --- Calibrate ---
const start = button("Calibrate size…");
await start.click();
await page.waitForTimeout(900);
await op.clickWorld([-25, 0, 40]);
check("the first spot counts", (await dialog.getByText("Select two points (1/2)").count()) === 1);
await op.clickWorld([25, 0, 40]);
const distance = page.getByLabel("Distance between the two points");
const measured = Number(await distance.inputValue());
check("the distance starts as measured", Math.abs(measured - 50) < 0.6, String(measured));
check("calibrating looks at the picture the right way round", (await colorsAt(quarters)) === "rgby");
const overflow = await dialog.evaluate((d) => {
  const right = d.getBoundingClientRect().right - 8;
  return [...d.querySelectorAll("input, button")].filter((x) => x.getBoundingClientRect().right > right).length;
});
check("every control fits in the dialog", overflow === 0, `${overflow} stick out`);
await shot("calibrate");
await distance.fill("0");
await distance.press("Enter");
check("a zero distance is refused", (await dialog.getByText(/greater than 0/).count()) === 1);
await distance.fill("100");
await distance.press("Enter");
const width = Number(await field("Width").inputValue());
check("the width follows the typed distance", Math.abs(width - 200) < 3, String(width));
check("Enter there leaves the dialog open", (await dialog.count()) === 1);
check("the clicks selected nothing", ((await op.selection()) ?? []).length === 0);
await page.waitForTimeout(800);
check("no edit to the image rebuilt the model", regens === before, `${regens - before} regens`);

// --- Cancel, undo, Escape ---
await button("Cancel").click();
check("Cancel on a new image removes it", Object.keys(await datumImages()).length === 0);
await datumRow("Front").dblclick();
await pickFile("Select image…");
await field("Position Y").fill("40");
await button("Done").click();
check("Done keeps it", (await datumImages())["plane-front"]?.params.v === "40");
await datumRow("Front").dblclick();
await field("Width").fill("77");
await button("Calibrate size…").click();
await page.keyboard.press("Escape");
check("Escape stops calibrating first", (await dialog.count()) === 1 && (await start.count()) === 1);
await page.keyboard.press("Escape");
check("then cancels the dialog", (await dialog.count()) === 0);
check("which undoes the edit", (await datumImages())["plane-front"]?.params.width === "100");
check("the agent's read leaves the picture out", !JSON.stringify(await op.doc()).includes("base64"));

// --- A file that isn't an image; None ---
await datumRow("Right").dblclick();
await pickFile("Select image…", { name: "x.png", mimeType: "image/png", buffer: Buffer.from("nope") });
check("a broken file says so", (await dialog.getByText(/can't be opened as an image/).count()) === 1);
await pickFile("Select image…");
await field("Position X").fill("0");
await dialog.locator('input[type="range"]').fill("1");
await field("Position Y").fill("40");
await view("right");
const onRight = quarters.map(([u, , z]) => [0, u, z]);
check("Right: the right way round too", (await colorsAt(onRight)) === "rgby", await colorsAt(onRight));
await choose("None");
check("None takes it off", !(await datumImages())["plane-right"]);
await button("Done").click();

// --- Hiding: the image goes with its plane, and stays hidden after a reload ---
await datumRow("Front").locator("button").click();
await page.waitForTimeout(200);
check("the eye opens no dialog", (await dialog.count()) === 0);
await view("front");
check("hiding the plane hides its image", (await colorAt(quarters[0])) === "-");
await page.waitForTimeout(1200); // autosave
await page.reload({ waitUntil: "domcontentloaded" });
await page.waitForFunction(() => window.__openpoly, null, { timeout: 30000 });
await op.settle();
check("still hidden after a reload", await datumRow("Front").evaluate((r) => r.classList.contains("dim")));
check("the image was saved", (await datumImages())["plane-front"]?.name === "quarters.png");
await datumRow("Front").locator("button").click();
await view("front");
check("showing the plane shows it again", (await colorAt(quarters[0])) === "r");

// --- Behind the model, or through it ---
await op.applySettled({ op: "addPrimitive", kind: "box", params: { width: 200, depth: 20, height: 100 } });
await view("front");
check("a body in front hides it", (await colorsAt(quarters)) !== "rgby");
await datumRow("Front").dblclick();
await field("Show through model").check();
await page.waitForTimeout(300);
check("Show through model brings it back", (await colorsAt(quarters)) === "rgby", await colorsAt(quarters));
await shot("through");
await button("Done").click();

// --- A reference plane ---
await op.newDocument();
const plane = await op.apply({ op: "addPlane", method: "offset", base: { datum: "top" }, offset: "15" });
await op.settle();
const planeRow = page.locator(".tree-row", { hasText: "Plane 1" });
await planeRow.dblclick();
check("a reference plane's dialog has the section too", (await title()) === "Edit plane", await title());
check("with its own fields above", (await field("Offset").count()) === 1);
await pickFile("Select image…");
await dialog.locator('input[type="range"]').fill("1");
await view("top");
const onTop = quarters.map(([x, , z]) => [x, z - 40, 15]);
check("drawn on it, the right way round", (await colorsAt(onTop)) === "rgby", await colorsAt(onTop));
await shot("reference-plane");
await button("Done").click();
const saved = (await op.features()).find((f) => f.id === (plane.id ?? plane.createdId));
check("kept on the plane", saved?.image?.name === "quarters.png");

// --- Sketching on Front: seen from the side the picture reads from ---
await op.newDocument();
await datumRow("Front").dblclick();
await pickFile("Select image…");
await dialog.locator('input[type="range"]').fill("1");
await button("Done").click();
await op.applySettled({
  op: "addSketch",
  plane: { datum: "front" },
  entities: [{ shape: "rect", corner: [-40, -20], w: 80, h: 40 }],
});
await view("iso");
await page.locator(".tree-row", { hasText: "Sketch 1" }).dblclick();
await page.waitForTimeout(1200);
const whileSketching = quarters.map(([x, , z]) => [x, 0, z - 40]);
check(
  "editing a sketch on Front shows it",
  (await colorsAt(whileSketching)) === "rgby",
  await colorsAt(whileSketching),
);
const left = await op.screenOf([-30, 0, 0]);
const right = await op.screenOf([30, 0, 0]);
check("with X running left to right", left.x < right.x - 50);
await shot("sketch-front");
await page.keyboard.press("Escape");

// --- Sketching over it: clicks draw, rather than hit the picture ---
await op.newDocument();
await datumRow("Top").dblclick();
await pickFile("Select image…");
await button("Done").click();
await op.applySettled({
  op: "addSketch",
  plane: { datum: "top" },
  entities: [{ shape: "rect", corner: [-10, -10], w: 20, h: 20 }],
});
await view("top");
await op.clickWorld([10, 0, 0]);
const sel = await op.selection();
check("a sketch line over the image is picked", sel?.[0]?.kind === "sketchEntity", JSON.stringify(sel));
await shot("sketch");

const real = errors.filter((e) => !/favicon|404|Failed to load resource|api\/drive/.test(e));
check("no errors on the page", real.length === 0, real.slice(0, 3).join(" | "));
await close();
done();
