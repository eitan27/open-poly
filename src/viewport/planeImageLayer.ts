// Draws the planes' background images (document/planeImage.ts): one textured
// quad each, in a group of their own so no picking raycast ever sees them — a
// click on a picture reaches whatever it would have without it.
import * as THREE from "three";
import type { Vec3 } from "../document/planes";

export interface RenderPlaneImage {
  /** The plane it's on: a datum id, a plane feature's id, or "new". */
  planeId: string;
  source: string;
  /** Bottom-left, bottom-right, top-right, top-left, in world space. */
  corners: [Vec3, Vec3, Vec3, Vec3];
  opacity: number;
  mirror: boolean;
  /** Drawn through the model instead of being hidden by it. */
  onTop: boolean;
}

export class PlaneImageLayer {
  readonly group = new THREE.Group();
  /** Decoded once per picture: moving an image re-syncs on every keystroke. */
  private readonly textures = new Map<string, THREE.Texture>();

  sync(images: RenderPlaneImage[]): void {
    this.clear();
    for (const image of images) this.group.add(this.quad(image));
    const used = new Set(images.map((i) => i.source));
    for (const [source, texture] of this.textures) {
      if (used.has(source)) continue;
      texture.dispose();
      this.textures.delete(source);
    }
  }

  private quad({ source, corners, opacity, mirror, onTop }: RenderPlaneImage): THREE.Mesh {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.Float32BufferAttribute(corners.flat(), 3));
    const [l, r] = mirror ? [1, 0] : [0, 1];
    geo.setAttribute("uv", new THREE.Float32BufferAttribute([l, 0, r, 0, r, 1, l, 1], 2));
    geo.setIndex([0, 1, 2, 0, 2, 3]);
    const mesh = new THREE.Mesh(
      geo,
      new THREE.MeshBasicMaterial({
        map: this.texture(source),
        transparent: true,
        opacity,
        side: THREE.DoubleSide,
        depthWrite: false,
        depthTest: !onTop,
        toneMapped: false,
        // Behind whatever shares its plane: a face extruded from a sketch here
        // (those are pushed back by 1, see materials.ts), and the grid.
        polygonOffset: true,
        polygonOffsetFactor: 3,
        polygonOffsetUnits: 3,
      }),
    );
    mesh.renderOrder = -1; // under every other see-through thing: fills, tints, ghosts
    return mesh;
  }

  private texture(source: string): THREE.Texture {
    let t = this.textures.get(source);
    if (!t) {
      t = new THREE.TextureLoader().load(source);
      t.colorSpace = THREE.SRGBColorSpace;
      t.anisotropy = 8;
      this.textures.set(source, t);
    }
    return t;
  }

  private clear(): void {
    for (const c of this.group.children as THREE.Mesh[]) {
      c.geometry.dispose();
      (c.material as THREE.Material).dispose();
    }
    this.group.clear();
  }

  dispose(): void {
    this.sync([]);
  }
}
