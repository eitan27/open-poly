// Derives readable measurements for the current selection (length / radius /
// area / coordinates), shown by the bottom-right MeasurePanel — in a part
// document and in an assembly alike. Everything is read off the meshes as
// shown (an assembly's are placed, so its numbers are in assembly space); the
// part document, when there is one, adds what only it knows (sketch entities,
// and the exact radius an extruded circle was drawn with).
import type { Document, SketchEntity } from "../document/types";
import { detectSketchRegions, type SketchRegion } from "../document/regions";
import { evaluateExpression, type Scope } from "../document/expression";
import type { MeshedEdges, MeshedFaces } from "../kernel/types";
import type { FeatureMesh } from "../viewport/types";
import type { Selection } from "./types";
import { formatNumber as fmt } from "../lib/format";
import { defaultX, faceShape } from "../assembly/frames";
import { measurePair } from "./measurePair";

export interface MeasureInfo {
  title: string;
  rows: { label: string; value: string }[];
}

/** Sum of triangle areas belonging to one face group of a tessellated body. */
function faceArea(faces: MeshedFaces, faceId: number): number {
  const g = faces.faceGroups?.find((fg) => fg.faceId === faceId);
  if (!g) return 0;
  const { triangles, vertices } = faces;
  let area = 0;
  for (let k = g.start; k + 2 < g.start + g.count; k += 3) {
    const i0 = triangles[k] * 3;
    const i1 = triangles[k + 1] * 3;
    const i2 = triangles[k + 2] * 3;
    const ax = vertices[i1] - vertices[i0];
    const ay = vertices[i1 + 1] - vertices[i0 + 1];
    const az = vertices[i1 + 2] - vertices[i0 + 2];
    const bx = vertices[i2] - vertices[i0];
    const by = vertices[i2 + 1] - vertices[i0 + 1];
    const bz = vertices[i2 + 2] - vertices[i0 + 2];
    const cx = ay * bz - az * by;
    const cy = az * bx - ax * bz;
    const cz = ax * by - ay * bx;
    area += 0.5 * Math.hypot(cx, cy, cz);
  }
  return area;
}

/** Summed segment length of one edge group of a tessellated body. */
function edgeLength(edges: MeshedEdges, edgeId: number): number {
  const g = edges.edgeGroups?.find((eg) => eg.edgeId === edgeId);
  if (!g) return 0;
  const { lines } = edges;
  let len = 0;
  for (let v = g.start; v + 1 < g.start + g.count; v += 2) {
    const a = v * 3;
    const b = (v + 1) * 3;
    len += Math.hypot(lines[b] - lines[a], lines[b + 1] - lines[a + 1], lines[b + 2] - lines[a + 2]);
  }
  return len;
}

/** The face ids of the whole logical surface a picked facet belongs to (its
 *  cluster) — a faceted cylinder's N side facets, so measurements sum over the
 *  real surface, not one slice. Falls back to just the picked face. */
function faceClusterIds(faces: MeshedFaces, faceId: number): number[] {
  const g = faces.faceGroups?.find((fg) => fg.faceId === faceId);
  if (g?.clusterId === undefined || !faces.faceGroups) return [faceId];
  return faces.faceGroups.filter((fg) => fg.clusterId === g.clusterId).map((fg) => fg.faceId);
}

/** The edge ids of the whole logical curve a picked segment belongs to (its
 *  chain) — a faceted circle's N chords. Falls back to just the picked edge. */
function edgeChainIds(edges: MeshedEdges, edgeId: number): number[] {
  const g = edges.edgeGroups?.find((eg) => eg.edgeId === edgeId);
  if (g?.chainId === undefined || !edges.edgeGroups) return [edgeId];
  return edges.edgeGroups.filter((eg) => eg.chainId === g.chainId).map((eg) => eg.edgeId);
}

/** If an edge chain traces a full circle, its radius; else null. Fits a radius
 *  about the chain's centroid and accepts it only when every vertex sits within
 *  2% of that radius — true for a closed ring (centroid == centre), false for an
 *  arc (centroid off the axis → radii spread) or any non-circular chain. */
