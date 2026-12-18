// A background image on a plane: a photo or drawing to sketch over. It belongs
// to the plane it's on — `PlaneFeature.image` for a reference plane,
// `Document.datumImages` for Top / Front / Right, which aren't features — so
// it has no timeline item of its own, and goes where its plane goes.
//
// It makes no geometry. `sameModel` is how the app knows an edit to one needn't
// rebuild anything. Pure code (no DOM / THREE), so it's all Node-testable;
// reading the picked file is lib/importImage.ts, drawing is
// viewport/planeImageLayer.ts.
import { formatRounded3 } from "../lib/format";
import { evaluateExpression, type Scope } from "./expression";
import { parseNumericField, validatePositiveField } from "./numericField";
import { uvToWorld, type PlaneFrameData, type SketchPlaneId, type Vec3 } from "./planes";
import type { Document, PlaneImage, PlaneImageParams } from "./types";

/** The longer side of a newly placed image (mm), until it's calibrated. */
const DEFAULT_SIZE = 100;

/** Only pictures held in the document itself are ever loaded. A document can
 *  come from anyone (a share link, an imported file), and a web address here
 *  would have every viewer's browser fetch it. */
export const isImageSource = (source: unknown): source is string =>
  typeof source === "string" && /^data:image\/(png|jpeg|webp);base64,/.test(source);

export function newPlaneImage(picture: { name: string; source: string; aspect: number }): PlaneImage {
  const width = picture.aspect >= 1 ? DEFAULT_SIZE : DEFAULT_SIZE * picture.aspect;
  return {
    ...picture,
    params: { width: formatRounded3(width), u: "0", v: "0", rotation: "0" },
    opacity: 0.5,
  };
}

/** Another picture in the same place: everything set up is kept (a rescan of
 *  the same drawing should land where the last one was). */
export function replacePicture(
  image: PlaneImage | null,
  picture: { name: string; source: string; aspect: number },
): PlaneImage {
  return image ? { ...image, ...picture } : newPlaneImage(picture);
}

/** An image's placement in numbers: its centre and size in the plane's (u, v),
 *  in mm, and its rotation in degrees counter-clockwise. */
export interface PlacedImage {
  u: number;
  v: number;
  width: number;
  height: number;
  rotation: number;
}

/** Null when it can't be drawn: a field that's blank or doesn't evaluate, a
 *  size that isn't positive, or a damaged image in an imported document. */
export function placeImage(image: PlaneImage, scope: Scope): PlacedImage | null {
  try {
    if (!isImageSource(image.source)) return null;
    const n = (key: keyof PlaneImageParams) => evaluateExpression(image.params[key], scope);
    const width = n("width");
    const placed = { u: n("u"), v: n("v"), width, height: width / image.aspect, rotation: n("rotation") };
    return Object.values(placed).every(Number.isFinite) && width > 0 && placed.height > 0 ? placed : null;
  } catch {
    return null;
  }
}

/** What's wrong with an image's fields, for the dialog (null = nothing). */
export function planeImageError(image: PlaneImage, scope: Scope): string | null {
  return (
    validatePositiveField(image.params.width, scope, "Width").error ??
    parseNumericField(image.params.u, scope).error ??
    parseNumericField(image.params.v, scope).error ??
    parseNumericField(image.params.rotation, scope).error
  );
}

/** The image's corners in world space: bottom-left, bottom-right, top-right,
 *  top-left, as seen when sketching on the plane. Goes through the frame's own
 *  axes rather than a rotation onto its normal: the Front plane's frame is
 *  left-handed, and a rotation would show the picture mirrored there. */
export function imageCorners(frame: PlaneFrameData, at: PlacedImage): [Vec3, Vec3, Vec3, Vec3] {
  const a = (at.rotation * Math.PI) / 180;
  const [cos, sin] = [Math.cos(a), Math.sin(a)];
  const corner = (sx: number, sy: number): Vec3 => {
    const [x, y] = [(sx * at.width) / 2, (sy * at.height) / 2];
    return uvToWorld(frame, at.u + x * cos - y * sin, at.v + x * sin + y * cos);
  };
  return [corner(-1, -1), corner(1, -1), corner(1, 1), corner(-1, 1)];
}

/** Resize so the two picked spots end up `distance` apart, keeping the first
 *  where it is. Null when that has no answer (the same spot twice, a distance
 *  that isn't positive). */
export function calibrateImage(
  image: PlaneImage,
  scope: Scope,
  [p, q]: [[number, number], [number, number]],
  distance: number,
): PlaneImage | null {
  const at = placeImage(image, scope);
  const measured = Math.hypot(q[0] - p[0], q[1] - p[1]);
  if (!at || !(measured > 1e-6) || !(distance > 0)) return null;
  const k = distance / measured;
  return {
    ...image,
    params: {
      ...image.params,
      width: formatRounded3(at.width * k),
      u: formatRounded3(p[0] + (at.u - p[0]) * k),
      v: formatRounded3(p[1] + (at.v - p[1]) * k),
    },
  };
}

/** Set or (with null) remove the image on Top, Front or Right. */
export function setDatumImage(doc: Document, id: SketchPlaneId, image: PlaneImage | null): Document {
  if ((doc.datumImages?.[id] ?? null) === image) return doc;
  const { [id]: _old, ...others } = doc.datumImages ?? {};
  const next = image ? { ...others, [id]: image } : others;
  if (Object.keys(next).length) return { ...doc, datumImages: next };
  const { datumImages: _none, ...rest } = doc;
  return rest;
}

/** Whether two versions of a document build the same model, i.e. differ only
 *  in their planes' images (if at all). Compared by identity, as edits keep
 *  every object they don't touch. */
export function sameModel(a: Document, b: Document): boolean {
  if (a === b) return true;
  if (a.variables !== b.variables || a.parts !== b.parts || a.rollbackIndex !== b.rollbackIndex) return false;
  if (a.features === b.features) return true;
  return (
    a.features.length === b.features.length &&
    a.features.every((f, i) => {
      const g = b.features[i];
      if (f === g) return true;
      if (f.type !== "plane" || g.type !== "plane") return false;
      const keys = new Set([...Object.keys(f), ...Object.keys(g)]) as Set<keyof typeof f>;
      return [...keys].every((k) => k === "image" || f[k] === g[k]);
    })
  );
}

/** The document with its pictures left out, for anything that reads or sends
 *  it as text (the agent, an issue report): up to a megabyte each, meaningless
 *  as text, and in a report possibly private. */
export function withoutPictures(doc: Document): Document {
  const strip = (image: PlaneImage): PlaneImage => ({ ...image, source: "(picture omitted)" });
  if (!doc.datumImages && !doc.features.some((f) => f.type === "plane" && f.image)) return doc;
  return {
    ...doc,
    features: doc.features.map((f) => (f.type === "plane" && f.image ? { ...f, image: strip(f.image) } : f)),
    ...(doc.datumImages
      ? {
          datumImages: Object.fromEntries(
            Object.entries(doc.datumImages).map(([id, image]) => [id, strip(image)]),
          ) as Document["datumImages"],
        }
      : {}),
  };
}
