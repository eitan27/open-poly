// The share link's preview picture (previewConfig.ts): the model alone,
// framed tightly from the current viewing angle (Viewport's captureCard).
import { THUMBNAIL_HEIGHT, THUMBNAIL_MAX_CHARS, THUMBNAIL_QUALITY, THUMBNAIL_WIDTH } from "./previewConfig";

interface CardSource {
  captureCard(width: number, height: number, quality: number): string | null;
}

/** A JPEG data URL for the bundle, or null (nothing modelled, or too big). */
export function makeThumbnail(view: CardSource | null | undefined): string | null {
  const url = view?.captureCard(THUMBNAIL_WIDTH, THUMBNAIL_HEIGHT, THUMBNAIL_QUALITY) ?? null;
  return url && url.startsWith("data:image/jpeg;base64,") && url.length <= THUMBNAIL_MAX_CHARS ? url : null;
}
