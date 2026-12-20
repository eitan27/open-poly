// Closing a mesh along hair-thin faces.
//
// Where two round walls all but coincide, a boolean leaves flat crescents a few
// microns wide between them. The mesher can't do those justice: their two sides
// are closer together than the chords they are drawn with, so it divides the sides
// again and again, differently from the faces next door, or gives up, or fills the
// disc the crescent runs round. What shows is nothing; what an STL gets is a crack.
//
// So such a face isn't meshed at all. Left out, it leaves a hole whose outline is
// made of its neighbours' own points, and that hole is closed with a strip between
// its two long sides. It matches the neighbours because it is made of them. A
// thin ring leaves two holes, one inside the other, and the strip joins them.

type V3 = [number, number, number];

export interface SliverMesh {
  vertices: number[];
  triangles: number[];
  normals: number[] | null;
  faceGroups: { start: number; count: number; faceId: number }[];
}

export interface Sliver {
  faceId: number;
  /** Each of its outlines: the corners (the tips of a crescent are among them)
   *  and some points between, to know the outline by. */
  outlines: { corners: V3[]; between: V3[] }[];
  /** Its outward normal. */
  normal: V3;
}

/** Points nearer than this (mm) are one point. */
const WELD = 1e-4;
/** How far (mm) a hole's chords may pass from the outline they stand for. */
const NEAR = 0.1;
/** The widest (mm) a strip may be on average. Wider, it isn't a sliver's hole. */
const WIDEST = 0.1;

const gap = (a: V3, b: V3) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

const triangleArea = (a: V3, b: V3, c: V3) => {
  const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
  const v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
  return Math.hypot(u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]) / 2;
};

/** One number per distinct place among the vertices. */
function weld(vertices: number[]): number[] {
  const ids = new Map<string, number>();
  const out: number[] = [];
  for (let i = 0; i < vertices.length; i += 3) {
    const key = `${Math.round(vertices[i] / WELD)},${Math.round(vertices[i + 1] / WELD)},${Math.round(vertices[i + 2] / WELD)}`;
    let id = ids.get(key);
    if (id === undefined) ids.set(key, (id = i / 3));
    out.push(id);
  }
  return out;
}

/** The sides of triangles with no triangle against them, as [from, to]. */
function openSides(triangles: number[], at: number[], skip?: (k: number) => boolean): [number, number][] {
  const n = at.length;
  const net = new Map<number, number>();
  for (let k = 0; k < triangles.length; k += 3) {
    if (skip?.(k)) continue;
    const t = [at[triangles[k]], at[triangles[k + 1]], at[triangles[k + 2]]];
    if (t[0] === t[1] || t[1] === t[2] || t[0] === t[2]) continue;
    for (let j = 0; j < 3; j++) {
      const [a, b] = [t[j], t[(j + 1) % 3]];
      const key = a < b ? a * n + b : b * n + a;
      net.set(key, (net.get(key) ?? 0) + (a < b ? 1 : -1));
    }
  }
  const out: [number, number][] = [];
  for (const [key, c] of net) {
    const [a, b] = [Math.floor(key / n), key % n];
    for (let i = 0; i < Math.abs(c); i++) out.push(c > 0 ? [a, b] : [b, a]);
  }
  return out;
}

/** How many triangle sides in a mesh have nothing against them (0: watertight). */
export const openSideCount = (mesh: Pick<SliverMesh, "vertices" | "triangles">): number =>
  openSides(mesh.triangles, weld(mesh.vertices)).length;

/** The closed outlines of a mesh's holes, each run the way a triangle filling it
 *  would. Where outlines touch at a point they come apart there. */
function holeOutlines(open: [number, number][]): number[][] {
  const next = new Map<number, number[]>();
  for (const [a, b] of open) next.set(b, [...(next.get(b) ?? []), a]);
  const loops: number[][] = [];
  for (const start of [...next.keys()]) {
    while (next.get(start)?.length) {
      const path = [start];
      const seen = new Map([[start, 0]]);
      for (;;) {
        const to = next.get(path[path.length - 1])?.pop();
        if (to === undefined) break; // a crack that doesn't close: not ours to fill
        const back = seen.get(to);
        if (back === undefined) {
          seen.set(to, path.length);
          path.push(to);
          continue;
        }
        const loop = path.splice(back + 1);
        loop.unshift(to);
        for (const v of loop) if (v !== to) seen.delete(v);
        if (loop.length > 2) loops.push(loop);
        if (path.length === 1 && !next.get(start)?.length) break;
      }
    }
  }
  return loops;
}

/** How far a point is from a closed outline. */
function offOutline(p: V3, outline: V3[]): number {
  let near = Infinity;
  for (let i = 0; i < outline.length; i++) {
    const a = outline[i];
    const b = outline[(i + 1) % outline.length];
    const ab = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    const ap = [p[0] - a[0], p[1] - a[1], p[2] - a[2]];
    const len2 = ab[0] * ab[0] + ab[1] * ab[1] + ab[2] * ab[2] || 1;
    const s = Math.max(0, Math.min(1, (ap[0] * ab[0] + ap[1] * ab[1] + ap[2] * ab[2]) / len2));
    near = Math.min(near, Math.hypot(ap[0] - s * ab[0], ap[1] - s * ab[1], ap[2] - s * ab[2]));
  }
  return near;
}

const nearest = (p: V3, points: V3[]) =>
  points.reduce((best, q, i) => (gap(p, q) < gap(p, points[best]) ? i : best), 0);

interface Strip {
  triangles: number[];
  area: number;
}

