// The share link's preview picture (previewConfig.ts): the viewport's current
// frame, without selection highlights, fitted onto a 1200×630 card in the
// scene's own background colour, as a JPEG data URL.
import { THUMBNAIL_HEIGHT, THUMBNAIL_MAX_CHARS, THUMBNAIL_QUALITY, THUMBNAIL_WIDTH } from "./previewConfig";

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("frame"));
    img.src = src;
  });
}

/** `frame` is a PNG data URL of the viewport (capturePNG({ plain: true })).
 *  The frame is scaled to cover the card, cropping at most a sliver of the
 *  wider side, since the viewport is usually close to the card's shape. */
export async function makeThumbnail(frame: string | null): Promise<string | null> {
  if (!frame) return null;
  const img = await loadImage(frame);
  if (!img.width || !img.height) return null;
  const canvas = document.createElement("canvas");
  canvas.width = THUMBNAIL_WIDTH;
  canvas.height = THUMBNAIL_HEIGHT;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  // The scene's background is opaque, so the corner pixel is its colour: it
  // fills any margin left by a frame much taller or wider than the card.
  ctx.drawImage(img, 0, 0, 1, 1, 0, 0, THUMBNAIL_WIDTH, THUMBNAIL_HEIGHT);
  const cover = Math.max(THUMBNAIL_WIDTH / img.width, THUMBNAIL_HEIGHT / img.height);
  // Crop no more than 15% of either side; past that, fit and fill the rest.
  const fit = Math.min(THUMBNAIL_WIDTH / img.width, THUMBNAIL_HEIGHT / img.height);
  const scale = cover / fit > 1.18 ? fit : cover;
  const w = img.width * scale;
  const h = img.height * scale;
  ctx.drawImage(img, (THUMBNAIL_WIDTH - w) / 2, (THUMBNAIL_HEIGHT - h) / 2, w, h);
  const url = canvas.toDataURL("image/jpeg", THUMBNAIL_QUALITY);
  return url.startsWith("data:image/jpeg;base64,") && url.length <= THUMBNAIL_MAX_CHARS ? url : null;
}
