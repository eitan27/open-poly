// replicad 1.x lists a shape's faces, edges and wires by comparing each one it
// meets with every one before it, in JavaScript. That is quadratic: on a part
// with a few hundred facets it took longer than all of OCCT's own work (10 s of
// a 16 s build). This replaces those three getters with the same walk, in the
// same order, that looks each one up by its hash and only compares
// (TopoDS_Shape::IsSame) those whose hashes match.
import { Edge, Face, HASH_CODE_MAX, Shape, Wire, getOC } from "replicad";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Kind = "Face" | "Edge" | "Wire";

function listTopo<T>(shape: any, kind: Kind, wrap: new (raw: any) => T): T[] {
  const oc = getOC() as any;
  const kinds = oc.TopAbs_ShapeEnum;
  const explorer = new oc.TopExp_Explorer(shape, kinds[`TopAbs_${kind.toUpperCase()}`], kinds.TopAbs_SHAPE);
  const seen = new Map<number, any[]>();
  const out: T[] = [];
  try {
    for (; explorer.More(); explorer.Next()) {
      const item = explorer.Current();
      const hash = oc.ReplicadShapeHasher.HashCode(item, HASH_CODE_MAX) as number;
      const same = seen.get(hash);
      if (same?.some((s) => s.IsSame(item))) {
        item.delete();
        continue;
      }
      const raw = oc.TopoDS[kind](item);
      item.delete();
      if (same) same.push(raw);
      else seen.set(hash, [raw]);
      out.push(new wrap(raw));
    }
  } finally {
    explorer.delete();
  }
  return out;
}

/** Install the getters (once, when the engine has loaded). */
export function installFastTopology(): void {
  const define = (name: "faces" | "edges" | "wires", kind: Kind, wrap: new (raw: any) => unknown) =>
    Object.defineProperty((Shape as any).prototype, name, {
      configurable: true,
      get(this: { wrapped: any }) {
        return listTopo(this.wrapped, kind, wrap);
      },
    });
  define("faces", "Face", Face as any);
  define("edges", "Edge", Edge as any);
  define("wires", "Wire", Wire as any);
}
