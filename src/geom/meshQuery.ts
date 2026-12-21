// Pure queries and rigid motions over a tessellated body — centroid, normal,
// persistent name, midpoint, fingerprint, bounding-box centre, and the mapped
// mesh a ghost preview is drawn from. Split out of App.tsx so the pick →
// feature-reference logic that needs them (dressUpTarget.ts, extrudeProfiles.ts)
// can live in the document layer and be unit-tested without React.

import { edgeNamed } from "./namedIn";
import type { LegacyNames } from "../kernel/legacyNames";
import type { MeshedEdges, MeshedFaces, ShapeMeshPayload } from "../kernel/types";

/** Average position of a tessellated body face — the centroid fallback used to
 *  re-find a face that has no persistent name yet. */
export function faceCentroid(faces: MeshedFaces, faceId: number): [number, number, number] | null {
  const g = faces.faceGroups?.find((fg) => fg.faceId === faceId);
  if (!g) return null;
  const { triangles, vertices } = faces;
  let sx = 0,
    sy = 0,
    sz = 0,
    n = 0;
  for (let k = g.start; k < g.start + g.count; k++) {
    const vi = triangles[k] * 3;
    sx += vertices[vi];
    sy += vertices[vi + 1];
    sz += vertices[vi + 2];
    n++;
  }
  return n ? [sx / n, sy / n, sz / n] : null;
}

/** A tessellated face's plane, from its triangles themselves: the
 *  area-weighted unit normal, and whether every triangle faces that way
 *  (within ~0.8°). Never from the per-vertex normals: those are smoothed for
 *  SHADING, so a flat cap whose rim meets a wall at a shallow angle (a worm's
 *  end, where the thread flanks run in at ~20°) has them blended toward the
 *  wall, and would read as curved and tilted. */
export function facePlane(
  faces: MeshedFaces,
  faceId: number,
): { normal: [number, number, number]; flat: boolean } | null {
  const g = faces.faceGroups?.find((fg) => fg.faceId === faceId);
  if (!g) return null;
  const { triangles, vertices: v } = faces;
  const tris: [number, number, number, number][] = [];
  let sx = 0,
    sy = 0,
    sz = 0;
  for (let k = g.start; k + 2 < g.start + g.count; k += 3) {
    const a = triangles[k] * 3,
      b = triangles[k + 1] * 3,
      c = triangles[k + 2] * 3;
    const ux = v[b] - v[a],
      uy = v[b + 1] - v[a + 1],
      uz = v[b + 2] - v[a + 2];
    const wx = v[c] - v[a],
      wy = v[c + 1] - v[a + 1],
      wz = v[c + 2] - v[a + 2];
    // The cross product's length is twice the area: summing it weights by area.
    const nx = uy * wz - uz * wy,
      ny = uz * wx - ux * wz,
      nz = ux * wy - uy * wx;
    const l = Math.hypot(nx, ny, nz);
    if (l < 1e-12) continue;
    sx += nx;
    sy += ny;
    sz += nz;
    tris.push([nx / l, ny / l, nz / l, l]);
  }
  const L = Math.hypot(sx, sy, sz);
  if (L < 1e-12) return null;
  const normal: [number, number, number] = [sx / L, sy / L, sz / L];
  // Sliver triangles (a fan into a sharp corner) carry noisy normals; only
  // ones with real area have a say in flatness.
  const big = Math.max(...tris.map((t) => t[3])) * 1e-6;
  let flat = tris.every((t) => t[3] < big || t[0] * normal[0] + t[1] * normal[1] + t[2] * normal[2] > 0.9999);
  if (!flat) {
    // Or every vertex within 0.05 mm of the plane: a big face meshed with a
    // few slightly bent facets is still flat to sketch on.
    const a0 = triangles[g.start] * 3;
    flat = true;
    for (let k = g.start; flat && k < g.start + g.count; k++) {
      const i = triangles[k] * 3;
      const d = (v[i] - v[a0]) * normal[0] + (v[i + 1] - v[a0 + 1]) * normal[1] + (v[i + 2] - v[a0 + 2]) * normal[2];
      flat = Math.abs(d) <= 0.05;
    }
  }
  return { normal, flat };
}

/** Unit normal of a tessellated body face, or null if the face is non-planar
 *  (a cylinder side, a fillet): see facePlane. Used to sketch on, mirror about
 *  or measure from a picked planar face. */
export function faceNormal(faces: MeshedFaces, faceId: number): [number, number, number] | null {
  const p = facePlane(faces, faceId);
  return p?.flat ? p.normal : null;
}

/** The persistent topological name of a tessellated face (if it has one). */
export function faceNameOf(faces: MeshedFaces, faceId: number): string | undefined {
  return faces.faceGroups?.find((fg) => fg.faceId === faceId)?.name;
}

