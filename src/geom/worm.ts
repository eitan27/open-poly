// A worm and its worm wheel, as closed polygon meshes built in plain JS — the
// way threads and screws are (geom/thread.ts, geom/screwMesh.ts), since OCCT
// can't boolean a helical sweep. The kernel turns each mesh into a solid with
// meshSolid and cuts the bore with one round boolean.
//
// The worm is a thread with a worm's tooth: straight flanks at the pressure
// angle in its axial section (a "ZA" worm), axial pitch π·m, addendum m and
// dedendum 1.25·m about its pitch diameter d1.
//
// The wheel is generated the way a hob cuts one. Across its face width it is
// cut into slices; in each, the worm's section (grown by the 0.25·m tip
// clearance, and by the backlash) is swept past the turning blank, and what it
// never touches is the tooth. That makes the wheel throated — its tips follow
// the worm's curve — and every tooth the envelope of the worm, so the two mesh
// with no overlap. The slices are stitched into one closed mesh.
//
// Frames, all local (the kernel maps them to the world):
//   worm  — axis z from 0 to `length`; θ turns from x toward y (right hand).
//   wheel — axis z, centred on z = 0; the worm's axis runs along x at
//           y = a (the centre distance), its local x pointing at the wheel's
//           centre (−y), its local y along −z, and the wheel's mid-plane
//           through the worm's mid-length (z = length/2 on the worm).
import { orientPolyMesh, type PolyFace, type PolyMesh, type V3 } from "./polyMesh";
import { threadMesh, type ProfileDef } from "./thread";

export interface WormSpec {
  /** Module (mm): the axial pitch is π·module. */
  module: number;
  /** Thread starts — the wheel turns one tooth per start per worm turn. */
  starts: number;
  /** Pitch diameter d1 (mm). */
  pitchDiameter: number;
  /** Degrees, in the axial section. */
  pressureAngle: number;
}

export interface WormDims {
  /** Axial pitch π·m. */
  axialPitch: number;
  /** starts × axial pitch: how far the thread advances per turn. */
  lead: number;
  /** Degrees: the thread's slope at the pitch diameter. */
  leadAngle: number;
  tipDiameter: number;
  rootDiameter: number;
}

/** Breakpoint grid of the worm's profile: fine enough that the quantised
 *  flanks stay within a degree of the pressure angle (the wheel is cut by the
 *  same quantised worm, so the pair still meshes exactly), coarse enough that
 *  a turn of thread is 32 facets round, not 128 — OCCT's time goes with the
 *  facet count. */
const GRID = 32;

export function wormDims(w: WormSpec): WormDims {
  const axialPitch = Math.PI * w.module;
  const lead = axialPitch * w.starts;
  return {
    axialPitch,
    lead,
    leadAngle: (Math.atan(lead / (Math.PI * w.pitchDiameter)) * 180) / Math.PI,
    tipDiameter: w.pitchDiameter + 2 * w.module,
    rootDiameter: w.pitchDiameter - 2.5 * w.module,
  };
}

/** Why a worm can't be built, or null. */
export function wormProblem(w: WormSpec): string | null {
  if (!(w.module > 0)) return "module must be more than 0";
  if (!Number.isInteger(w.starts) || w.starts < 1) return "starts must be a whole number, at least 1";
  if (w.starts > 8) return "at most 8 starts";
  if (!(w.pressureAngle >= 10 && w.pressureAngle <= 30)) return "pressure angle must be between 10° and 30°";
  if (!(w.pitchDiameter - 2.5 * w.module > 0))
    return `pitch diameter must be more than ${fmt(2.5 * w.module)} (2.5 × module), or the root has no core`;
  return null;
}

/** The worm's tooth in its axial section: crest flat, flank, root flat, flank,
 *  per pitch, on GRID — and the same breakpoints in mm for the wheel's cutter. */