function edgeChainRadius(edges: MeshedEdges, ids: number[]): number | null {
  const groups = ids.map((id) => edges.edgeGroups!.find((eg) => eg.edgeId === id)).filter(Boolean) as NonNullable<
    MeshedEdges["edgeGroups"]
  >;
  const { lines } = edges;
  const pts: Vec3[] = [];
  for (const g of groups)
    for (let v = g.start; v < g.start + g.count; v++) pts.push([lines[v * 3], lines[v * 3 + 1], lines[v * 3 + 2]]);
  // Too few chords to trust as a circle, whether each is an edge (a faceted rim)
  // or all of them draw one true circle. A chord is two points here.
  if (pts.length < 12) return null;
  const c: Vec3 = [0, 0, 0];
  for (const p of pts) {
    c[0] += p[0];
    c[1] += p[1];
    c[2] += p[2];
  }
  c[0] /= pts.length;
  c[1] /= pts.length;
  c[2] /= pts.length;
  let sum = 0;
  const radii = pts.map((p) => {
    const r = Math.hypot(p[0] - c[0], p[1] - c[1], p[2] - c[2]);
    sum += r;
    return r;
  });
  const r = sum / radii.length;
  if (r < 1e-6) return null;
  for (const ri of radii) if (Math.abs(ri - r) > 0.02 * r) return null; // not a full circle
  return r;
}

type Vec3 = [number, number, number];

/** A circle entity's radius, evaluated against the variable scope when it's
 *  expression-driven (`r: "dia/2"`) — the stored `.r` is a stale literal after a
 *  variable changes, since only the regen re-evaluates it, not this raw doc. */
function circleRadius(e: Extract<SketchEntity, { type: "circle" }>, scope: Scope): number {
  const expr = e.exprs?.r;
  if (!expr) return e.r;
  try {
    return evaluateExpression(expr, scope);
  } catch {
    return e.r;
  }
}

/** The radius of a sketch region bounded by exactly one circle (a disc), else
 *  null — the shared test behind a circular sketch face and a circular extrude. */
function circleRadiusOfRegion(region: SketchRegion, entities: SketchEntity[], scope: Scope): number | null {
  if (region.holes?.length || region.entityIds.length !== 1) return null;
  const e = entities.find((x) => x.id === region.entityIds[0]);
  return e?.type === "circle" ? circleRadius(e, scope) : null;
}

/** The true radius of a faceted circular face, traced from the extrude that made
 *  it back to its source sketch circle. An extruded circle is a POLYGONAL prism
 *  (the kernel can't boolean a real cylinder), so the radius is nowhere in the
 *  mesh — but a face named "{extrudeId}/start|end|side{n}" belongs to that
 *  extrude, and if its profile was a lone circle, every one of its faces (caps +
 *  wall facets) shares that circle's radius. Re-derived from the live document on
 *  every regen, so it tracks edits to the circle, its driving variable, or any
 *  earlier timeline feature; a downstream op that renames/splits the face drops
 *  the "{extrudeId}/…" prefix, and the diameter correctly disappears. */
function extrudedCircleRadius(doc: Document, faceName: string | undefined, scope: Scope): number | null {
  if (!faceName) return null;
  const feat = doc.features.find((f) => f.id === faceName.split("/")[0]);
  // A primitive cylinder is now a faceted prism too (so it can boolean), so its
  // faces carry no analytic radius — read it straight off the feature's param.
  if (feat?.type === "primitive" && feat.kind === "cylinder") {
    const r = evaluateExpression(feat.params.radius ?? "", scope);
    return Number.isFinite(r) && r > 0 ? r : null;
  }
  if (feat?.type !== "extrude") return null;
  // With several profiles in one extrude, the face name says which one made it
  // (`<featureId>/p<n>/…`); a lone profile keeps the bare feature id as prefix.
  const seg = /^p(\d+)$/.exec(faceName.split("/")[1] ?? "");
  const profile = feat.profiles[seg ? Number(seg[1]) : 0];
  if (profile?.kind !== "sketchRegion") return null;
  const sk = doc.features.find((f) => f.id === profile.sketchId);
  if (sk?.type !== "sketch") return null;
  const region = detectSketchRegions(sk.entities).find((r) => r.id === profile.regionId);
  return region ? circleRadiusOfRegion(region, sk.entities, scope) : null;
}

/** Measurements for `selection`, or null when there's nothing to say. `doc`
 *  is the part document (null in an assembly, whose picks are faces, edges
 *  and vertices of its placed meshes, `featureId` the instance id). */
