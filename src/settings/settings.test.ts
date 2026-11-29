import { beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS, loadSettings, resolveTheme, saveSettings, systemTheme } from "./settings";

const KEY = "openpoly.settings";

// jsdom is not the test environment here (vitest.config.ts runs node), so stand
// in a minimal localStorage. The point of these tests is the coercion layer, not
// the browser API.
function installStorage(initial?: string) {
  const store = new Map<string, string>();
  if (initial !== undefined) store.set(KEY, initial);
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
  });
  return store;
}

describe("loadSettings", () => {
  beforeEach(() => vi.unstubAllGlobals());

  it("returns the defaults when nothing is stored", () => {
    installStorage();
    expect(loadSettings()).toEqual(DEFAULT_SETTINGS);
  });

  it("round-trips a saved settings object", () => {
    installStorage();
    saveSettings({ ...DEFAULT_SETTINGS, theme: "light", showShortcuts: true });
    expect(loadSettings()).toEqual({ ...DEFAULT_SETTINGS, theme: "light", showShortcuts: true });
  });

  it("keeps known fields and drops unknown ones", () => {
    installStorage(JSON.stringify({ theme: "system", showShortcuts: true, wat: 1 }));
    const s = loadSettings();
    expect(s.theme).toBe("system");
    expect(s.showShortcuts).toBe(true);
    expect(s).not.toHaveProperty("wat");
    // Untouched fields keep their defaults rather than becoming undefined.
    expect(s.newBodyColor).toBe(DEFAULT_SETTINGS.newBodyColor);
  });

  it("falls back per-field on wrong types, rather than failing whole", () => {
    installStorage(JSON.stringify({ theme: "chartreuse", mouseRight: 7, showShortcuts: true }));
    const s = loadSettings();
    expect(s.theme).toBe(DEFAULT_SETTINGS.theme);
    expect(s.mouseRight).toBe(DEFAULT_SETTINGS.mouseRight);
    expect(s.showShortcuts).toBe(true); // the one valid field still lands
  });

  it("accepts 'random' or a #rrggbb new-body color and rejects anything else", () => {
    installStorage(JSON.stringify({ newBodyColor: "#66b5d6" }));
    expect(loadSettings().newBodyColor).toBe("#66b5d6");
    installStorage(JSON.stringify({ newBodyColor: "random" }));
    expect(loadSettings().newBodyColor).toBe("random");
    // A malformed value must not reach a document — it would land as NaN and
    // then be saved.
    for (const bad of ["66b5d6", "#66b5d", "#GGGGGG", "red", 42, null]) {
      installStorage(JSON.stringify({ newBodyColor: bad }));
      expect(loadSettings().newBodyColor).toBe(DEFAULT_SETTINGS.newBodyColor);
    }
  });

  it("accepts only known mouse drag actions", () => {
    installStorage(JSON.stringify({ mouseRight: "orbit", mouseMiddle: "zoom" }));
    expect(loadSettings()).toMatchObject({ mouseRight: "orbit", mouseMiddle: "zoom" });
    installStorage(JSON.stringify({ mouseRight: "teleport" }));
    expect(loadSettings().mouseRight).toBe(DEFAULT_SETTINGS.mouseRight);
  });

  it("keeps camera inertia on unless it's switched off", () => {
    expect(DEFAULT_SETTINGS.cameraInertia).toBe(true);
    installStorage(JSON.stringify({ cameraInertia: false }));
    expect(loadSettings().cameraInertia).toBe(false);
    installStorage(JSON.stringify({ cameraInertia: "no" }));
    expect(loadSettings().cameraInertia).toBe(true);
  });

  it("dimensions circles as their diameter unless told otherwise", () => {
    expect(DEFAULT_SETTINGS.circleDimension).toBe("diameter");
    installStorage(JSON.stringify({ circleDimension: "radius" }));
    expect(loadSettings().circleDimension).toBe("radius");
    installStorage(JSON.stringify({ circleDimension: "circumference" }));
    expect(loadSettings().circleDimension).toBe(DEFAULT_SETTINGS.circleDimension);
  });

  it("moves existing users to the grouped toolbar, and keeps Classic once picked", () => {
    // An existing user's blob predates the setting: they land on Grouped.
    installStorage(JSON.stringify({ theme: "light", showShortcuts: true }));
    expect(loadSettings().toolbarLayout).toBe("grouped");
    installStorage(JSON.stringify({ toolbarLayout: "classic" }));
    expect(loadSettings().toolbarLayout).toBe("classic");
    installStorage(JSON.stringify({ toolbarLayout: "ribbon" }));
    expect(loadSettings().toolbarLayout).toBe("grouped");
  });

  it("keeps only string entries of the split-button faces", () => {
    installStorage(JSON.stringify({ toolbarFaces: { form: "loft", cut: 3, sym: null } }));
    expect(loadSettings().toolbarFaces).toEqual({ form: "loft" });
    installStorage(JSON.stringify({ toolbarFaces: ["loft"] }));
    expect(loadSettings().toolbarFaces).toEqual({});
  });

  it("keeps the setting a document written by an older build never had", () => {
    // An older settings blob has no circleDimension at all — it must land on the
    // default rather than undefined, which would read as "radius" downstream.
    installStorage(JSON.stringify({ theme: "light" }));
    expect(loadSettings().circleDimension).toBe("diameter");
  });

  it("falls back to the defaults on unparseable JSON", () => {
    installStorage("{not json");
    expect(loadSettings()).toEqual(DEFAULT_SETTINGS);
  });

  it("falls back to the defaults when storage throws (private browsing)", () => {
    vi.stubGlobal("localStorage", {
      getItem() {
        throw new Error("blocked");
      },
      setItem() {
        throw new Error("blocked");
      },
    });
    expect(loadSettings()).toEqual(DEFAULT_SETTINGS);
    expect(() => saveSettings(DEFAULT_SETTINGS)).not.toThrow();
  });
});

describe("theme resolution", () => {
  beforeEach(() => vi.unstubAllGlobals());

  it("passes explicit choices through", () => {
    expect(resolveTheme("dark")).toBe("dark");
    expect(resolveTheme("light")).toBe("light");
  });

  it("asks the OS for 'system'", () => {
    vi.stubGlobal("window", { matchMedia: () => ({ matches: true }) });
    expect(resolveTheme("system")).toBe("light");
    vi.stubGlobal("window", { matchMedia: () => ({ matches: false }) });
    expect(resolveTheme("system")).toBe("dark");
  });

  it("defaults 'system' to dark when the browser can't say", () => {
    vi.stubGlobal("window", {});
    expect(systemTheme()).toBe("dark");
    vi.stubGlobal("window", {
      matchMedia: () => {
        throw new Error("nope");
      },
    });
    expect(systemTheme()).toBe("dark");
  });
});