/** The persistent topological name of a tessellated edge (if it has one). */
export function edgeNameOf(edges: MeshedEdges, edgeId: number): string | undefined {
  return edges.edgeGroups?.find((eg) => eg.edgeId === edgeId)?.name;
}

/** Midpoint of a tessellated edge (world space) — anchors the dress-up dialog. */
export function edgeMidpoint(edges: MeshedEdges, edgeId: number): [number, number, number] | null {
  const g = edges.edgeGroups?.find((eg) => eg.edgeId === edgeId);
  if (!g) return null;
  const { lines } = edges;
  let sx = 0,
    sy = 0,
    sz = 0,
    n = 0;
  for (let v = g.start; v < g.start + g.count; v++) {
    sx += lines[v * 3];
    sy += lines[v * 3 + 1];
    sz += lines[v * 3 + 2];
    n++;
  }
  return n ? [sx / n, sy / n, sz / n] : null;
}

/** Geometric fingerprint of a tessellated edge, stored with a dress-up so the
 *  kernel can re-match the edge if an upstream edit renames it. `mid` is the
 *  polyline's bounding-box centre (matches the kernel's edge-bbox centre — and
 *  is robust for closed edges, where an endpoint average lands on the seam);
 *  `length` is the polyline arc length. */
export function edgeFingerprint(
  edges: MeshedEdges,
  edgeId: number,
): { mid: [number, number, number]; length: number } | null {
  const g = edges.edgeGroups?.find((eg) => eg.edgeId === edgeId);
  if (!g || g.count === 0) return null;
  const { lines } = edges;
  let minX = Infinity,
    minY = Infinity,
    minZ = Infinity;
  let maxX = -Infinity,
    maxY = -Infinity,
    maxZ = -Infinity;
  let length = 0;
  for (let v = g.start; v < g.start + g.count; v++) {
    const x = lines[v * 3],
      y = lines[v * 3 + 1],
      z = lines[v * 3 + 2];
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    minZ = Math.min(minZ, z);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
    maxZ = Math.max(maxZ, z);
    if (v > g.start) {
      length += Math.hypot(x - lines[(v - 1) * 3], y - lines[(v - 1) * 3 + 1], z - lines[(v - 1) * 3 + 2]);
    }
  }
  return { mid: [(minX + maxX) / 2, (minY + maxY) / 2, (minZ + maxZ) / 2], length };
}

/** The edgeId carrying a persistent edge name, or undefined if no edge does.
 *  Names outlive ids across a rebuild, so a stored reference resolves by name
 *  first and only falls back to the id it was picked with. */
export function edgeIdByName(edges: MeshedEdges, name: string, retired?: LegacyNames): number | undefined {
  return edgeNamed({ edges, retired }, name)?.edgeId;
}

/** The world line a STRAIGHT tessellated edge lies on: a point on it and a unit
 *  direction. Null for a missing, degenerate or curved edge — a circle or spline
 *  has no single direction, so it can't be an axis. Straightness is measured
 *  against the chord rather than assumed from the vertex count: a line meshes to
 *  two points today, but an edge that merely LOOKS straight at this tessellation
 *  must not pass as one. */
export function edgeLine(
  edges: MeshedEdges,
  edgeId: number,
): { origin: [number, number, number]; dir: [number, number, number] } | null {
  const g = edges.edgeGroups?.find((eg) => eg.edgeId === edgeId);
  if (!g || g.count < 2) return null;
  const { lines } = edges;
  const at = (v: number): [number, number, number] => [lines[v * 3], lines[v * 3 + 1], lines[v * 3 + 2]];
  const a = at(g.start);
  const b = at(g.start + g.count - 1);
  const d: [number, number, number] = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
  const len = Math.hypot(d[0], d[1], d[2]);
  if (len < 1e-9) return null; // closed (a full circle) or degenerate
  const dir: [number, number, number] = [d[0] / len, d[1] / len, d[2] / len];
  for (let v = g.start + 1; v < g.start + g.count - 1; v++) {
    const p = at(v);
    const w: [number, number, number] = [p[0] - a[0], p[1] - a[1], p[2] - a[2]];
    const along = w[0] * dir[0] + w[1] * dir[1] + w[2] * dir[2];
    const off = Math.hypot(w[0] - along * dir[0], w[1] - along * dir[1], w[2] - along * dir[2]);
    if (off > 1e-6 * len + 1e-9) return null; // bows away from the chord: curved
  }
  return { origin: a, dir };
}

/** Bounding-box centre of a tessellated body — the default rotation pivot for a
 *  Transform (intuitive: the body spins about its own middle). */