/** Triangles between two runs of points, always stepping along the side that
 *  makes the shorter crossing. `a` runs the way the triangles do, `b` against. */
function zip(points: V3[], a: number[], b: number[]): Strip {
  const triangles: number[] = [];
  let area = 0;
  for (let x = 0, y = 0; x < a.length - 1 || y < b.length - 1;) {
    const onA =
      y === b.length - 1 ||
      (x < a.length - 1 && gap(points[a[x + 1]], points[b[y]]) <= gap(points[a[x]], points[b[y + 1]]));
    const t = onA ? [a[x], a[x + 1], b[y]] : [a[x], b[y + 1], b[y]];
    if (onA) x++;
    else y++;
    if (t[0] === t[1] || t[1] === t[2] || t[0] === t[2]) continue;
    triangles.push(...t);
    area += triangleArea(points[t[0]], points[t[1]], points[t[2]]);
  }
  return { triangles, area };
}

/** A strip between the two sides of one outline, from corner to corner, for
 *  whichever two corners make it smallest: any other pair has it crossing over
 *  itself. */
function across(outline: V3[], corners: number[]): Strip | null {
  const N = outline.length;
  const side = (from: number, to: number, step: number) => {
    const at = [from];
    for (let i = from; i !== to;) at.push((i = (i + step + N) % N));
    return at;
  };
  let best: Strip | null = null;
  for (const [k, i] of corners.entries()) {
    for (const j of corners.slice(k + 1)) {
      const strip = zip(outline, side(i, j, 1), side(i, j, -1));
      if (!best || strip.area < best.area) best = strip;
    }
  }
  return best;
}

/** A strip between the two outlines of a ring, the second one's points numbered
 *  on from the first's. */
function around(one: V3[], other: V3[]): Strip {
  const [n, m] = [one.length, other.length];
  const from = nearest(one[0], other);
  const a = Array.from({ length: n + 1 }, (_, i) => i % n);
  // The outlines run opposite ways, as a face's outer and inner one do.
  const b = Array.from({ length: m + 1 }, (_, i) => n + ((from - i + 2 * m) % m));
  return zip([...one, ...other], a, b);
}

/** Draw `slivers` as strips made of their neighbours' points, in place. Returns
 *  the faces it drew; none, and the mesh as it was, if that leaves the mesh no
 *  better closed than before. */
export function sealSlivers(mesh: SliverMesh, slivers: Sliver[]): Set<number> {
  if (slivers.length === 0) return new Set();
  const at = weld(mesh.vertices);
  const before = openSides(mesh.triangles, at).length;
  if (before === 0) return new Set();

  const ids = new Set(slivers.map((s) => s.faceId));
  const out = new Uint8Array(mesh.triangles.length / 3);
  for (const g of mesh.faceGroups) {
    if (ids.has(g.faceId)) out.fill(1, g.start / 3, (g.start + g.count) / 3);
  }
  const place = (i: number): V3 => [mesh.vertices[i * 3], mesh.vertices[i * 3 + 1], mesh.vertices[i * 3 + 2]];

  const vertices = [...mesh.vertices];
  const normals = mesh.normals && [...mesh.normals];
  // Whose hole each one is: the sliver with an outline that runs along it.
  const holes = new Map<Sliver, V3[][]>();
  for (const loop of holeOutlines(openSides(mesh.triangles, at, (k) => out[k / 3] === 1))) {
    const hole = loop.map(place);
    let owner: Sliver | null = null;
    let least = NEAR;
    for (const sliver of slivers) {
      for (const { corners, between } of sliver.outlines) {
        let off = 0;
        for (const p of [...corners, ...between]) if (off < least) off = Math.max(off, offOutline(p, hole));
        if (off < least) [owner, least] = [sliver, off];
      }
    }
    if (owner) holes.set(owner, [...(holes.get(owner) ?? []), hole]);
  }
  const drawn = new Map<number, number[]>();
  for (const [sliver, found] of holes) {
    if (found.length !== sliver.outlines.length) continue;
    const points = found.flat();
    let strip: Strip | null = null;
    if (found.length === 2) strip = around(found[0], found[1]);
    else if (found.length === 1) {
      const corners = sliver.outlines[0].corners.map((c) => nearest(c, points));
      strip = across(points, [...new Set(corners)]);
    }
    const length = points.reduce((sum, p, i) => sum + gap(p, points[(i + 1) % points.length]), 0);
    if (!strip || strip.area > (WIDEST * length) / 2) continue;
    const first = vertices.length / 3;
    for (const p of points) {
      vertices.push(...p);
      normals?.push(...sliver.normal);
    }
    drawn.set(
      sliver.faceId,
      strip.triangles.map((i) => i + first),
    );
  }

  const triangles: number[] = [];
  const faceGroups: SliverMesh["faceGroups"] = [];
  const add = (faceId: number, tris: number[]) => {
    faceGroups.push({ start: triangles.length, count: tris.length, faceId });
    for (const i of tris) triangles.push(i);
  };
  for (const g of mesh.faceGroups) {
    // A sliver whose hole wasn't found keeps the triangles it had.
    if (!drawn.has(g.faceId)) add(g.faceId, mesh.triangles.slice(g.start, g.start + g.count));
  }
  for (const [faceId, tris] of drawn) if (tris.length) add(faceId, tris);
  if (openSideCount({ vertices, triangles }) >= before) return new Set();

  mesh.vertices = vertices;
  mesh.triangles = triangles;
  mesh.normals = normals;
  mesh.faceGroups = faceGroups;
  return new Set(drawn.keys());
}
