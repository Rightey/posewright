/** Hand-built GLB files for the model import tests and the sample chair. No Three.js needed. */

type Json = Record<string, any>;

export type BoxPart = {
  name: string;
  /** Box size in the file's own units. */
  size: [number, number, number];
  translation?: [number, number, number];
  rotation?: [number, number, number, number];
};

export type TestGlbOptions = {
  /** Root transform: a chair file is often in centimetres, lying on its side, origin in a corner. */
  rootScale?: number;
  rootRotation?: [number, number, number, number];
  rootTranslation?: [number, number, number];
  /** Bytes of fake texture image to bundle, to check that textures are dropped. */
  textureBytes?: number;
  extensionsRequired?: string[];
  /** Write the buffer as a separate .bin uri (an external .gltf). Returns JSON text bytes. */
  externalBin?: boolean;
  /** Write a .gltf with an embedded data: URI buffer instead of a GLB. */
  embeddedGltf?: boolean;
};

/** Unit cube, 24 vertices with flat normals, 12 triangles, centred on the origin. */
export function unitBox(): { position: Float32Array; normal: Float32Array; index: Uint16Array } {
  const faces: [number[], number[], number[]][] = [
    [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
    [[-1, 0, 0], [0, 1, 0], [0, 0, -1]],
    [[0, 1, 0], [0, 0, 1], [1, 0, 0]],
    [[0, -1, 0], [0, 0, -1], [1, 0, 0]],
    [[0, 0, 1], [1, 0, 0], [0, 1, 0]],
    [[0, 0, -1], [-1, 0, 0], [0, 1, 0]],
  ];
  const position: number[] = [];
  const normal: number[] = [];
  const index: number[] = [];
  for (const [n, u, v] of faces) {
    // Pick u and v so u x v = n (counter-clockwise from outside).
    const cx = u[1] * v[2] - u[2] * v[1], cy = u[2] * v[0] - u[0] * v[2], cz = u[0] * v[1] - u[1] * v[0];
    const s = cx * n[0] + cy * n[1] + cz * n[2] > 0 ? 1 : -1;
    const base = position.length / 3;
    for (const [a, b] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
      for (let k = 0; k < 3; k++) position.push(0.5 * (n[k] + a * u[k] + b * s * v[k]));
      normal.push(n[0], n[1], n[2]);
    }
    index.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
  return { position: new Float32Array(position), normal: new Float32Array(normal), index: new Uint16Array(index) };
}

function minMax(p: Float32Array): { min: number[]; max: number[] } {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < p.length; i += 3) for (let k = 0; k < 3; k++) {
    min[k] = Math.min(min[k], p[i + k]);
    max[k] = Math.max(max[k], p[i + k]);
  }
  return { min, max };
}

function b64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + 0x8000)));
  return btoa(s);
}

export function glbFromParts(json: Json, bin: Uint8Array): Uint8Array {
  const enc = new TextEncoder().encode(JSON.stringify(json));
  const jl = Math.ceil(enc.length / 4) * 4;
  const bl = Math.ceil(bin.length / 4) * 4;
  const total = 12 + 8 + jl + 8 + bl;
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0x46546c67, true);
  dv.setUint32(4, 2, true);
  dv.setUint32(8, total, true);
  dv.setUint32(12, jl, true);
  dv.setUint32(16, 0x4e4f534a, true);
  out.set(enc, 20);
  out.fill(0x20, 20 + enc.length, 20 + jl);
  dv.setUint32(20 + jl, bl, true);
  dv.setUint32(24 + jl, 0x004e4942, true);
  out.set(bin, 28 + jl);
  return out;
}

/**
 * A model made of box parts that all share one box mesh, each part scaled by its node.
 * Returns GLB bytes (or .gltf text bytes with externalBin / embeddedGltf).
 */
