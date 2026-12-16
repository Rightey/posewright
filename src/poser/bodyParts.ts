/**
 * Body models and the MakeHuman hand and foot parts.
 *
 * A figure's skeleton never changes with the body model, so OpenPose output and
 * every pose stay the same. Only the skinned surface changes:
 * - "tube": the original procedural tubes for every body part.
 * - "makehuman-hands-feet": tube body, MakeHuman hands and feet (step 1).
 * - "makehuman-full": the whole MakeHuman body plus those hands and feet. The figure's
 *   "Detailed body mesh" checkbox picks it; the hands-and-feet setting is kept for when it is off.
 *
 * The parts are stored once, for the left side of a default adult (see
 * makehumanParts.data.ts), and are scaled to the figure's proportions and
 * mirrored for the right side here. Everything is embedded, nothing is fetched.
 */
import { Quaternion, Vector3 } from "three";
import { MH_BODY } from "./makehumanBody.data.ts";
import { MH_FOOT_L, MH_HAND_L, type PackedPart } from "./makehumanParts.data.ts";
import { footSize, layoutFigure, type Segment } from "./proportions.ts";
import type { BodyModel, BodyParams } from "./types.ts";

export const BODY_MODELS: { id: BodyModel; name: string; title: string }[] = [
  {
    id: "makehuman-hands-feet",
    name: "MakeHuman hands & feet",
    title: "Sculpted hands and feet from the MakeHuman base mesh (CC0) on the tube body. They follow the finger and toe joints.",
  },
  { id: "tube", name: "Tube (original)", title: "The original tube hands and feet." },
];

export const DEFAULT_BODY_MODEL: BodyModel = "makehuman-hands-feet";

/** What buildFigureGeometry draws: a hands-and-feet choice, or the full MakeHuman body. */
export type SurfaceModel = BodyModel | "makehuman-full";

/** The surface a figure gets from its two settings. */
export function surfaceModel(fig: { bodyModel?: BodyModel; detailedBody?: boolean }): SurfaceModel {
  return fig.detailedBody === true ? "makehuman-full" : normalizeBodyModel(fig.bodyModel);
}

export function normalizeBodyModel(v: unknown): BodyModel {
  return v === "tube" || v === "makehuman-hands-feet" ? v : DEFAULT_BODY_MODEL;
}

export function usesMakeHumanParts(model: SurfaceModel | undefined): boolean {
  return model === "makehuman-full" || normalizeBodyModel(model) === "makehuman-hands-feet";
}

/** Segments the parts replace. Their bones stay; only their tube or box surface is skipped. */
export function replacedByParts(name: string): boolean {
  return /^(hand|foot|thumb\d|index\d|middle\d|ring\d|pinky\d|hallux\d|second\d|third\d|fourth\d|fifth\d)\.[LR]$/.test(name);
}

type Decoded = {
  joints: string[];
  parents: Record<string, string | null>;
  /** Left side, relative to meta.origin, default adult, metres. */
  local: Float32Array;
  skinIndex: Uint8Array;
  skinWeight: Uint8Array;
  index: Uint16Array;
  meta: Record<string, unknown>;
};

