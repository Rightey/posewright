/**
 * Imported glTF / GLB props. The pure parts live here (file checks, triangle count,
 * a compact geometry-only GLB, merging pieces, normalizing to about a metre, and the
 * scene asset table) so they can be tested in Node without a browser.
 */
import type { PropData, Vec3 } from "./types.ts";

/** Anything heavier is refused. A normal chair is a few thousand triangles. */
export const MODEL_TRIANGLE_LIMIT = 80_000;
/** The picked file, before textures are dropped. */
export const MODEL_FILE_LIMIT = 100 * 1024 * 1024;
/** Largest side after import, in metres. */
export const MODEL_TARGET_SIZE = 1;

export class ModelImportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ModelImportError";
  }
}

/** One imported model, kept once per scene no matter how many props use it. */
export type ModelAsset = {
  id: string;
  name: string;
  triangles: number;
  /** Geometry-only GLB: positions, normals and indices, no textures or materials. */
  bytes: Uint8Array;
};

/** How an asset sits in a saved scene: base64 GLB, once, keyed by id. */
export type SavedModelAsset = { name: string; triangles: number; glb: string };

type Json = Record<string, any>;
export type GltfDoc = { json: Json; buffers: Uint8Array[] };

const GLB_MAGIC = 0x46546c67;
const CHUNK_JSON = 0x4e4f534a;
const CHUNK_BIN = 0x004e4942;

/** Required extensions a geometry-only import can work with (textures and materials are dropped anyway). */
const OK_REQUIRED = new Set([
  "KHR_mesh_quantization",
  "KHR_texture_transform",
  "KHR_texture_basisu",
  "EXT_texture_webp",
  "EXT_texture_avif",
  "KHR_materials_unlit",
  "KHR_materials_pbrSpecularGlossiness",
  "KHR_materials_emissive_strength",
  "KHR_lights_punctual",
]);

const COMPRESSED: Record<string, string> = {
  KHR_draco_mesh_compression: "Draco-compressed",
  EXT_meshopt_compression: "meshopt-compressed",
};

// ---------- base64 (btoa/atob exist in browsers and Node) ----------

export function bytesToBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    s += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + 0x8000)));
  }
  return btoa(s);
}

