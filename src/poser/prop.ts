import {
  BoxGeometry,
  BufferGeometry,
  ConeGeometry,
  CylinderGeometry,
  DoubleSide,
  Group,
  Mesh,
  MeshBasicMaterial,
  MeshNormalMaterial,
  MeshStandardMaterial,
  SphereGeometry,
} from "three";
import type { PropData, PropKind } from "./types.ts";

const DEG = Math.PI / 180;
const SHARED = new Map<PropKind, BufferGeometry>();

/** Unit mesh. The view scales it by size, so a pyramid stays a 4-sided cone. */
export function propGeometry(kind: PropKind): BufferGeometry {
  const cached = SHARED.get(kind);
  if (cached) return cached;
  const geo =
    kind === "box"
      ? new BoxGeometry(1, 1, 1)
      : kind === "sphere"
        ? new SphereGeometry(0.5, 24, 16)
        : kind === "cylinder"
          ? new CylinderGeometry(0.5, 0.5, 1, 24)
          : (() => {
              const cone = new ConeGeometry(Math.SQRT1_2, 1, 4);
              cone.rotateY(Math.PI / 4);
              return cone;
            })();
  SHARED.set(kind, geo);
  return geo;
}

export class PropView {
  readonly group = new Group();
  readonly mesh: Mesh;
  readonly beauty: MeshStandardMaterial;
  readonly anima: MeshStandardMaterial;
  readonly mask: MeshBasicMaterial;
  readonly normal: MeshNormalMaterial;
  readonly wire: MeshBasicMaterial;
  data: PropData;

  constructor(data: PropData) {
    this.data = data;
    this.beauty = new MeshStandardMaterial({ color: data.color, roughness: 0.72, metalness: 0.04 });
    this.anima = new MeshStandardMaterial({ color: data.color, roughness: 0.4, metalness: 0.08 });
    this.mask = new MeshBasicMaterial({ color: data.color });
    this.normal = new MeshNormalMaterial({ side: DoubleSide });
    this.wire = new MeshBasicMaterial({ color: "#ffffff", wireframe: true });
    this.mesh = new Mesh(propGeometry(data.kind), this.beauty);
    this.mesh.castShadow = true;
    this.mesh.receiveShadow = true;
    this.mesh.name = data.id;
    this.group.add(this.mesh);
    this.group.name = data.id;
    this.sync();
  }

  sync() {
    const d = this.data;
    this.group.position.set(d.position.x, d.position.y, d.position.z);
    this.group.rotation.order = "XYZ";
    this.group.rotation.set(d.rotation.x * DEG, d.rotation.y * DEG, d.rotation.z * DEG);
    this.group.scale.set(Math.max(0.02, d.size.x), Math.max(0.02, d.size.y), Math.max(0.02, d.size.z));
    this.group.visible = d.visible;
    this.mesh.visible = d.visible;
    this.beauty.color.set(d.color);
    this.anima.color.set(d.color);
    this.mask.color.set(d.color);
  }

  dispose() {
    this.group.removeFromParent();
    this.beauty.dispose();
    this.anima.dispose();
    this.mask.dispose();
    this.normal.dispose();
    this.wire.dispose();
  }
}