function bytes(b64: string): Uint8Array {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

const cache = new Map<PackedPart, Decoded>();

function decode(part: PackedPart): Decoded {
  const hit = cache.get(part);
  if (hit) return hit;
  const raw = bytes(part.positions);
  const q = new Int16Array(raw.buffer, raw.byteOffset, raw.byteLength / 2);
  const local = new Float32Array(part.count * 3);
  for (let i = 0; i < part.count; i++) {
    for (let k = 0; k < 3; k++) {
      const lo = part.boxMin[k];
      const hi = part.boxMax[k];
      local[i * 3 + k] = lo + ((q[i * 3 + k] + 32768) / 65535) * (hi - lo);
    }
  }
  const idx = bytes(part.index);
  const out: Decoded = {
    joints: part.joints,
    parents: part.parents,
    local,
    skinIndex: bytes(part.skinIndex),
    skinWeight: bytes(part.skinWeight),
    index: new Uint16Array(idx.buffer, idx.byteOffset, idx.byteLength / 2),
    meta: part.meta,
  };
  cache.set(part, out);
  return out;
}

function num(meta: Record<string, unknown>, key: string): number {
  return Number(meta[key]);
}

function seam(meta: Record<string, unknown>, key: string): number {
  return Number((meta.seam as Record<string, unknown>)[key]);
}

/** One placed part, ready to append to the figure geometry. */
export type PlacedPart = {
  key: "handL" | "handR" | "footL" | "footR" | "body";
  /** Figure space, rest T-pose. */
  positions: Float32Array;
  normals: Float32Array;
  /** 4 per vertex, bone indices into the figure skeleton. */
  skinIndex: Uint16Array;
  skinWeight: Float32Array;
  /** Triangles, wound outward. */
  index: Uint32Array;
};

/** End radii for the tube a part plugs into, so the tube narrows to the part's wrist or ankle. */
export type SeamTaper = { rx: number; rz: number };

function resolveBone(name: string, parents: Record<string, string | null>, boneIndex: Map<string, number>): number {
  let n: string | null = name;
  while (n) {
    const i = boneIndex.get(n);
    if (i !== undefined) return i;
    // The file stores left-side parents; walk the same chain on the right.
    const left: string = n.endsWith(".R") ? n.slice(0, -2) + ".L" : n;
    const up: string | null = parents[left] ?? null;
    n = up && n.endsWith(".R") ? up.slice(0, -2) + ".R" : up;
  }
  return 0;
}

function computeNormals(pos: Float32Array, index: Uint32Array): Float32Array {
  const n = new Float32Array(pos.length);
  for (let t = 0; t < index.length; t += 3) {
    const a = index[t] * 3;
    const b = index[t + 1] * 3;
    const c = index[t + 2] * 3;
    const ux = pos[b] - pos[a];
    const uy = pos[b + 1] - pos[a + 1];
    const uz = pos[b + 2] - pos[a + 2];
    const vx = pos[c] - pos[a];
    const vy = pos[c + 1] - pos[a + 1];
    const vz = pos[c + 2] - pos[a + 2];
    const nx = uy * vz - uz * vy;
    const ny = uz * vx - ux * vz;
    const nz = ux * vy - uy * vx;
    for (const i of [a, b, c]) {
      n[i] += nx;
      n[i + 1] += ny;
      n[i + 2] += nz;
    }
  }
  for (let i = 0; i < n.length; i += 3) {
    const l = Math.hypot(n[i], n[i + 1], n[i + 2]) || 1;
    n[i] /= l;
    n[i + 1] /= l;
    n[i + 2] /= l;
  }
  return n;
}

function place(
  part: Decoded,
  key: PlacedPart["key"],
  side: "L" | "R",
  boneIndex: Map<string, number>,
  map: (x: number, y: number, z: number, out: number[]) => void,
): PlacedPart {
  const count = part.local.length / 3;
  const positions = new Float32Array(count * 3);
  const tmp = [0, 0, 0];
  const mirror = side === "R" ? -1 : 1;
  for (let i = 0; i < count; i++) {
    map(part.local[i * 3] * mirror, part.local[i * 3 + 1], part.local[i * 3 + 2], tmp);
    positions[i * 3] = tmp[0];
    positions[i * 3 + 1] = tmp[1];
    positions[i * 3 + 2] = tmp[2];
  }
  const index = new Uint32Array(part.index.length);
  for (let t = 0; t < index.length; t += 3) {
    // Mirroring flips handedness, so the right side reverses the winding.
    index[t] = part.index[t];
    index[t + 1] = side === "R" ? part.index[t + 2] : part.index[t + 1];
    index[t + 2] = side === "R" ? part.index[t + 1] : part.index[t + 2];
  }
  const bones = part.joints.map((j) => resolveBone(side === "R" ? j.slice(0, -2) + ".R" : j, part.parents, boneIndex));
  const skinIndex = new Uint16Array(count * 4);
  const skinWeight = new Float32Array(count * 4);
  for (let i = 0; i < count; i++) {
    // Merge influences that land on the same bone, e.g. toes on a foot with no toe joints.
    const ids: number[] = [];
    const ws: number[] = [];
    for (let k = 0; k < 4; k++) {
      const w = part.skinWeight[i * 4 + k] / 255;
      if (w <= 0) continue;
      const b = bones[part.skinIndex[i * 4 + k]];
      const at = ids.indexOf(b);
      if (at >= 0) ws[at] += w;
      else {
        ids.push(b);
        ws.push(w);
      }
    }
    const sum = ws.reduce((a, b) => a + b, 0) || 1;
    for (let k = 0; k < 4; k++) {
      skinIndex[i * 4 + k] = ids[k] ?? 0;
      skinWeight[i * 4 + k] = k < ws.length ? ws[k] / sum : 0;
    }
  }
  return { key, positions, normals: computeNormals(positions, index), skinIndex, skinWeight, index };
}

function seg(segments: Segment[], name: string): Segment | undefined {
  return segments.find((s) => s.name === name);
}

/** Hand scale: the figure's hand length over the stored default adult's. Hands scale evenly. */
function handScale(segments: Segment[], side: "L" | "R"): number {
  const h = seg(segments, `hand.${side}`);
  const ref = num(decode(MH_HAND_L).meta, "refHandLen");
  if (!h) return 1;
  const len = 2 * Math.hypot(h.tail.x - h.head.x, h.tail.y - h.head.y, h.tail.z - h.head.z);
  return len / ref;
}

/** Foot scale per axis: width (X), ankle height (Y) and length (Z). */
function footScale(segments: Segment[], params: BodyParams, side: "L" | "R"): { x: number; y: number; z: number } {
  const meta = decode(MH_FOOT_L).meta;
  const f = seg(segments, `foot.${side}`);
  const size = footSize(params);
  return {
    x: size.halfWidth / num(meta, "refHalfWidth"),
    y: f ? f.head.y / num(meta, "refAnkleY") : 1,
    z: size.length / num(meta, "refFootLen"),
  };
}

/** Narrowed end radii for the forearm and shin tubes, keyed by segment name. */
export function seamTapers(segments: Segment[], params: BodyParams): Map<string, SeamTaper> {
  const out = new Map<string, SeamTaper>();
  const hand = decode(MH_HAND_L).meta;
  const foot = decode(MH_FOOT_L).meta;
  for (const side of ["L", "R"] as const) {
    const s = handScale(segments, side);
    // Forearm tubes run along X: rx is across the palm (world Z), rz is its thickness (world Y).
    out.set(`lowerArm.${side}`, { rx: seam(hand, "halfZ") * s * 1.04, rz: seam(hand, "halfY") * s * 1.04 });
    const f = footScale(segments, params, side);
    // Shin tubes run down -Y: rx is world X, rz is world Z.
    out.set(`lowerLeg.${side}`, { rx: seam(foot, "halfX") * f.x * 1.04, rz: seam(foot, "halfZ") * f.z * 1.04 });
  }
  return out;
}

/** Hands and feet for a figure, placed in figure space at the T-pose. */
export function makeHumanParts(segments: Segment[], params: BodyParams, boneIndex: Map<string, number>): PlacedPart[] {
  const hand = decode(MH_HAND_L);
  const foot = decode(MH_FOOT_L);
  const parts: PlacedPart[] = [];
  for (const side of ["L", "R"] as const) {
    const h = seg(segments, `hand.${side}`);
    if (h) {
      const s = handScale(segments, side);
      parts.push(
        place(hand, side === "L" ? "handL" : "handR", side, boneIndex, (x, y, z, out) => {
          out[0] = h.head.x + x * s;
          out[1] = h.head.y + y * s;
          out[2] = h.head.z + z * s;
        }),
      );
    }
    const f = seg(segments, `foot.${side}`);
    if (f) {
      const k = footScale(segments, params, side);
      parts.push(
        place(foot, side === "L" ? "footL" : "footR", side, boneIndex, (x, y, z, out) => {
          out[0] = f.head.x + x * k.x;
          out[1] = y * k.y;
          out[2] = f.head.z + z * k.z;
        }),
      );
    }
  }
  return parts;
}

// ---------------------------------------------------------------------------
// Full body ("Detailed body mesh")
// ---------------------------------------------------------------------------

/** The adult the stored body (and the hand and foot parts) was fitted to. */
export const REF_PARAMS: BodyParams = { sex: 0.5, age: 30, heightCm: 172, mass: 0.5, muscle: 0.5, shoulder: 1, hip: 1, torso: 1, leg: 1 };

type V3 = [number, number, number];
const refLayouts = new Map<boolean, Map<string, Segment>>();
function refLayout(detailedFeet: boolean): Map<string, Segment> {
  let m = refLayouts.get(detailedFeet);
  if (!m) {
    m = new Map(layoutFigure(REF_PARAMS, detailedFeet).map((s) => [s.name, s]));
    refLayouts.set(detailedFeet, m);
  }
  return m;
}

const vec = (p: { x: number; y: number; z: number }): V3 => [p.x, p.y, p.z];
const ratio = (a: number, b: number) => (b > 1e-6 ? a / b : 1);

/**
 * Maps a MakeHuman bone (head h, tail t) onto a Posewright segment (H, T): turns it,
 * stretches it along its length, and scales its girth by k0 at the head to k1 at the tail
 * (per world axis, measured before the turn).
 */
function segmentMap(h: V3, t: V3, H: V3, T: V3, k0: V3, k1: V3) {
  const d = new Vector3(t[0] - h[0], t[1] - h[1], t[2] - h[2]);
  const len = d.length() || 1;
  d.multiplyScalar(1 / len);
  const D = new Vector3(T[0] - H[0], T[1] - H[1], T[2] - H[2]);
  const len2 = D.length() || 1;
  D.multiplyScalar(1 / len2);
  const q = new Quaternion().setFromUnitVectors(d, D);
  const r = new Vector3();
  return (p: V3, out: Vector3) => {
    r.set(p[0] - h[0], p[1] - h[1], p[2] - h[2]);
    const a = r.dot(d);
    r.addScaledVector(d, -a);
    const s = Math.min(1, Math.max(0, a / len));
    r.set(r.x * (k0[0] + (k1[0] - k0[0]) * s), r.y * (k0[1] + (k1[1] - k0[1]) * s), r.z * (k0[2] + (k1[2] - k0[2]) * s));
    r.addScaledVector(d, (a * len2) / len).applyQuaternion(q);
    out.set(H[0] + r.x, H[1] + r.y, H[2] + r.z);
  };
}

/**
 * The full MakeHuman body for a figure, retargeted from MakeHuman's A-pose onto the
 * figure's T-pose bones. Lengths follow the bones; girth follows the tube radii relative
 * to the reference adult (so mass, muscle, sex, age, shoulder and hip all show), and a
 * small chest morph follows sex. Hands and feet come from makeHumanParts.
 */
export function makeHumanBody(segments: Segment[], params: BodyParams, boneIndex: Map<string, number>): PlacedPart {
  const body = decode(MH_BODY);
  const meta = body.meta as { ref: Record<string, [V3, V3]>; breast: string };
  const breast = bytes(meta.breast);
  const cur = new Map(segments.map((s) => [s.name, s]));
  const ref = refLayout(cur.has("hallux1.L"));
  const get = (m: Map<string, Segment>, n: string) => m.get(n) as Segment;
  const iso = (k: number): V3 => [k, k, k];
  const girth = (n: string, end: 0 | 1) => {
    const a = get(cur, n);
    const b = get(ref, n);
    return end === 0 ? ratio(a.rx0 + a.rz0, b.rx0 + b.rz0) : ratio(a.rx1 + a.rz1, b.rx1 + b.rz1);
  };
  const maps = new Map<string, ReturnType<typeof segmentMap>>();
  const torso = segmentMap(
    meta.ref.torso[0],
    meta.ref.torso[1],
    vec(get(cur, "upperLeg.L").head),
    vec(get(cur, "chest").tail),
    [ratio(get(cur, "hips").rx0, get(ref, "hips").rx0), 1, ratio(get(cur, "hips").rz0, get(ref, "hips").rz0)],
    [ratio(get(cur, "chest").rx1, get(ref, "chest").rx1), 1, ratio(get(cur, "chest").rz1, get(ref, "chest").rz1)],
  );
  for (const n of ["hips", "spine", "abdomen", "chest"]) maps.set(n, torso);
  const head = segmentMap(
    meta.ref.head[0],
    meta.ref.head[1],
    vec(get(cur, "neck").head),
    vec(get(cur, "head").tail),
    iso(girth("neck", 0)),
    [ratio(get(cur, "head").rx0, get(ref, "head").rx0), 1, ratio(get(cur, "head").rz0, get(ref, "head").rz0)],
  );
  maps.set("neck", head);
  maps.set("head", head);
  for (const side of ["L", "R"]) {
    for (const b of ["upperArm", "lowerArm", "hand", "upperLeg", "lowerLeg", "foot"]) {
      const n = b + "." + side;
      const [h, t] = meta.ref[n];
      const s = get(cur, n);
      const k0 = b === "hand" || b === "foot" ? 1 : girth(n, 0);
      const k1 = b === "hand" || b === "foot" ? 1 : girth(n, 1);
      maps.set(n, segmentMap(h, t, vec(s.head), vec(s.tail), iso(k0), iso(k1)));
    }
  }
  // Chest: fuller for female-leaning adults, flatter for male-leaning ones and children.
  const adult = Math.min(1, Math.max(0, (params.age - 11) / 7));
  const chestK = ratio(get(cur, "chest").rz1, get(ref, "chest").rz1);
  const bulge = ((0.5 - params.sex) * 0.05 * adult - 0.01 * (1 - adult)) * chestK;

  const count = body.local.length / 3;
  const positions = new Float32Array(count * 3);
  const skinIndex = new Uint16Array(count * 4);
  const skinWeight = new Float32Array(count * 4);
  const bones = body.joints.map((j) => boneIndex.get(j) ?? 0);
  const fns = body.joints.map((j) => maps.get(j) ?? torso);
  const p: V3 = [0, 0, 0];
  const out = new Vector3();
  for (let i = 0; i < count; i++) {
    const bw = breast[i] / 255;
    p[0] = body.local[i * 3];
    p[1] = body.local[i * 3 + 1] - bw * bulge * 0.35;
    p[2] = body.local[i * 3 + 2] + bw * bulge;
    let x = 0;
    let y = 0;
    let z = 0;
    for (let k = 0; k < 4; k++) {
      const w = body.skinWeight[i * 4 + k] / 255;
      const j = body.skinIndex[i * 4 + k];
      skinIndex[i * 4 + k] = w > 0 ? bones[j] : 0;
      skinWeight[i * 4 + k] = w;
      if (w <= 0) continue;
      fns[j](p, out);
      x += out.x * w;
      y += out.y * w;
      z += out.z * w;
    }
    positions[i * 3] = x;
    positions[i * 3 + 1] = y;
    positions[i * 3 + 2] = z;
  }
  const index = new Uint32Array(body.index);
  return { key: "body", positions, normals: computeNormals(positions, index), skinIndex, skinWeight, index };
}