export function base64ToBytes(b64: string): Uint8Array {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

/** Short content id, so importing the same file twice shares one asset. */
export function modelId(bytes: Uint8Array): string {
  let a = 0x811c9dc5;
  let b = 0x01000193 ^ bytes.length;
  for (let i = 0; i < bytes.length; i++) {
    a = Math.imul(a ^ bytes[i], 0x01000193);
    b = Math.imul(b ^ bytes[i], 0x5bd1e995) ^ (b >>> 15);
  }
  const hex = (n: number) => (n >>> 0).toString(16).padStart(8, "0");
  return "m" + hex(a) + hex(b);
}

export function isModelId(v: unknown): v is string {
  return typeof v === "string" && /^m[0-9a-f]{16}$/.test(v);
}

/** File name without folders or extension, for the prop name. */
export function modelNameFromFile(fileName: string): string {
  const base = fileName.split(/[\\/]/).pop() ?? fileName;
  const name = base.replace(/\.(glb|gltf)$/i, "").replace(/[_]+/g, " ").trim();
  return (name || "Model").slice(0, 40);
}

// ---------- reading the file ----------

function u32(b: Uint8Array, o: number): number {
  return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
}

function decodeDataUri(uri: string): Uint8Array | null {
  const m = /^data:[^,]*?(;base64)?,(.*)$/s.exec(uri);
  if (!m) return null;
  if (m[1]) return base64ToBytes(m[2]);
  return new TextEncoder().encode(decodeURIComponent(m[2]));
}

/** Parse a .glb or a self-contained .gltf. Throws ModelImportError with a message for the user. */
export function readGltf(bytes: Uint8Array): GltfDoc {
  if (bytes.length < 12) throw new ModelImportError("That file is empty or not a glTF / GLB model.");
  let json: Json;
  let bin: Uint8Array | null = null;
  if (u32(bytes, 0) === GLB_MAGIC) {
    const version = u32(bytes, 4);
    if (version !== 2) throw new ModelImportError("That GLB is glTF version " + version + ". Only glTF 2.0 is supported; re-export it from your 3D app.");
    const total = Math.min(u32(bytes, 8), bytes.length);
    let o = 12;
    let text: string | null = null;
    while (o + 8 <= total) {
      const len = u32(bytes, o);
      const type = u32(bytes, o + 4);
      const start = o + 8;
      if (start + len > total) throw new ModelImportError("That GLB file is cut off or damaged.");
      if (type === CHUNK_JSON && text == null) text = new TextDecoder().decode(bytes.subarray(start, start + len));
      else if (type === CHUNK_BIN && !bin) bin = bytes.subarray(start, start + len);
      o = start + len + ((4 - (len % 4)) % 4);
    }
    if (text == null) throw new ModelImportError("That GLB file has no glTF data in it.");
    try {
      json = JSON.parse(text);
    } catch {
      throw new ModelImportError("That GLB file is damaged (its glTF data can't be read).");
    }
  } else {
    let text = "";
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/^\uFEFF/, "");
      json = JSON.parse(text);
    } catch {
      throw new ModelImportError("That file is not a glTF or GLB model. Export the model as .glb (binary glTF).");
    }
  }
  if (!json || typeof json !== "object" || !json.asset) throw new ModelImportError("That file is not a glTF or GLB model.");
  const ver = String(json.asset.version ?? "");
  if (!ver.startsWith("2")) throw new ModelImportError("That model is glTF " + (ver || "1.0") + ". Only glTF 2.0 is supported; re-export it as .glb.");
  for (const ext of (json.extensionsRequired ?? []) as string[]) {
    if (COMPRESSED[ext]) throw new ModelImportError("That model is " + COMPRESSED[ext] + ", which Posewright can't read. Export it again without mesh compression.");
    if (!OK_REQUIRED.has(ext)) throw new ModelImportError("That model needs the glTF extension " + ext + ", which Posewright doesn't support. Export a plain .glb.");
  }
  for (const ext of (json.extensionsUsed ?? []) as string[]) {
    if (COMPRESSED[ext]) throw new ModelImportError("That model is " + COMPRESSED[ext] + ", which Posewright can't read. Export it again without mesh compression.");
  }
  const buffers: Uint8Array[] = [];
  const list = (json.buffers ?? []) as Json[];
  for (let i = 0; i < list.length; i++) {
    const buf = list[i];
    if (buf.uri == null) {
      if (i !== 0 || !bin) throw new ModelImportError("That model's binary data is missing.");
      buffers.push(bin);
      continue;
    }
    const data = typeof buf.uri === "string" ? decodeDataUri(buf.uri) : null;
    if (!data) {
      throw new ModelImportError(
        "That .gltf keeps its data in a separate file (" + String(buf.uri).slice(0, 60) + "). Export as a single .glb (binary glTF), or as glTF Embedded.",
      );
    }
    buffers.push(data);
  }
  return { json, buffers };
}

// ---------- triangle count ----------

function sceneRoots(json: Json): number[] {
  const scenes = (json.scenes ?? []) as Json[];
  const pick = scenes[typeof json.scene === "number" ? json.scene : 0];
  if (pick?.nodes?.length) return pick.nodes as number[];
  // No scene: use nodes that are nobody's child.
  const nodes = (json.nodes ?? []) as Json[];
  const child = new Set<number>();
  for (const n of nodes) for (const c of (n.children ?? []) as number[]) child.add(c);
  return nodes.map((_, i) => i).filter((i) => !child.has(i));
}

function walkNodes(json: Json, fn: (node: Json, index: number) => void) {
  const nodes = (json.nodes ?? []) as Json[];
  const seen = new Set<number>();
  const visit = (i: number, depth: number) => {
    if (depth > 64 || seen.has(i) || !nodes[i]) return;
    seen.add(i);
    fn(nodes[i], i);
    for (const c of (nodes[i].children ?? []) as number[]) visit(c, depth + 1);
  };
  for (const r of sceneRoots(json)) visit(r, 0);
}

