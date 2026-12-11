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

/** Whether the main pointer is a finger (a phone or a tablet): there focusing
 *  a field brings up an on-screen keyboard. False where matchMedia is missing. */
export function coarsePointer(): boolean {
  try {
    return window.matchMedia?.("(pointer: coarse)").matches ?? false;
  } catch {
    return false;
  }
}

/** Whether focusing `el` brings up a phone's on-screen keyboard: a text-like
 *  field, a textarea, or editable content. (A select opens its picker only when
 *  tapped, a checkbox never — those can keep focus.) */
export function raisesKeyboard(el: Element | null): boolean {
  if (!el) return false;
  if (el instanceof HTMLTextAreaElement) return !el.readOnly;
  if (el instanceof HTMLInputElement) {
    const NO_KEYBOARD = ["button", "checkbox", "color", "file", "hidden", "image", "radio", "range", "reset", "submit"];
    return !el.readOnly && !el.disabled && !NO_KEYBOARD.includes(el.type);
  }
  return el instanceof HTMLElement && el.isContentEditable;
}

/** On a phone, keep a just-opened dialog from putting its cursor in a field:
 *  that brings up the keyboard, which covers the model the dialog is about to
 *  ask you to tap. A field focused on open (autoFocus, or a focus() call in an
 *  effect) is blurred, and so is any the app focuses later, until the user
 *  first touches the dialog; tapping a field then works as normal. Call from a
 *  layout effect, so the keyboard is gone before it is drawn; returns the
 *  cleanup. Desktop keeps its focused field, so this does nothing there. */
export function keepKeyboardDown(dialog: HTMLElement): () => void {
  if (!isPhone()) return () => {};
  const blurIfField = (el: Element | null) => {
    if (raisesKeyboard(el) && dialog.contains(el)) (el as HTMLElement).blur();
  };
  blurIfField(document.activeElement);
  const onFocusIn = (e: FocusEvent) => blurIfField(e.target as Element | null);
  const stop = () => {
    dialog.removeEventListener("focusin", onFocusIn);
    dialog.removeEventListener("pointerdown", stop, true);
  };
  dialog.addEventListener("focusin", onFocusIn);
  // The user's own first touch on the dialog — a tap on a field included —
  // ends the guard before that tap's focus arrives.
  dialog.addEventListener("pointerdown", stop, true);
  return stop;
}
