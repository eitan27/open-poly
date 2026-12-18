// A picked image file → the picture a document stores: shrunk and re-encoded,
// since the document is saved and synced whole on every edit. Re-encoding also
// drops the file's metadata (a photo's location), which would otherwise go out
// with every share link.

/** Longest side kept (px): enough to trace a full-page scan. */
const MAX_SIDE = 2048;
/** Target for the encoded picture; quality, then size, is given up to meet it. */
const MAX_BYTES = 1_000_000;

export interface Picture {
  name: string;
  /** A `data:image/…;base64,` URL. */
  source: string;
  /** Width / height. */
  aspect: number;
}

/** Throws a readable error when the browser can't open the file as an image. */
export async function importImage(file: File): Promise<Picture> {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    try {
      await img.decode();
    } catch {
      throw new Error("This file can't be opened as an image.");
    }
    const [w, h] = [img.naturalWidth, img.naturalHeight];
    if (!w || !h) throw new Error("This image has no size of its own. Try a PNG or JPEG.");
    let scale = Math.min(1, MAX_SIDE / Math.max(w, h));
    let blob: Blob | null = null;
    for (let i = 0; i < 6; i++) {
      const canvas = draw(img, Math.max(1, Math.round(w * scale)), Math.max(1, Math.round(h * scale)));
      blob = (await encode(canvas, 0.85)) ?? blob;
      if (blob && blob.size > MAX_BYTES) blob = (await encode(canvas, 0.65)) ?? blob;
      if (blob && blob.size <= MAX_BYTES) break;
      scale *= 0.75;
    }
    if (!blob) throw new Error("This image couldn't be converted.");
    return { name: file.name, source: await dataUrl(blob), aspect: w / h };
  } finally {
    URL.revokeObjectURL(url);
  }
}

function draw(img: HTMLImageElement, width: number, height: number): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  canvas.getContext("2d")!.drawImage(img, 0, 0, width, height);
  return canvas;
}

const toBlob = (canvas: HTMLCanvasElement, type: string, quality?: number) =>
  new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, type, quality));

/** WebP where the browser can write it. Safari can't and hands back a PNG:
 *  kept when the picture has transparency, else JPEG, which is far smaller. */
async function encode(canvas: HTMLCanvasElement, quality: number): Promise<Blob | null> {
  const webp = await toBlob(canvas, "image/webp", quality);
  if (webp?.type === "image/webp") return webp;
  return hasTransparency(canvas) ? toBlob(canvas, "image/png") : toBlob(canvas, "image/jpeg", quality);
}

function hasTransparency(canvas: HTMLCanvasElement): boolean {
  const { data } = canvas.getContext("2d")!.getImageData(0, 0, canvas.width, canvas.height);
  for (let i = 3; i < data.length; i += 4) if (data[i] < 255) return true;
  return false;
}

const dataUrl = (blob: Blob) =>
  new Promise<string>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result as string);
    r.onerror = () => reject(new Error("This image couldn't be read."));
    r.readAsDataURL(blob);
  });