function wormProfile(w: WormSpec): { def: ProfileDef; u: [number, number, number]; P: number } {
  const P = Math.PI * w.module;
  const t = Math.tan((w.pressureAngle * Math.PI) / 180);
  // Tooth thickness at the pitch line is P/2; the flanks run 2.25·m deep.
  const crest = (P / 2 - 2 * w.module * t) / P;
  const flank = (2.25 * w.module * t) / P;
  const u1 = Math.max(1, Math.round(crest * GRID));
  const u2 = u1 + Math.max(1, Math.round(flank * GRID));
  const u3 = Math.min(GRID - 1, u2 + Math.max(1, Math.round((1 - crest - 2 * flank) * GRID)));
  return {
    def: { grid: GRID, u: [0, u1, u2, u3], depth: (2.25 * w.module) / P },
    u: [(u1 * P) / GRID, (u2 * P) / GRID, (u3 * P) / GRID],
    P,
  };
}

/** The worm: a threaded rod along z from 0 to `length`, no bore. Faces are
 *  named `t{i}` (the thread) and `start` / `end` (the caps). */
export function wormMesh(w: WormSpec & { length: number }): PolyMesh {
  const problem = wormProblem(w);
  if (problem) throw new Error(`worm: ${problem}`);
  const { def, P } = wormProfile(w);
  if (!(w.length > 1.5 * P)) throw new Error(`worm: length must be more than ${fmt(1.5 * P)} (1.5 pitches)`);
  const t = threadMesh({
    d: w.pitchDiameter + 2 * w.module,
    pitch: P,
    offset: 0,
    z0: 0,
    z1: w.length,
    profileDef: def,
    starts: w.starts,
    segments: wormSegments(w),
  });
  let n = 0;
  return {
    vertices: t.vertices,
    faces: t.faces.map((f) => ({ loop: f.loop, name: f.kind === "thread" ? `t${n++}` : f.kind })),
  };
}

export interface WheelSpec {
  teeth: number;
  /** Along the wheel's axis (mm). */
  faceWidth: number;
  /** Total play (mm): the wheel's teeth are thinned by it. */
  backlash: number;
  worm: WormSpec;
  /** Where the wheel's mid-plane crosses the worm, along the worm's own axis
   *  (its local z): sets the teeth's phase against the thread. */
  wormAt: number;
}

export interface WheelDims {
  pitchDiameter: number;
  /** Tip diameter at the mid-plane (the throat). */
  throatDiameter: number;
  /** The blank's outer diameter: the tips at the faces, where the throat
   *  flares out. */
  outerDiameter: number;
  rootDiameter: number;
  centerDistance: number;
  /** Wheel turns per worm turn: starts / teeth. */
  ratio: number;
  /** The widest face the throat allows (mm). */
  maxFaceWidth: number;
}

export function wheelDims(s: Pick<WheelSpec, "teeth" | "worm">): WheelDims {
  const m = s.worm.module;
  const pitchDiameter = m * s.teeth;
  const centerDistance = (s.worm.pitchDiameter + pitchDiameter) / 2;
  return {
    pitchDiameter,
    throatDiameter: pitchDiameter + 2 * m,
    outerDiameter: pitchDiameter + 3 * m,
    rootDiameter: pitchDiameter - 2.5 * m,
    centerDistance,
    ratio: s.worm.starts / s.teeth,
    // Within the worm's curve, and where the worm's tips still cut the blank
    // at least a module deep at the faces (past it, a fat worm's tips swing
    // clear of the blank and the faces get no teeth).
    maxFaceWidth:
      2 *
      0.95 *
      Math.min(
        s.worm.pitchDiameter / 2 - m,
        Math.sqrt((s.worm.pitchDiameter / 2 + 1.25 * m) ** 2 - (s.worm.pitchDiameter / 2 - m) ** 2),
      ),
  };
}

/** Why a wheel can't be built, or null. */
export function wheelProblem(s: Pick<WheelSpec, "teeth" | "faceWidth" | "worm">): string | null {
  const w = wormProblem(s.worm);
  if (w) return `its worm: ${w}`;
  if (!Number.isInteger(s.teeth) || s.teeth < 10) return "teeth must be a whole number, at least 10";
  if (s.teeth > 400) return "at most 400 teeth";
  const d = wheelDims(s);
  if (!(s.faceWidth > 0)) return "face width must be more than 0";
  if (s.faceWidth > d.maxFaceWidth)
    return `face width must be at most ${fmt(d.maxFaceWidth)} — wider, the faces run past the worm's curve`;
  return null;
}