/** The radius of a faceted round face, from its mesh alone: a round wall's
 *  fitted cylinder; a flat face whose outline is one circle (an extruded
 *  circle's cap, a fan of triangles about its centre); or a flat ring, two
 *  concentric circles (a tube's end). Null otherwise. */
function facetedRadius(faces: MeshedFaces, faceId: number): { r: number } | { outer: number; inner: number } | null {
  const shape = faceShape(faces, faceId);
  if (shape?.kind === "cylinder") return { r: shape.radius };
  if (shape?.kind !== "plane") return null;
  // The whole logical face: a revolve's flat end is a ring of sector faces in
  // one cluster, each too narrow to show its circles alone.
  const ids = new Set(faceClusterIds(faces, faceId));
  const groups = (faces.faceGroups ?? []).filter((fg) => ids.has(fg.faceId));
  if (!groups.length) return null;
  const { triangles, vertices } = faces;
  // The outline's corners only: the ends of edges used by one triangle of the
  // face. An edge inside it (between two of its triangles, or two of a
  // cluster's sector faces) is used twice, so a fan's hub and the points a
  // mesher adds inside a large flat face drop out. Integer keys merge
  // coordinates the way toFixed wouldn't (-0.0000 against 0.0000).
  const key = (i: number) =>
    `${Math.round(vertices[i] * 1e4)},${Math.round(vertices[i + 1] * 1e4)},${Math.round(vertices[i + 2] * 1e4)}`;
  const uses = new Map<string, { n: number; a: number; b: number }>();
  for (const g of groups)
    for (let k = g.start; k + 2 < g.start + g.count; k += 3)
      for (const [x, y] of [
        [k, k + 1],
        [k + 1, k + 2],
        [k + 2, k],
      ]) {
        const a = triangles[x] * 3,
          b = triangles[y] * 3;
        const ka = key(a),
          kb = key(b);
        const e = ka < kb ? `${ka}|${kb}` : `${kb}|${ka}`;
        const cur = uses.get(e);
        if (cur) cur.n++;
        else uses.set(e, { n: 1, a, b });
      }
  const seen = new Map<string, Vec3>();
  for (const { n, a, b } of uses.values())
    if (n === 1) for (const i of [a, b]) seen.set(key(i), [vertices[i], vertices[i + 1], vertices[i + 2]]);
  const pts = [...seen.values()];
  if (pts.length < 12) return null; // too few corners to call it a circle
  // The centre by a least-squares circle fit in the face's plane, not a mean:
  // a corner the dedupe missed (a seam's float32 twin) or uneven sampling
  // would pull a mean off, but a point on the circle can't move the fit. A
  // fan's hub at the centre is left out of a second pass.
  const n = shape.normal;
  const u = defaultX(n);
  const v: Vec3 = [n[1] * u[2] - n[2] * u[1], n[2] * u[0] - n[0] * u[2], n[0] * u[1] - n[1] * u[0]];
  const o = pts[0];
  const flat = pts.map((p) => {
    const d: Vec3 = [p[0] - o[0], p[1] - o[1], p[2] - o[2]];
    return [d[0] * u[0] + d[1] * u[1] + d[2] * u[2], d[0] * v[0] + d[1] * v[1] + d[2] * v[2]] as const;
  });
  // Rings first: radii about the outline's bounding-box middle (close to the
  // centre whatever the duplicates), split at the gap between the smallest
  // and largest. A fan's hub, near the middle, belongs to neither.
  const lo = [Infinity, Infinity],
    hi = [-Infinity, -Infinity];
  for (const q of flat)
    for (let j = 0; j < 2; j++) {
      lo[j] = Math.min(lo[j], q[j]);
      hi[j] = Math.max(hi[j], q[j]);
    }
  const mid = [(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2];
  const rough = flat.map((q) => Math.hypot(q[0] - mid[0], q[1] - mid[1]));
  const far = Math.max(...rough);
  if (far < 1e-6) return null;
  const rim = flat.filter((_, i) => rough[i] > 0.05 * far);
  const rimR = rough.filter((x) => x > 0.05 * far);
  const split = (Math.min(...rimR) + Math.max(...rimR)) / 2;
  const two = Math.max(...rimR) - Math.min(...rimR) > 0.05 * far;
  const rings = two ? [rim.filter((_, i) => rimR[i] > split), rim.filter((_, i) => rimR[i] <= split)] : [rim];
  // Each ring fitted on its own: every point on its circle, so a duplicate
  // can't move it. It must hold all the ring's corners, and rings share a centre.
  const fits: { c: [number, number]; r: number }[] = [];
  for (const ring of rings) {
    if (ring.length < 12) return null;
    const c = circleCentre(ring);
    if (!c) return null;
    const rs = ring.map((q) => Math.hypot(q[0] - c[0], q[1] - c[1]));
    const r = rs.reduce((a, b) => a + b, 0) / rs.length;
    if (!rs.every((x) => Math.abs(x - r) < 1e-3 * r)) return null;
    fits.push({ c, r });
  }
  if (fits.length === 1) return { r: fits[0].r };
  const [outer, inner] = fits;
  return Math.hypot(outer.c[0] - inner.c[0], outer.c[1] - inner.c[1]) < 1e-3 * outer.r
    ? { outer: outer.r, inner: inner.r }
    : null;
}

/** The centre of the circle through 2-D points, by an algebraic least-squares
 *  fit (x² + y² + Dx + Ey + F = 0); null for a degenerate set. Concentric rings
 *  fitted together share it. */
function circleCentre(pts: readonly (readonly [number, number])[]): [number, number] | null {
  // Normal equations for [D, E, F].
  const m = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ];
  const b = [0, 0, 0];
  for (const [x, y] of pts) {
    const row = [x, y, 1];
    const rhs = -(x * x + y * y);
    for (let i = 0; i < 3; i++) {
      b[i] += row[i] * rhs;
      for (let j = 0; j < 3; j++) m[i][j] += row[i] * row[j];
    }
  }
  const det = (a: number[][]) =>
    a[0][0] * (a[1][1] * a[2][2] - a[1][2] * a[2][1]) -
    a[0][1] * (a[1][0] * a[2][2] - a[1][2] * a[2][0]) +
    a[0][2] * (a[1][0] * a[2][1] - a[1][1] * a[2][0]);
  const d = det(m);
  if (Math.abs(d) < 1e-12) return null;
  const col = (k: number) => m.map((r, i) => r.map((x, j) => (j === k ? b[i] : x)));
  // Cramer's rule for D and E; the centre is (−D/2, −E/2).
  return [-det(col(0)) / d / 2, -det(col(1)) / d / 2];
}