export function bodyCenter(faces: MeshedFaces): [number, number, number] {
  const { vertices } = faces;
  if (vertices.length === 0) return [0, 0, 0];
  let minX = Infinity,
    minY = Infinity,
    minZ = Infinity;
  let maxX = -Infinity,
    maxY = -Infinity,
    maxZ = -Infinity;
  for (let i = 0; i < vertices.length; i += 3) {
    const x = vertices[i],
      y = vertices[i + 1],
      z = vertices[i + 2];
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  return [(minX + maxX) / 2, (minY + maxY) / 2, (minZ + maxZ) / 2];
}

/** Apply a rigid motion to a tessellated mesh payload for a dialog's ghost
 *  preview — no kernel round trip: positions map through `mapPt`, normals
 *  through `mapVec` (identity for a pure translation). Face/edge groups are
 *  dropped (ghosts are never picked).
 *
 *  `flipWinding` is for a REFLECTION, which reverses orientation: the mapped
 *  normals come out correct, but the triangle winding they were paired with does
 *  not, and the ghost material is double-sided — so the shader would take the
 *  now-backfacing triangles and flip those correct normals back, lighting the
 *  mirrored body inside-out. Reversing each triangle restores the pairing. */
export function transformMeshPayload(
  mesh: ShapeMeshPayload,
  mapPt: (p: [number, number, number]) => [number, number, number],
  mapVec: (v: [number, number, number]) => [number, number, number],
  flipWinding = false,
): ShapeMeshPayload {
  const mapFlat = (src: ArrayLike<number>, fn: (p: [number, number, number]) => [number, number, number]) => {
    const out = new Array<number>(src.length);
    for (let i = 0; i < src.length; i += 3) {
      const [x, y, z] = fn([src[i], src[i + 1], src[i + 2]]);
      out[i] = x;
      out[i + 1] = y;
      out[i + 2] = z;
    }
    return out;
  };
  const triangles = flipWinding ? reverseWinding(mesh.faces.triangles) : mesh.faces.triangles;
  return {
    name: mesh.name,
    faces: {
      vertices: mapFlat(mesh.faces.vertices, mapPt),
      triangles,
      ...(mesh.faces.normals ? { normals: mapFlat(mesh.faces.normals, mapVec) } : {}),
    },
    edges: { lines: mapFlat(mesh.edges.lines, mapPt) },
  };
}

/** Swap two corners of every triangle, reversing its facing. */
export function reverseWinding(triangles: ArrayLike<number>): number[] {
  const out = new Array<number>(triangles.length);
  for (let i = 0; i + 2 < triangles.length; i += 3) {
    out[i] = triangles[i];
    out[i + 1] = triangles[i + 2];
    out[i + 2] = triangles[i + 1];
  }
  return out;
}

/** Point/vector mappers for a reflection in the plane through `origin` with unit
 *  normal `n`. Orientation-reversing — see transformMeshPayload's flipWinding. */
export function reflectionMappers(origin: [number, number, number], n: [number, number, number]) {
  const mapVec = (v: [number, number, number]): [number, number, number] => {
    const d = 2 * (v[0] * n[0] + v[1] * n[1] + v[2] * n[2]);
    return [v[0] - d * n[0], v[1] - d * n[1], v[2] - d * n[2]];
  };
  const mapPt = (p: [number, number, number]): [number, number, number] => {
    const r = mapVec([p[0] - origin[0], p[1] - origin[1], p[2] - origin[2]]);
    return [r[0] + origin[0], r[1] + origin[1], r[2] + origin[2]];
  };
  return { mapPt, mapVec };
}

/** Point/vector mappers for a rotation of `angle` radians about the axis line
 *  through `origin` along (unit) `dir` — Rodrigues' formula. */
export function rotationMappers(origin: [number, number, number], dir: [number, number, number], angle: number) {
  const [ux, uy, uz] = dir;
  const cos = Math.cos(angle),
    sin = Math.sin(angle);
  const mapVec = (v: [number, number, number]): [number, number, number] => {
    const [x, y, z] = v;
    const dot = ux * x + uy * y + uz * z;
    const cx = uy * z - uz * y,
      cy = uz * x - ux * z,
      cz = ux * y - uy * x;
    return [
      x * cos + cx * sin + ux * dot * (1 - cos),
      y * cos + cy * sin + uy * dot * (1 - cos),
      z * cos + cz * sin + uz * dot * (1 - cos),
    ];
  };
  const mapPt = (p: [number, number, number]): [number, number, number] => {
    const r = mapVec([p[0] - origin[0], p[1] - origin[1], p[2] - origin[2]]);
    return [r[0] + origin[0], r[1] + origin[1], r[2] + origin[2]];
  };
  return { mapPt, mapVec };
}
