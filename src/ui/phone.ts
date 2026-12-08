/** A phone: narrow, and driven by a finger. Matches the stylesheet's 820px
 *  breakpoint, where the side panel becomes a drawer. */
export const PHONE_QUERY = "(max-width: 820px) and (pointer: coarse)";

/** Whether the window currently matches PHONE_QUERY (false where matchMedia
 *  is missing, e.g. in tests). */
export function isPhone(): boolean {
  try {
    return window.matchMedia?.(PHONE_QUERY).matches ?? false;
  } catch {
    return false;
  }
}
