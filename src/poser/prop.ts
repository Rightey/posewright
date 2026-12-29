import {
  BackSide,
  BoxGeometry,
  BufferAttribute,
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
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { mergePieces, ModelImportError, normalizeModel, type ModelAsset, type ModelPiece } from "./model.ts";
import type { PropData, PropKind, Vec3 } from "./types.ts";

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

export type ModelGeometry = { geometry: BufferGeometry; size: Vec3 };
const MODELS = new Map<string, Promise<ModelGeometry>>();
const READY = new Map<string, ModelGeometry>();

/** The unit geometry of an imported model, once it has been built. */
export function readyModelGeometry(id: string | undefined): ModelGeometry | undefined {
  return id ? READY.get(id) : undefined;
}

/**
 * Build one merged, normalized geometry from a compact GLB with Three's GLTFLoader.
 * Shared by every prop using the asset; never disposed during a session (undo may need it).
 */
export function loadModelGeometry(asset: ModelAsset): Promise<ModelGeometry> {
  const hit = MODELS.get(asset.id);
  if (hit) return hit;
  const job = parseModel(asset.bytes).then((g) => {
    READY.set(asset.id, g);
    return g;
  });
  job.catch(() => MODELS.delete(asset.id));
  MODELS.set(asset.id, job);
  return job;
}

async function parseModel(bytes: Uint8Array): Promise<ModelGeometry> {
  const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  const gltf = await new Promise<{ scene: Group }>((resolve, reject) => {
    try {
      new GLTFLoader().parse(buf, "", (g) => resolve(g as unknown as { scene: Group }), (err) => reject(err));
    } catch (err) {
      reject(err);
    }
  }).catch((err: unknown) => {
    throw new ModelImportError("That model couldn't be read (" + String((err as Error)?.message ?? err).slice(0, 120) + ").");
  });
  gltf.scene.updateMatrixWorld(true);
  const pieces: ModelPiece[] = [];
  gltf.scene.traverse((obj) => {
    const mesh = obj as Mesh;
    if (!mesh.isMesh || !mesh.geometry) return;
    const g = mesh.geometry;
    const pos = g.getAttribute("position");
    if (!pos) return;
    const position = new Float32Array(pos.count * 3);
    for (let i = 0; i < pos.count; i++) {
      position[i * 3] = pos.getX(i);
      position[i * 3 + 1] = pos.getY(i);
      position[i * 3 + 2] = pos.getZ(i);
    }
    const nrm = g.getAttribute("normal");
    let normal: Float32Array | null = null;
    if (nrm && nrm.count === pos.count) {
      normal = new Float32Array(nrm.count * 3);
      for (let i = 0; i < nrm.count; i++) {
        normal[i * 3] = nrm.getX(i);
        normal[i * 3 + 1] = nrm.getY(i);
        normal[i * 3 + 2] = nrm.getZ(i);
      }
    }
    pieces.push({ position, normal, index: g.index ? g.index.array : null, matrix: mesh.matrixWorld.elements });
  });
  if (!pieces.length) throw new ModelImportError("That model has no triangle meshes to import.");
  const model = normalizeModel(mergePieces(pieces));
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new BufferAttribute(model.position, 3));
  geometry.setIndex(new BufferAttribute(model.index, 1));
  if (model.normal) geometry.setAttribute("normal", new BufferAttribute(model.normal, 3));
  else geometry.computeVertexNormals();
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();
  return { geometry, size: model.size };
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
    // Imported models often have open or single-sided parts, so they draw both faces.
    const side = data.kind === "model" ? DoubleSide : undefined;
    this.beauty = new MeshStandardMaterial({ color: data.color, roughness: 0.72, metalness: 0.04, ...(side ? { side } : {}) });
    this.anima = new MeshStandardMaterial({ color: data.color, roughness: 0.4, metalness: 0.08, ...(side ? { side } : {}) });
    this.mask = new MeshBasicMaterial({ color: data.color, ...(side ? { side } : {}) });
    // Both-sided faces would shadow themselves (striped acne); cast from the back like a cube does.
    if (side) {
      this.beauty.shadowSide = BackSide;
      this.anima.shadowSide = BackSide;
    }
    this.normal = new MeshNormalMaterial({ side: DoubleSide });
    this.wire = new MeshBasicMaterial({ color: "#ffffff", wireframe: true });
    const geo = data.kind === "model" ? (readyModelGeometry(data.model)?.geometry ?? propGeometry("box")) : propGeometry(data.kind);
    this.mesh = new Mesh(geo, this.beauty);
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

