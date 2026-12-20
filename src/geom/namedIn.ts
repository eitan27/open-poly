// Looking a stored face or edge name up on a part's mesh.
//
// A name saved when round walls were 96 strips is read as the one face it is
// now: the mesh carries the rules it was built with (kernel/legacyNames).
import type { MeshedEdges, MeshedFaces } from "../kernel/types";
import { currentName, type LegacyNames } from "../kernel/legacyNames";

interface NamedMesh {
  faces: MeshedFaces;
  edges: MeshedEdges;
  retired?: LegacyNames;
}

export const nameToday = (retired: LegacyNames | undefined, name: string): string =>
  retired ? currentName(retired, name).name : name;

export function faceNamed(mesh: Pick<NamedMesh, "faces" | "retired">, name: string) {
  const now = nameToday(mesh.retired, name);
  return mesh.faces.faceGroups?.find((g) => g.name === now);
}

export function edgeNamed(mesh: Pick<NamedMesh, "edges" | "retired">, name: string) {
  const now = nameToday(mesh.retired, name);
  return mesh.edges.edgeGroups?.find((g) => g.name === now);
}

/** Stored references as they are called today, each once: the 96 chords of a
 *  rim come back as one edge, and a line between two strips as nothing. A
 *  reference whose name changed loses its fingerprint, which was a strip's. */
export function refsToday<R extends { name: string }>(
  retired: LegacyNames | undefined,
  names: readonly string[],
  refs: readonly R[] | undefined,
): { names: string[]; refs: (R | { name: string })[] } {
  const out = new Map<string, R | { name: string }>();
  names.forEach((name, i) => {
    const now = currentName(retired ?? {}, name);
    if (now.seam || out.has(now.name)) return;
    out.set(now.name, now.converted ? { name: now.name } : (refs?.[i] ?? { name }));
  });
  return { names: [...out.keys()], refs: [...out.values()] };
}
