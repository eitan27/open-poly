import { describe, expect, it } from "vitest";
import { MIN_ROOM_SCALE, ROOM_PAD, roomForDialog } from "./dialogRoom";

// A portrait phone's view, with a feature dialog pinned top-left.
const canvas = { width: 390, height: 600 };
const dialog = { left: 8, top: 60, right: 198, bottom: 250 };

describe("roomForDialog", () => {
  it("leaves the view alone when the model is clear of the dialog", () => {
    expect(roomForDialog(canvas, dialog, { left: 100, top: 300, right: 300, bottom: 500 })).toBeNull();
  });

  it("does nothing with no model on screen", () => {
    expect(roomForDialog(canvas, dialog, { left: 0, top: 0, right: 0, bottom: 0 })).toBeNull();
  });

  it("slides a small model down out from under the dialog, without zooming", () => {
    const content = { left: 100, top: 150, right: 260, bottom: 300 };
    const m = roomForDialog(canvas, dialog, content)!;
    expect(m.scale).toBe(1);
    expect(m.dx).toBe(0);
    expect(content.top + m.dy).toBe(dialog.bottom + ROOM_PAD);
  });

  it("uses the strip right of the dialog when that shows the model bigger", () => {
    // A tall, thin model: it fits beside the dialog at full size, but below it only shrunk.
    const content = { left: 40, top: 100, right: 140, bottom: 560 };
    const m = roomForDialog(canvas, dialog, content)!;
    expect(m.scale).toBe(1);
    expect(content.left + m.dx).toBeGreaterThanOrEqual(dialog.right + ROOM_PAD);
  });

  it("zooms out to fit, but no further than the floor", () => {
    // The model fills the whole view: fitting it would take far more than the floor allows.
    const m = roomForDialog(canvas, dialog, { left: 0, top: 0, right: 390, bottom: 600 })!;
    expect(m.scale).toBe(MIN_ROOM_SCALE);
  });

  it("zooms out only as much as needed when that's within the floor", () => {
    // 370 × 400 px; the strip below the dialog is 370 × 330.
    const m = roomForDialog(canvas, dialog, { left: 10, top: 100, right: 380, bottom: 500 })!;
    expect(m.scale).toBeCloseTo(330 / 400, 5);
  });
});
