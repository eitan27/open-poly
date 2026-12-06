// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HINT_MS, __resetViewOnlyHint, nudgeViewOnly, useViewOnlyHint } from "./viewOnlyHint";

describe("the view-only hint", () => {
  afterEach(() => {
    vi.useRealTimers();
    __resetViewOnlyHint();
  });

  it("shows on a nudge, hides by itself, and doesn't repeat within a few seconds", () => {
    vi.useFakeTimers();
    const { result } = renderHook(() => useViewOnlyHint());
    expect(result.current.visible).toBe(false);
    act(() => nudgeViewOnly(10_000));
    expect(result.current.visible).toBe(true);
    act(() => vi.advanceTimersByTime(HINT_MS));
    expect(result.current.visible).toBe(false);
    act(() => nudgeViewOnly(12_000)); // too soon after the last
    expect(result.current.visible).toBe(false);
    act(() => nudgeViewOnly(20_000));
    expect(result.current.visible).toBe(true);
    act(() => result.current.dismiss());
    expect(result.current.visible).toBe(false);
  });
});