/** How far (mm) a facet may stray from the exact surface: under what a
 *  printer resolves. Facet counts follow the part's size, so a big gear
 *  prints as smoothly as a small one. */
const FACET_TOLERANCE = 0.05;

/** The wheel's sampling: slices across the face and heights up each flank.
 *  A chord dips by its span squared over its curve's radius, so the counts
 *  grow with the square root of the size past the module-1 set's — a 10 mm
 *  face on a Ø18 worm, 7 slices and 7 heights, measured at about 0.045 mm. */
function wheelSampling(s: Pick<WheelSpec, "faceWidth" | "worm">): { slices: number; radii: number } {
  const m = s.worm.module;
  const throatR = s.worm.pitchDiameter / 2 + 1.25 * m;
  const across = Math.max(1, (s.faceWidth * s.faceWidth) / throatR / (100 / 10.25));
  const up = Math.max(1, m);
  // An even number of gaps, so a slice sits on the throat at mid-face.
  return { slices: 1 + 2 * Math.ceil(3 * Math.sqrt(across) - 1e-9), radii: 1 + Math.ceil(6 * Math.sqrt(up) - 1e-9) };
}

/** Facets per turn of the worm: its crest's chord sag within the tolerance,
 *  a multiple of the profile's grid × starts, at least 32, at most 128. */
function wormSegments(w: WormSpec): number {
  const R = w.pitchDiameter / 2 + w.module;
  const step = GRID * w.starts;
  const n = Math.ceil(Math.PI / Math.acos(1 - Math.min(1, FACET_TOLERANCE / R)) - 1e-9);
  const want = Math.min(Math.max(n, 32), 128);
  return Math.max(step, Math.ceil(want / step) * step);
}

/** The cutter: the worm grown by the tip clearance at both ends of its teeth
 *  (so the wheel's roots clear the worm's tips, and its tips the worm's
 *  roots) and widened by the backlash. Exported for tests. */
/** How much wider (mm) than the worm's thread the wheel's tooth spaces are
 *  cut, beyond the backlash: room for the facets' chords, which wheelSampling
 *  keeps to about FACET_TOLERANCE. */
const FACET_ALLOWANCE = 0.05;

export function wheelCutter(
  s: Pick<WheelSpec, "teeth" | "worm" | "backlash" | "wormAt">,
  clearance = true,
  /** Widen (or, negative, thin) the thread axially by this much (mm): for tests. */
  grow = 0,
) {
  const w = s.worm;
  const { u, P } = wormProfile(w);
  const R = w.pitchDiameter / 2 + w.module;
  const root = R - 2.25 * w.module;
  const c = clearance ? 0.25 * w.module : 0;
  // With clearance, the thread is also widened by FACET_ALLOWANCE: the
  // wheel's facets are chords between exact points of its flanks, and a chord
  // can dip that far into the thread between them.
  const bl = (clearance ? s.backlash + FACET_ALLOWANCE : 0) + grow;
  const a = wheelDims(s).centerDistance;
  const L = P * w.starts;
  /** Inside the cutter, at (x, y, z) in the wheel's frame with the worm moved
   *  `shift` along its axis (the thread's phase). */
  return (x: number, y: number, z: number, shift = 0): boolean => {
    const dy = a - y;
    const rho = Math.hypot(dy, z);
    if (rho > R + c) return false;
    if (rho <= root + c) return true;
    const th = Math.atan2(-z, dy);
    const k = (R - rho) / (R - root);
    const right = u[0] + (u[1] - u[0]) * k + bl / 2;
    const left = -(P - u[2]) * k - bl / 2;
    const t = x + s.wormAt - shift - (L * th) / (2 * Math.PI) - left;
    return t - P * Math.floor(t / P) <= right - left;
  };
}