export function buildBoxModel(parts: BoxPart[], opt: TestGlbOptions = {}): Uint8Array {
  const box = unitBox();
  const chunks: Uint8Array[] = [];
  let len = 0;
  const views: Json[] = [];
  const add = (bytes: Uint8Array, target?: number) => {
    const pad = (4 - (len % 4)) % 4;
    if (pad) { chunks.push(new Uint8Array(pad)); len += pad; }
    const v: Json = { buffer: 0, byteOffset: len, byteLength: bytes.length };
    if (target) v.target = target;
    views.push(v);
    chunks.push(bytes);
    len += bytes.length;
    return views.length - 1;
  };
  const u8 = (a: ArrayBufferView) => new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
  const pv = add(u8(box.position), 34962);
  const nv = add(u8(box.normal), 34962);
  const iv = add(u8(box.index), 34963);
  const mm = minMax(box.position);
  const accessors: Json[] = [
    { bufferView: pv, componentType: 5126, count: 24, type: "VEC3", min: mm.min, max: mm.max },
    { bufferView: nv, componentType: 5126, count: 24, type: "VEC3" },
    { bufferView: iv, componentType: 5123, count: 36, type: "SCALAR" },
  ];
  const json: Json = {
    asset: { version: "2.0", generator: "Posewright test fixture" },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [] as Json[],
    meshes: [{ name: "box", primitives: [{ attributes: { POSITION: 0, NORMAL: 1 }, indices: 2, material: 0 }] }],
    materials: [{ name: "wood", pbrMetallicRoughness: { baseColorFactor: [0.6, 0.4, 0.2, 1] } }],
    accessors,
    bufferViews: views,
  };
  if (opt.textureBytes) {
    const img = new Uint8Array(opt.textureBytes);
    img.set([137, 80, 78, 71, 13, 10, 26, 10]);
    for (let i = 8; i < img.length; i++) img[i] = (i * 31) & 255;
    const imv = add(img);
    json.images = [{ bufferView: imv, mimeType: "image/png" }];
    json.textures = [{ source: 0 }];
    json.materials[0].pbrMetallicRoughness.baseColorTexture = { index: 0 };
  }
  const root: Json = { name: "root", children: parts.map((_, i) => i + 1) };
  if (opt.rootScale) root.scale = [opt.rootScale, opt.rootScale, opt.rootScale];
  if (opt.rootRotation) root.rotation = opt.rootRotation;
  if (opt.rootTranslation) root.translation = opt.rootTranslation;
  json.nodes.push(root);
  for (const p of parts) {
    const n: Json = { name: p.name, mesh: 0, scale: p.size };
    if (p.translation) n.translation = p.translation;
    if (p.rotation) n.rotation = p.rotation;
    json.nodes.push(n);
  }
  if (opt.extensionsRequired) {
    json.extensionsUsed = opt.extensionsRequired;
    json.extensionsRequired = opt.extensionsRequired;
  }
  const bin = new Uint8Array(len);
  let o = 0;
  for (const c of chunks) { bin.set(c, o); o += c.length; }
  if (opt.externalBin) {
    json.buffers = [{ byteLength: len, uri: "model.bin" }];
    return new TextEncoder().encode(JSON.stringify(json));
  }
  if (opt.embeddedGltf) {
    json.buffers = [{ byteLength: len, uri: "data:application/octet-stream;base64," + b64(bin) }];
    return new TextEncoder().encode(JSON.stringify(json));
  }
  json.buffers = [{ byteLength: len }];
  return glbFromParts(json, bin);
}

/** A chair in centimetres: seat, back and four legs. Seat top at 45 cm, back to 90 cm. */
export function chairParts(): BoxPart[] {
  const leg = (x: number, z: number): BoxPart => ({ name: "leg", size: [4, 43, 4], translation: [x, 21.5, z] });
  return [
    { name: "seat", size: [44, 4, 42], translation: [0, 45, 0] },
    { name: "back", size: [44, 44, 3], translation: [0, 69, -19.5] },
    leg(-19, -18), leg(19, -18), leg(-19, 18), leg(19, 18),
  ];
}

/** The awkward chair file: centimetre units (100x too big for metres), lying on its side, origin far off in a corner. */
export function awkwardChairGlb(textureBytes = 0): Uint8Array {
  const s = Math.SQRT1_2;
  return buildBoxModel(chairParts(), {
    rootScale: 1, // already in cm, so it reads 100x too big
    rootRotation: [s, 0, 0, s], // 90 degrees about X: lying on its back
    rootTranslation: [250, -80, 400],
    textureBytes,
  });
}

/** A flat grid of quads with more triangles than the import limit. */
export function heavyGridGlb(quads: number): Uint8Array {
  const n = quads + 1;
  const position = new Float32Array(n * n * 3);
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
    const o = (j * n + i) * 3;
    position[o] = i / quads;
    position[o + 1] = Math.sin(i * 0.3) * Math.cos(j * 0.3) * 0.02;
    position[o + 2] = j / quads;
  }
  const index = new Uint32Array(quads * quads * 6);
  let k = 0;
  for (let j = 0; j < quads; j++) for (let i = 0; i < quads; i++) {
    const a = j * n + i, b = a + 1, c = a + n, d = c + 1;
    index.set([a, c, b, b, c, d], k);
    k += 6;
  }
  const pb = new Uint8Array(position.buffer);
  const ib = new Uint8Array(index.buffer);
  const bin = new Uint8Array(pb.length + ib.length);
  bin.set(pb, 0);
  bin.set(ib, pb.length);
  const mm = minMax(position);
  const json: Json = {
    asset: { version: "2.0" },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0, name: "scan" }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
    accessors: [
      { bufferView: 0, componentType: 5126, count: n * n, type: "VEC3", min: mm.min, max: mm.max },
      { bufferView: 1, componentType: 5125, count: index.length, type: "SCALAR" },
    ],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: pb.length },
      { buffer: 0, byteOffset: pb.length, byteLength: ib.length },
    ],
    buffers: [{ byteLength: bin.length }],
  };
  return glbFromParts(json, bin);
}