function primitiveTriangles(json: Json, prim: Json): number {
  const mode = prim.mode ?? 4;
  const pos = prim.attributes?.POSITION;
  if (pos == null) return 0;
  const acc = (json.accessors ?? [])[prim.indices ?? pos];
  const n = Number(acc?.count) || 0;
  if (mode === 4) return Math.floor(n / 3);
  if (mode === 5 || mode === 6) return Math.max(0, n - 2);
  return 0;
}

/** Triangles drawn by the default scene, counting a mesh once per node that uses it. */
export function countTriangles(json: Json): number {
  let total = 0;
  walkNodes(json, (node) => {
    const mesh = node.mesh != null ? (json.meshes ?? [])[node.mesh] : null;
    if (!mesh) return;
    for (const prim of (mesh.primitives ?? []) as Json[]) total += primitiveTriangles(json, prim);
  });
  return total;
}

export function triangleLimitMessage(triangles: number, limit = MODEL_TRIANGLE_LIMIT): string | null {
  if (triangles <= limit) return null;
  return (
    "That model has " + triangles.toLocaleString("en-US") + " triangles, over the " + limit.toLocaleString("en-US") +
    " limit. Export a lighter mesh (decimate it or use a low-poly version) and import that."
  );
}

// ---------- compact geometry-only GLB ----------

/**
 * Rebuild the model as a small GLB with only the node tree, positions, normals and
 * indices. Textures, materials, UVs, skins, morphs and animations are dropped, which
 * is what keeps a saved scene small. Lines and points are dropped too.
 */