export function measureSelection(
  selection: Selection[],
  doc: Document | null,
  meshes: FeatureMesh[],
  scope: Scope = {},
): MeasureInfo | null {
  if (selection.length === 0) return null;
  if (selection.length > 1) return measureMany(selection, meshes);
  return measureOne(selection[0], doc, meshes, scope);
}

/** Aggregate measurement for a multi-element selection: two vertices, edges
 *  or faces measure against each other (measurePair.ts); more, their count and
 *  the faces' total area. */
function measureMany(selection: Selection[], meshes: FeatureMesh[]): MeasureInfo {
  const solid = (s: Selection) => s.kind === "vertex" || s.kind === "edge" || s.kind === "face";
  if (selection.length === 2 && selection.every(solid)) {
    const pair = measurePair(selection[0], selection[1], meshes);
    if (pair) return pair;
  }
  let area = 0;
  for (const s of selection) {
    if (s.kind === "face") {
      const m = meshes.find((x) => x.id === s.featureId);
      if (m) area += faceArea(m.mesh.faces, s.faceId);
    }
  }
  const rows = [{ label: "Selected", value: String(selection.length) }];
  if (area > 0) rows.push({ label: "Total area", value: fmt(area) });
  return { title: "Selection", rows };
}

function measureOne(
  selection: Selection,
  doc: Document | null,
  meshes: FeatureMesh[],
  scope: Scope,
): MeasureInfo | null {
  if (selection.kind === "sketchEntity") {
    if (!doc) return null;
    const sk = doc.features.find((f) => f.id === selection.sketchId);
    if (sk?.type !== "sketch") return null;
    const e = sk.entities.find((x) => x.id === selection.entityId);
    if (!e) return null;
    if (e.type === "line") {
      return { title: "Line", rows: [{ label: "Length", value: fmt(Math.hypot(e.b[0] - e.a[0], e.b[1] - e.a[1])) }] };
    }
    if (e.type === "circle") {
      return { title: "Circle", rows: [{ label: "Diameter", value: fmt(2 * circleRadius(e, scope)) }] };
    }
    if (e.type === "arc") {
      return {
        title: "Arc",
        rows: [
          { label: "Radius", value: fmt(e.r) },
          { label: "Arc length", value: fmt(e.r * Math.abs(e.end - e.start)) },
        ],
      };
    }
    if (e.type === "spline") {
      let len = 0;
      for (let i = 0; i + 1 < e.points.length; i++) {
        len += Math.hypot(e.points[i + 1][0] - e.points[i][0], e.points[i + 1][1] - e.points[i][1]);
      }
      return {
        title: "Spline",
        rows: [
          { label: "Points", value: String(e.points.length) },
          { label: "Chord length", value: fmt(len) },
        ],
      };
    }
    return null;
  }

  if (selection.kind === "sketchFace") {
    if (!doc) return null;
    const sk = doc.features.find((f) => f.id === selection.sketchId);
    if (sk?.type !== "sketch") return null;
    const region = detectSketchRegions(sk.entities).find((r) => r.id === selection.regionId);
    if (!region) return null;
    const rows = [{ label: "Area", value: fmt(region.area) }];
    // A region bounded by a single circle is a disc → show its diameter too.
    const r = circleRadiusOfRegion(region, sk.entities, scope);
    if (r !== null) rows.push({ label: "Diameter", value: fmt(2 * r) });
    return { title: "Sketch face", rows };
  }

  if (selection.kind === "sketchPoint") {
    return {
      title: "Point",
      rows: [
        { label: "X", value: fmt(selection.point[0]) },
        { label: "Y", value: fmt(selection.point[1]) },
      ],
    };
  }

  if (selection.kind === "vertex") {
    return {
      title: "Vertex",
      rows: [
        { label: "X", value: fmt(selection.point[0]) },
        { label: "Y", value: fmt(selection.point[1]) },
        { label: "Z", value: fmt(selection.point[2]) },
      ],
    };
  }

  if (selection.kind === "face") {
    const m = meshes.find((x) => x.id === selection.featureId);
    if (!m) return null;
    // Sum over the whole logical face (a cylinder's facet cluster), not one slice.
    const clusterArea = faceClusterIds(m.mesh.faces, selection.faceId).reduce(
      (sum, id) => sum + faceArea(m.mesh.faces, id),
      0,
    );
    const rows = [{ label: "Area", value: fmt(clusterArea) }];
    const group = m.mesh.faces.faceGroups?.find((g) => g.faceId === selection.faceId);
    // Diameter, for the faces the kernel could describe analytically (see FaceSurface).
    const s = group?.surface;
    if (s?.kind === "cylinder" || s?.kind === "disc") {
      rows.push({ label: "Diameter", value: fmt(2 * s.radius) });
    } else if (s?.kind === "annulus") {
      rows.push({ label: "Outer diameter", value: fmt(2 * s.radius) });
      rows.push({ label: "Inner diameter", value: fmt(2 * s.innerRadius) });
    } else {
      // No analytic surface (a faceted extruded circle): trace back to the
      // source sketch circle when the document is at hand, else fit the circle
      // its facets' corners lie on — exact, since they lie on the true circle.
      const traced = doc && extrudedCircleRadius(doc, group?.name, scope);
      const fit = traced ? { r: traced } : facetedRadius(m.mesh.faces, selection.faceId);
      if (fit && "r" in fit) rows.push({ label: "Diameter", value: fmt(2 * fit.r) });
      else if (fit) {
        rows.push({ label: "Outer diameter", value: fmt(2 * fit.outer) });
        rows.push({ label: "Inner diameter", value: fmt(2 * fit.inner) });
      }
    }
    return { title: "Face", rows };
  }

  if (selection.kind === "edge") {
    const m = meshes.find((x) => x.id === selection.featureId);
    if (!m) return null;
    // Sum over the whole logical edge (a faceted circle's chords), not one chord.
    const ids = edgeChainIds(m.mesh.edges, selection.edgeId);
    const length = ids.reduce((sum, id) => sum + edgeLength(m.mesh.edges, id), 0);
    const radius = edgeChainRadius(m.mesh.edges, ids);
    const rows =
      radius !== null
        ? [
            { label: "Diameter", value: fmt(2 * radius) },
            { label: "Circumference", value: fmt(length) },
          ]
        : [{ label: "Length", value: fmt(length) }];
    return { title: radius !== null ? "Circle" : "Edge", rows };
  }

  return null;
}
