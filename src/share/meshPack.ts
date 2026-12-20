// The built geometry a share bundle carries, so a viewer shows the model
// without building it (docs/SHARING-PLAN.md): every part's saved meshes, packed
// into one base64 string.
//
// Layout before gzip and base64: a uint32 header length, the header (JSON: the
// meshes with each number array replaced by its place in the data), then the
// arrays. Positions are kept exactly, since measuring reads them; normals only
// shade, so they're rounded to 16 bits. Each array's bytes are grouped by
// significance, and indices stored as differences, which gzip packs far better.
//
// Reading never trusts the contents: a pack that isn't whole reads as none, and
// the viewer builds the parts instead.
import { gunzipSync, gzipSync, strFromU8, strToU8 } from "fflate";
import type { ShapeMeshPayload } from "../kernel/types";

export type BodyMeshes = { id: string; mesh: ShapeMeshPayload }[];

type Kind = "f32" | "n16" | "u32";
interface Slot {
  kind: Kind;
  /** Byte offset in the data, and how many numbers. */
  at: number;
  n: number;
}
type Packed = {
  id: string;
  mesh: Omit<ShapeMeshPayload, "faces" | "edges"> & {
    faces: { vertices: Slot; triangles: Slot; normals?: Slot; faceGroups?: ShapeMeshPayload["faces"]["faceGroups"] };
    edges: { lines: Slot; edgeGroups?: ShapeMeshPayload["edges"]["edgeGroups"] };
  };
}[];

const WIDTH: Record<Kind, number> = { f32: 4, n16: 2, u32: 4 };

/** The bytes of `n` numbers `width` wide, grouped by significance. */
function shuffle(bytes: Uint8Array, width: number): Uint8Array {
  const n = bytes.length / width;
  const out = new Uint8Array(bytes.length);
  for (let w = 0; w < width; w++) for (let i = 0; i < n; i++) out[w * n + i] = bytes[i * width + w];
  return out;
}

function unshuffle(bytes: Uint8Array, width: number): Uint8Array {
  const n = bytes.length / width;
  const out = new Uint8Array(bytes.length);
  for (let w = 0; w < width; w++) for (let i = 0; i < n; i++) out[i * width + w] = bytes[w * n + i];
  return out;
}

function encode(values: ArrayLike<number>, kind: Kind): Uint8Array {
  let a: Float32Array | Int16Array | Uint32Array;
  if (kind === "f32") a = Float32Array.from(values);
  else if (kind === "n16") a = Int16Array.from(values, (v) => Math.round(Math.max(-1, Math.min(1, v)) * 32767));
  else {
    a = new Uint32Array(values.length);
    let prev = 0;
    for (let i = 0; i < values.length; i++) {
      const d = values[i] - prev;
      a[i] = d >= 0 ? d * 2 : -d * 2 - 1;
      prev = values[i];
    }
  }
  return shuffle(new Uint8Array(a.buffer), WIDTH[kind]);
}

function decode(data: Uint8Array, slot: Slot, kind: Kind): Float32Array | Uint32Array {
  const size = slot.n * WIDTH[kind];
  if (slot.kind !== kind || !Number.isInteger(slot.n) || !(slot.at >= 0) || !(slot.at + size <= data.length)) {
    throw new Error("bad mesh data");
  }
  const { buffer } = unshuffle(data.subarray(slot.at, slot.at + size), WIDTH[kind]);
  if (kind === "f32") return new Float32Array(buffer);
  if (kind === "n16") return Float32Array.from(new Int16Array(buffer), (v) => v / 32767);
  const out = new Uint32Array(buffer);
  let prev = 0;
  for (let i = 0; i < out.length; i++) {
    const z = out[i];
    prev += z % 2 ? -(z + 1) / 2 : z / 2;
    out[i] = prev;
  }
  return out;
}

function toBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