export function compactGlb(doc: GltfDoc): Uint8Array {
  const { json, buffers } = doc;
  const accessors = (json.accessors ?? []) as Json[];
  const views = (json.bufferViews ?? []) as Json[];
  const meshes = (json.meshes ?? []) as Json[];
  const nodes = (json.nodes ?? []) as Json[];

  const accMap = new Map<number, number>();
  const viewMap = new Map<number, number>();
  const outAcc: Json[] = [];
  const outViews: Json[] = [];
  const parts: Uint8Array[] = [];
  let binLen = 0;

  const useView = (vi: number): number => {
    const hit = viewMap.get(vi);
    if (hit != null) return hit;
    const v = views[vi];
    const src = v ? buffers[v.buffer ?? 0] : undefined;
    if (!v || !src) throw new ModelImportError("That model's data is damaged (a buffer view is missing).");
    const off = v.byteOffset ?? 0;
    if (off + v.byteLength > src.length) throw new ModelImportError("That model's data is damaged (a buffer is too short).");
    const pad = (4 - (binLen % 4)) % 4;
    if (pad) {
      parts.push(new Uint8Array(pad));
      binLen += pad;
    }
    const out: Json = { buffer: 0, byteOffset: binLen, byteLength: v.byteLength };
    if (v.byteStride) out.byteStride = v.byteStride;
    if (v.target) out.target = v.target;
    parts.push(src.subarray(off, off + v.byteLength));
    binLen += v.byteLength;
    outViews.push(out);
    viewMap.set(vi, outViews.length - 1);
    return outViews.length - 1;
  };

  const useAcc = (ai: number): number => {
    const hit = accMap.get(ai);
    if (hit != null) return hit;
    const a = accessors[ai];
    if (!a) throw new ModelImportError("That model's data is damaged (an accessor is missing).");
    const out: Json = { componentType: a.componentType, count: a.count, type: a.type };
    if (a.normalized) out.normalized = true;
    if (a.min) out.min = a.min;
    if (a.max) out.max = a.max;
    if (a.bufferView != null) {
      out.bufferView = useView(a.bufferView);
      if (a.byteOffset) out.byteOffset = a.byteOffset;
    }
    if (a.sparse) {
      out.sparse = {
        count: a.sparse.count,
        indices: { ...a.sparse.indices, bufferView: useView(a.sparse.indices.bufferView) },
        values: { ...a.sparse.values, bufferView: useView(a.sparse.values.bufferView) },
      };
    }
    outAcc.push(out);
    accMap.set(ai, outAcc.length - 1);
    return outAcc.length - 1;
  };

  const meshMap = new Map<number, number>();
  const outMeshes: Json[] = [];
  const useMesh = (mi: number): number | null => {
    if (meshMap.has(mi)) return meshMap.get(mi)!;
    const mesh = meshes[mi];
    const prims: Json[] = [];
    for (const p of (mesh?.primitives ?? []) as Json[]) {
      const mode = p.mode ?? 4;
      if (mode < 4 || p.attributes?.POSITION == null) continue;
      const attributes: Json = { POSITION: useAcc(p.attributes.POSITION) };
      if (p.attributes.NORMAL != null) attributes.NORMAL = useAcc(p.attributes.NORMAL);
      const prim: Json = { attributes };
      if (p.indices != null) prim.indices = useAcc(p.indices);
      if (mode !== 4) prim.mode = mode;
      prims.push(prim);
    }
    const out = prims.length ? outMeshes.push({ primitives: prims }) - 1 : null;
    meshMap.set(mi, out as number);
    return out;
  };

  // Keep the node tree reachable from the scene, with transforms.
  const nodeMap = new Map<number, number>();
  const outNodes: Json[] = [];
  const reach: number[] = [];
  walkNodes(json, (_n, i) => reach.push(i));
  for (const i of reach) {
    nodeMap.set(i, outNodes.length);
    outNodes.push({});
  }
  for (const i of reach) {
    const n = nodes[i];
    const out = outNodes[nodeMap.get(i)!];
    if (Array.isArray(n.matrix) && n.matrix.length === 16) out.matrix = n.matrix;
    else {
      if (n.translation) out.translation = n.translation;
      if (n.rotation) out.rotation = n.rotation;
      if (n.scale) out.scale = n.scale;
    }
    if (n.mesh != null) {
      const m = useMesh(n.mesh);
      if (m != null) out.mesh = m;
    }
    const kids = ((n.children ?? []) as number[]).map((c) => nodeMap.get(c)).filter((c): c is number => c != null);
    if (kids.length) out.children = kids;
  }
  const roots = sceneRoots(json).map((r) => nodeMap.get(r)).filter((r): r is number => r != null);
  if (!outMeshes.length) throw new ModelImportError("That model has no triangle meshes to import.");

  const out: Json = {
    asset: { version: "2.0", generator: "Posewright import" },
    scene: 0,
    scenes: [{ nodes: roots }],
    nodes: outNodes,
    meshes: outMeshes,
    accessors: outAcc,
    bufferViews: outViews,
    buffers: [{ byteLength: binLen }],
  };
  const used = (json.extensionsUsed ?? []) as string[];
  if (used.includes("KHR_mesh_quantization")) {
    out.extensionsUsed = ["KHR_mesh_quantization"];
    out.extensionsRequired = ["KHR_mesh_quantization"];
  }
  return packGlb(out, parts, binLen);
}

function packGlb(json: Json, parts: Uint8Array[], binLen: number): Uint8Array {
  let jsonBytes = new TextEncoder().encode(JSON.stringify(json));
  const jsonPad = (4 - (jsonBytes.length % 4)) % 4;
  const binPad = (4 - (binLen % 4)) % 4;
  const jsonLen = jsonBytes.length + jsonPad;
  const binTotal = binLen + binPad;
  const total = 12 + 8 + jsonLen + 8 + binTotal;
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, GLB_MAGIC, true);
  dv.setUint32(4, 2, true);
  dv.setUint32(8, total, true);
  dv.setUint32(12, jsonLen, true);
  dv.setUint32(16, CHUNK_JSON, true);
  out.set(jsonBytes, 20);
  out.fill(0x20, 20 + jsonBytes.length, 20 + jsonLen);
  let o = 20 + jsonLen;
  dv.setUint32(o, binTotal, true);
  dv.setUint32(o + 4, CHUNK_BIN, true);
  o += 8;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  jsonBytes = new Uint8Array(0);
  return out;
}