/** Inside the worm (no clearance), at (x, y, z) in its own frame — the
 *  frame wormMesh builds it in. `grow` widens the thread axially (mm). */
export function wormInside(w: WormSpec, grow = 0) {
  const { u, P } = wormProfile(w);
  const R = w.pitchDiameter / 2 + w.module;
  const root = R - 2.25 * w.module;
  const L = P * w.starts;
  return (x: number, y: number, z: number): boolean => {
    const rho = Math.hypot(x, y);
    if (rho > R) return false;
    if (rho <= root) return true;
    const k = (R - rho) / (R - root);
    const right = u[0] + (u[1] - u[0]) * k + grow / 2;
    const left = -(P - u[2]) * k - grow / 2;
    const t = z - (L * Math.atan2(y, x)) / (2 * Math.PI) - left;
    return t - P * Math.floor(t / P) <= right - left;
  };
}

/** The wheel: throated, teeth generated by its worm, axis z centred on 0, no
 *  bore. Faces are named `t{i}` (teeth) and `start` / `end` (the faces). */
export function wormWheelMesh(s: WheelSpec): PolyMesh {
  const problem = wheelProblem(s);
  if (problem) throw new Error(`worm wheel: ${problem}`);
  const m = s.worm.module;
  const d = wheelDims(s);
  const a = d.centerDistance;
  const r2 = d.pitchDiameter / 2;
  const R = s.worm.pitchDiameter / 2 + m;
  const tipR = R + 0.25 * m; // the cutter's reach
  const coreR = R - 2.25 * m + 0.25 * m; // the cutter's solid core
  const blankR = d.outerDiameter / 2;
  const T = (2 * Math.PI) / s.teeth;
  const inside = wheelCutter(s);
  const { u, P } = wormProfile(s.worm);
  const lead = P * s.worm.starts;
  const root = R - 2.25 * m;
  /** The middle of the thread's axial section at radius rho, from its crest's start. */
  const threadMiddle = (rho: number) => {
    const k = (R - rho) / (R - root);
    return (u[0] + (u[1] - u[0]) * k - (P - u[2]) * k) / 2;
  };

  const gapX = (Z: number) =>
    threadMiddle(Math.hypot(a - r2, Z)) - s.wormAt + (lead * Math.atan2(-Z, a - r2)) / (2 * Math.PI);
  const xShift = P * Math.round(gapX(0) / P);
  const { slices: SLICES, radii: RADII } = wheelSampling(s);
  const STEPS = 48; // wheel positions per tooth
  const rings: [number, number][][] = []; // per slice: (radius, angle) round the outline
  const zs: number[] = [];
  for (let si = 0; si < SLICES; si++) {
    const Z = -s.faceWidth / 2 + (s.faceWidth * si) / (SLICES - 1);
    zs.push(Z);
    const rMin = a - Math.sqrt(tipR * tipR - Z * Z);
    // The gap's middle, at the pitch circle: where the thread's middle
    // crosses it with the wheel unturned — the crossing nearest the worm's
    // closest point, the same one in every slice (so no slice folds onto the
    // next gap and twists the teeth). Gaps are collected in a window a tooth
    // wide round it, its edges in the teeth.
    const xMid = gapX(Z) - xShift;
    const center = Math.acos(Math.max(-1, Math.min(1, xMid / r2)));
    /** The gap's angular extent at radius r: every angle the cutter
     *  reaches over a tooth's worth of turning, folded onto gap 0. */
    const gapAt = (r: number): [number, number] => {
      let gl = Infinity;
      let gh = -Infinity;
      const fold = (b1: number, b2: number, tw: number) => {
        const a1 = b1 - tw;
        const a2 = b2 - tw;
        const k = Math.round((center - (a1 + a2) / 2) / T);
        gl = Math.min(gl, a1 + k * T);
        gh = Math.max(gh, a2 + k * T);
      };
      const b0 = Math.asin(Math.min(1, rMin / r));
      const span = Math.PI - 2 * b0;
      const n = Math.max(24, Math.ceil(span / (T / 24)));
      for (let k = 0; k < STEPS; k++) {
        const tw = (T * k) / STEPS;
        const shift = -r2 * tw;
        const cut = (beta: number) => inside(r * Math.cos(beta), r * Math.sin(beta), Z, shift);
        const refine = (aIn: number, bOut: number) => {
          for (let it = 0; it < 18; it++) {
            const mid = (aIn + bOut) / 2;
            if (cut(mid)) aIn = mid;
            else bOut = mid;
          }
          return aIn;
        };
        let prev = cut(b0);
        let prevB = b0;
        let start = b0;
        for (let j = 1; j <= n; j++) {
          const beta = b0 + (span * j) / n;
          const now = cut(beta);
          if (now && !prev) start = refine(beta, prevB);
          if (!now && prev) fold(start, refine(prevB, beta), tw);
          prev = now;
          prevB = beta;
        }
        if (prev) fold(start, b0 + span, tw);
      }
      return [gl, gh];
    };
    // The tips: as high as the blank and the worm's core allow, but no
    // higher than where a tooth still has a land of a fifth of the module
    // (the faces' flare would otherwise run the teeth to points).
    const land = (r: number) => {
      const [gl, gh] = gapAt(r);
      return Number.isFinite(gl) ? (gl + T - gh) * r : Infinity;
    };
    let rTop = Math.min(blankR, a - Math.sqrt(coreR * coreR - Z * Z));
    if (land(rTop) < 0.2 * m) {
      let lo = r2;
      let hi = rTop;
      for (let it = 0; it < 30; it++) {
        const mid = (lo + hi) / 2;
        if (land(mid) < 0.2 * m) hi = mid;
        else lo = mid;
      }
      rTop = lo;
    }
    // Radii from just above the cutter's reach to the tips.
    const radii: number[] = [];
    for (let i = 0; i < RADII; i++) radii.push(rMin + (rTop - rMin) * (0.002 + (0.998 * i) / (RADII - 1)));
    const lo: number[] = [];
    const hi: number[] = [];
    for (const r of radii) {
      const [gl, gh] = gapAt(r);
      lo.push(gl);
      hi.push(gh);
    }
    // A radius the scan missed takes its neighbour's gap.
    for (let i = 0; i < RADII; i++)
      if (!Number.isFinite(lo[i])) {
        const j = lo.findIndex(Number.isFinite);
        if (j < 0) throw new Error("worm wheel: the worm cuts no teeth");
        lo[i] = lo[j];
        hi[i] = hi[j];
      }
    const ring: [number, number][] = [];
    for (let k = 0; k < s.teeth; k++) {
      const off = k * T;
      // Flank to flank: the root and the tip are straight chords, inside
      // their circles — a hair more clearance, no extra facets.
      for (let i = RADII - 1; i >= 0; i--) ring.push([radii[i], lo[i] + off]);
      for (let i = 0; i < RADII; i++) ring.push([radii[i], hi[i] + off]);
    }
    rings.push(ring);
  }

  const M = rings[0].length;
  const vertices: V3[] = [];
  rings.forEach((ring, si) => {
    for (const [r, ang] of ring) vertices.push([r * Math.cos(ang), r * Math.sin(ang), zs[si]]);
  });
  const faces: PolyFace[] = [];
  let n = 0;
  for (let si = 0; si + 1 < SLICES; si++)
    for (let i = 0; i < M; i++) {
      const a0 = si * M + i;
      const a1 = si * M + ((i + 1) % M);
      const b0 = (si + 1) * M + i;
      const b1 = (si + 1) * M + ((i + 1) % M);
      faces.push({ loop: [a0, a1, b1], name: `t${n++}` }, { loop: [a0, b1, b0], name: `t${n++}` });
    }
  faces.push({ loop: Array.from({ length: M }, (_, i) => M - 1 - i), name: "start" });
  faces.push({ loop: Array.from({ length: M }, (_, i) => (SLICES - 1) * M + i), name: "end" });
  const mesh = { vertices, faces };
  orientPolyMesh(mesh);
  return mesh;
}

const fmt = (v: number) => String(Number(v.toFixed(2)));
