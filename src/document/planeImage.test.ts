import { describe, expect, it } from "vitest";
import { addPlane, createDocument, renameInFeatures, updatePlane } from "./document";
import {
  calibrateImage,
  imageCorners,
  isImageSource,
  newPlaneImage,
  placeImage,
  planeImageError,
  replacePicture,
  sameModel,
  setDatumImage,
  withoutPictures,
} from "./planeImage";
import { PLANES } from "./planes";
import type { PlaneImage } from "./types";

const source = "data:image/png;base64,AAAA";
const image = (over: Partial<PlaneImage> = {}): PlaneImage => ({
  ...newPlaneImage({ name: "front.png", source, aspect: 2 }),
  ...over,
});
const base = { kind: "datum" as const, id: "plane-top" as const };

describe("placing", () => {
  it("starts centred, 100 mm on its longer side", () => {
    expect(placeImage(image(), {})).toEqual({ u: 0, v: 0, width: 100, height: 50, rotation: 0 });
    expect(placeImage(newPlaneImage({ name: "", source, aspect: 0.5 }), {})).toMatchObject({ width: 50, height: 100 });
  });

  it("takes expressions, and can't be drawn while one is wrong", () => {
    const at = (width: string) => image({ params: { width, u: "0", v: "0", rotation: "0" } });
    expect(placeImage(at("w * 2"), { w: 30 })?.width).toBe(60);
    for (const bad of ["", "0", "-5", "nope"]) expect(placeImage(at(bad), {})).toBeNull();
    expect(planeImageError(at("nope"), {})).toMatch(/nope/);
    expect(planeImageError(at("0"), {})).toMatch(/greater than 0/);
    expect(planeImageError(image(), {})).toBeNull();
  });

  it("never loads a picture from the web, or a damaged one", () => {
    expect(isImageSource(source)).toBe(true);
    for (const s of ["https://example.com/x.png", "data:image/svg+xml;base64,AA", "data:text/html,x", undefined])
      expect(isImageSource(s)).toBe(false);
    expect(placeImage(image({ source: "https://example.com/x.png" }), {})).toBeNull();
    expect(placeImage({ source } as PlaneImage, {})).toBeNull();
  });

  it("puts the bottom-right corner along +u on every plane, the left-handed Front included", () => {
    const at = placeImage(image(), {})!;
    expect(imageCorners(PLANES["plane-front"], at)[1]).toEqual([50, 0, -25]);
    expect(imageCorners(PLANES["plane-right"], at)[1]).toEqual([0, 50, -25]);
    expect(imageCorners(PLANES["plane-top"], at)[1]).toEqual([50, -25, 0]);
  });

  it("rotates counter-clockwise about its centre", () => {
    const turned = placeImage(image({ params: { width: "100", u: "10", v: "0", rotation: "90" } }), {})!;
    const [x, y] = imageCorners(PLANES["plane-top"], turned)[1];
    expect(x).toBeCloseTo(35);
    expect(y).toBeCloseTo(50);
  });

  it("keeps the placement when the picture is replaced", () => {
    const placed = image({ opacity: 0.8, params: { width: "42", u: "1", v: "2", rotation: "3" } });
    const next = replacePicture(placed, { name: "b.png", source: "data:image/png;base64,BBBB", aspect: 1 });
    expect(next).toMatchObject({ name: "b.png", aspect: 1, opacity: 0.8, params: placed.params });
  });
});

describe("calibrating", () => {
  it("makes the two spots the given distance apart, the first staying put", () => {
    const before = image({ params: { width: "100", u: "10", v: "4", rotation: "0" } });
    const next = calibrateImage(
      before,
      {},
      [
        [0, 0],
        [20, 0],
      ],
      60,
    )!;
    expect(placeImage(next, {})).toMatchObject({ width: 300, u: 30, v: 12 });
  });

  it("has no answer for one spot twice or a distance of nothing", () => {
    const spot: [number, number] = [5, 5];
    expect(calibrateImage(image(), {}, [spot, spot], 10)).toBeNull();
    expect(calibrateImage(image(), {}, [spot, [9, 9]], 0)).toBeNull();
  });
});

describe("in the document", () => {
  it("sets and removes a standard plane's image, leaving no trace", () => {
    const doc = createDocument();
    const img = image();
    const on = setDatumImage(doc, "plane-front", img);
    expect(on.datumImages).toEqual({ "plane-front": img });
    expect(setDatumImage(on, "plane-front", img)).toBe(on);
    expect(setDatumImage(on, "plane-front", null)).toEqual(doc);
  });

  it("belongs to a reference plane, and survives an edit that doesn't mention it", () => {
    const img = image();
    const { doc, id } = addPlane(createDocument(), { method: "offset", base, offset: "5", image: img });
    const get = (d: typeof doc) => d.features.find((f) => f.id === id);
    expect(get(doc)).toMatchObject({ image: img });
    expect(get(updatePlane(doc, id, { method: "offset", base, offset: "9" }))).toMatchObject({
      offset: "9",
      image: img,
    });
    const gone = get(updatePlane(doc, id, { method: "offset", base, image: null }));
    expect(gone?.type === "plane" && gone.image).toBeUndefined();
  });

  it("follows a variable rename on both kinds of plane", () => {
    const img = image({ name: "w", params: { width: "w", u: "0", v: "w / 2", rotation: "0" } });
    let { doc } = addPlane(createDocument(), { method: "offset", base, image: img });
    doc = renameInFeatures(setDatumImage(doc, "plane-top", img), (e) => e.replace(/\bw\b/g, "wide"));
    const plane = doc.features[0];
    for (const i of [doc.datumImages?.["plane-top"], plane.type === "plane" ? plane.image : undefined]) {
      expect(i?.params).toMatchObject({ width: "wide", v: "wide / 2" });
      expect(i?.name).toBe("w");
    }
  });

  it("is the same model when only images differ", () => {
    const { doc, id } = addPlane(createDocument(), { method: "offset", base, offset: "5" });
    const imaged = updatePlane(doc, id, { method: "offset", base, offset: "5", image: image() });
    expect(sameModel(doc, setDatumImage(doc, "plane-top", image()))).toBe(true);
    expect(sameModel(doc, { ...doc, features: doc.features.map((f) => ({ ...f, image: image() }) as typeof f) })).toBe(
      true,
    );
    expect(sameModel(imaged, updatePlane(imaged, id, { method: "offset", base, offset: "6" }))).toBe(false);
    expect(sameModel(doc, { ...doc, rollbackIndex: 0 })).toBe(false);
    expect(sameModel(createDocument(), createDocument())).toBe(false);
  });

  it("leaves the pictures out of text meant for reading", () => {
    const plain = createDocument();
    expect(withoutPictures(plain)).toBe(plain);
    const { doc } = addPlane(plain, { method: "offset", base, image: image() });
    const text = JSON.stringify(withoutPictures(setDatumImage(doc, "plane-right", image())));
    expect(text).not.toContain("base64");
    expect(text.match(/front\.png/g)).toHaveLength(2);
  });
});