/** Read, check the limit, and compact. The returned bytes are what a scene stores. */
export function prepareModel(bytes: Uint8Array, fileName: string): ModelAsset {
  if (bytes.length > MODEL_FILE_LIMIT) {
    throw new ModelImportError("That file is " + Math.round(bytes.length / 1048576) + " MB. Models up to 100 MB can be imported; export a lighter mesh.");
  }
  const doc = readGltf(bytes);
  const triangles = countTriangles(doc.json);
  const over = triangleLimitMessage(triangles);
  if (over) throw new ModelImportError(over);
  if (triangles === 0) throw new ModelImportError("That model has no triangle meshes to import.");
  const glb = compactGlb(doc);
  return { id: modelId(glb), name: modelNameFromFile(fileName), triangles, bytes: glb };
}

// ---------- merging and normalizing ----------

/** One mesh piece with its world matrix (column-major, like Three.js Matrix4.elements). */
export type ModelPiece = {
  position: ArrayLike<number>;
  normal?: ArrayLike<number> | null;
  index?: ArrayLike<number> | null;
  matrix: ArrayLike<number>;
};

export type MergedModel = { position: Float32Array; normal: Float32Array | null; index: Uint32Array };

/** Bake each piece's transform and join them into one indexed triangle list. */
export function mergePieces(pieces: ModelPiece[]): MergedModel {
  let verts = 0;
  let tris = 0;
  for (const p of pieces) {
    verts += Math.floor(p.position.length / 3);
    tris += p.index ? Math.floor(p.index.length / 3) : Math.floor(p.position.length / 9);
  }
  const allNormals = pieces.length > 0 && pieces.every((p) => p.normal && p.normal.length === p.position.length);
  const position = new Float32Array(verts * 3);
  const normal = allNormals ? new Float32Array(verts * 3) : null;
  const index = new Uint32Array(tris * 3);
  let vo = 0;
  let io = 0;
  for (const p of pieces) {
    const m = p.matrix;
    const n = Math.floor(p.position.length / 3);
    // Cofactor of the upper 3x3: proportional to the inverse transpose, keeps normals right under scale.
    const a = m[0], b = m[4], c = m[8], d = m[1], e = m[5], f = m[9], g = m[2], h = m[6], k = m[10];
    const c00 = e * k - f * h, c01 = -(d * k - f * g), c02 = d * h - e * g;
    const c10 = -(b * k - c * h), c11 = a * k - c * g, c12 = -(a * h - b * g);
    const c20 = b * f - c * e, c21 = -(a * f - c * d), c22 = a * e - b * d;
    const det = a * c00 + b * c01 + c * c02;
    const flip = det < 0;
    for (let i = 0; i < n; i++) {
      const x = p.position[i * 3], y = p.position[i * 3 + 1], z = p.position[i * 3 + 2];
      const o = (vo + i) * 3;
      position[o] = m[0] * x + m[4] * y + m[8] * z + m[12];
      position[o + 1] = m[1] * x + m[5] * y + m[9] * z + m[13];
      position[o + 2] = m[2] * x + m[6] * y + m[10] * z + m[14];
      if (normal && p.normal) {
        const nx = p.normal[i * 3], ny = p.normal[i * 3 + 1], nz = p.normal[i * 3 + 2];
        let ox = c00 * nx + c01 * ny + c02 * nz;
        let oy = c10 * nx + c11 * ny + c12 * nz;
        let oz = c20 * nx + c21 * ny + c22 * nz;
        const len = Math.hypot(ox, oy, oz) || 1;
        const s = (flip ? -1 : 1) / len;
        ox *= s; oy *= s; oz *= s;
        normal[o] = ox;
        normal[o + 1] = oy;
        normal[o + 2] = oz;
      }
    }
    const count = p.index ? Math.floor(p.index.length / 3) : Math.floor(n / 3);
    for (let t = 0; t < count; t++) {
      const i0 = p.index ? p.index[t * 3] : t * 3;
      const i1 = p.index ? p.index[t * 3 + 1] : t * 3 + 1;
      const i2 = p.index ? p.index[t * 3 + 2] : t * 3 + 2;
      // A mirrored piece (negative scale) flips its winding back so it still faces out.
      index[io++] = vo + i0;
      index[io++] = vo + (flip ? i2 : i1);
      index[io++] = vo + (flip ? i1 : i2);
    }
    vo += n;
  }
  return { position, normal, index };
}