export function packMeshes(docs: Record<string, BodyMeshes>): string {
  const chunks: Uint8Array[] = [];
  let at = 0;
  const put = (values: ArrayLike<number>, kind: Kind): Slot => {
    const bytes = encode(values, kind);
    const slot = { kind, at, n: values.length };
    chunks.push(bytes);
    at += bytes.length;
    return slot;
  };
  const header: Record<string, Packed> = {};
  for (const [docId, bodies] of Object.entries(docs)) {
    header[docId] = bodies.map(({ id, mesh }) => ({
      id,
      mesh: {
        ...mesh,
        faces: {
          ...mesh.faces,
          vertices: put(mesh.faces.vertices, "f32"),
          triangles: put(mesh.faces.triangles, "u32"),
          normals: mesh.faces.normals && put(mesh.faces.normals, "n16"),
        },
        edges: { ...mesh.edges, lines: put(mesh.edges.lines, "f32") },
      },
    }));
  }
  const head = strToU8(JSON.stringify(header));
  const all = new Uint8Array(4 + head.length + at);
  new DataView(all.buffer).setUint32(0, head.length, true);
  all.set(head, 4);
  let pos = 4 + head.length;
  for (const c of chunks) {
    all.set(c, pos);
    pos += c.length;
  }
  return toBase64(gzipSync(all, { level: 6 }));
}

/** Runs of a buffer, all inside it. */
const groupsFit = (groups: { start: number; count: number }[] | undefined, n: number) =>
  groups === undefined || groups.every((g) => g.start >= 0 && g.count >= 0 && g.start + g.count <= n);

/** The most a pack may inflate to: well past what mesh data compresses from,
 *  and never past an amount a phone can hold. */
const inflatedLimit = (packedBytes: number) => Math.min(packedBytes * 50, 512 * 1024 * 1024);

/** Each document's meshes, or null if the pack can't be read whole. */
export function unpackMeshes(packed: string): Map<string, BodyMeshes> | null {
  try {
    const gz = Uint8Array.from(atob(packed), (c) => c.charCodeAt(0));
    // A link's pack is anyone's to write. gunzip makes its output the size
    // gzip's last four bytes give and never grows it, so refusing a large one
    // here caps the memory (a size that lies only cuts the data short, and the
    // checks below then refuse it).
    const size = gz.length >= 4 ? new DataView(gz.buffer).getUint32(gz.length - 4, true) : 0;
    if (size > inflatedLimit(gz.length)) return null;
    const all = gunzipSync(gz);
    const headLength = new DataView(all.buffer, all.byteOffset).getUint32(0, true);
    const header = JSON.parse(strFromU8(all.subarray(4, 4 + headLength))) as Record<string, Packed>;
    const data = all.subarray(4 + headLength);
    const out = new Map<string, BodyMeshes>();
    for (const [docId, bodies] of Object.entries(header)) {
      out.set(
        docId,
        bodies.map(({ id, mesh }) => {
          const vertices = decode(data, mesh.faces.vertices, "f32") as Float32Array;
          const triangles = decode(data, mesh.faces.triangles, "u32") as Uint32Array;
          const normals = mesh.faces.normals && (decode(data, mesh.faces.normals, "n16") as Float32Array);
          const lines = decode(data, mesh.edges.lines, "f32") as Float32Array;
          const ok =
            typeof id === "string" &&
            triangles.every((i) => i * 3 + 2 < vertices.length) &&
            (!normals || normals.length === vertices.length) &&
            groupsFit(mesh.faces.faceGroups, triangles.length) &&
            groupsFit(mesh.edges.edgeGroups, lines.length / 3);
          if (!ok) throw new Error("bad mesh data");
          return {
            id,
            mesh: { ...mesh, faces: { ...mesh.faces, vertices, triangles, normals }, edges: { ...mesh.edges, lines } },
          };
        }),
      );
    }
    return out;
  } catch {
    return null;
  }
}