export type NormalizedModel = MergedModel & {
  /** Size in metres with the largest side at MODEL_TARGET_SIZE. The prop's size field. */
  size: Vec3;
};

const SIZE_MIN = 0.02;

/**
 * Fit the merged model into a unit cube centred on the origin, one unit per axis.
 * The prop view scales it by size, so the size fields read in metres like a cube's,
 * and a prop at y = size.y / 2 sits with its lowest point on the floor.
 */
export function normalizeModel(merged: MergedModel, target = MODEL_TARGET_SIZE): NormalizedModel {
  const p = merged.position;
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < p.length; i += 3) {
    for (let k = 0; k < 3; k++) {
      const v = p[i + k];
      if (!Number.isFinite(v)) continue;
      if (v < min[k]) min[k] = v;
      if (v > max[k]) max[k] = v;
    }
  }
  if (!(max[0] >= min[0])) throw new ModelImportError("That model has no usable vertices.");
  const ext = [max[0] - min[0], max[1] - min[1], max[2] - min[2]];
  const big = Math.max(ext[0], ext[1], ext[2]);
  if (!(big > 0)) throw new ModelImportError("That model is a single point, so it can't be sized.");
  const mid = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2];
  const flat = ext.map((e) => e < big * 1e-6);
  const position = new Float32Array(p.length);
  for (let i = 0; i < p.length; i += 3) {
    for (let k = 0; k < 3; k++) position[i + k] = flat[k] ? 0 : (p[i + k] - mid[k]) / ext[k];
  }
  let normal: Float32Array | null = null;
  if (merged.normal) {
    // Undo the per-axis stretch for normals; the view's scale puts it back.
    normal = new Float32Array(merged.normal.length);
    const n = merged.normal;
    for (let i = 0; i < n.length; i += 3) {
      const x = n[i] * (flat[0] ? 1 : ext[0]);
      const y = n[i + 1] * (flat[1] ? 1 : ext[1]);
      const z = n[i + 2] * (flat[2] ? 1 : ext[2]);
      const len = Math.hypot(x, y, z) || 1;
      normal[i] = x / len;
      normal[i + 1] = y / len;
      normal[i + 2] = z / len;
    }
  }
  const s = target / big;
  const size = {
    x: Math.max(SIZE_MIN, ext[0] * s),
    y: Math.max(SIZE_MIN, ext[1] * s),
    z: Math.max(SIZE_MIN, ext[2] * s),
  };
  return { position, normal, index: merged.index, size };
}

// ---------- scene asset table ----------

/** The assets used by these props, once each, ready for JSON. */
export function savedModels(props: PropData[], assets: Map<string, ModelAsset>): Record<string, SavedModelAsset> {
  const out: Record<string, SavedModelAsset> = {};
  for (const p of props) {
    if (p.kind !== "model" || !p.model || out[p.model]) continue;
    const a = assets.get(p.model);
    if (a) out[p.model] = { name: a.name, triangles: a.triangles, glb: bytesToBase64(a.bytes) };
  }
  return out;
}

/** Read the table back. Bad entries are skipped. */
export function loadSavedModels(raw: unknown): ModelAsset[] {
  if (!raw || typeof raw !== "object") return [];
  const out: ModelAsset[] = [];
  for (const [id, v] of Object.entries(raw as Record<string, Partial<SavedModelAsset>>)) {
    if (!isModelId(id) || !v || typeof v.glb !== "string") continue;
    try {
      const bytes = base64ToBytes(v.glb);
      out.push({ id, name: typeof v.name === "string" ? v.name.slice(0, 40) : "Model", triangles: Number(v.triangles) || 0, bytes });
    } catch {
      // skip a damaged entry
    }
  }
  return out;
}
