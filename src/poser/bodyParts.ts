/**
 * The MakeHuman hand and foot parts, chosen per figure by the "Detailed hands" and
 * "Detailed feet" checkboxes. The rest of the figure is always the tube body.
 *
 * The skeleton only changes with "Detailed feet" (toe joints), exactly as before, so
 * the hand choice never changes OpenPose output and the foot choice changes it the
 * same way the old Detailed feet checkbox did.
 *
 * The parts are stored once, for the left side of a default adult (see
 * makehumanParts.data.ts), and are scaled to the figure's proportions and
 * mirrored for the right side here. Everything is embedded, nothing is fetched.
 */
import { MH_FOOT_L, MH_HAND_L, type PackedPart } from "./makehumanParts.data.ts";
import { footSize, type Segment } from "./proportions.ts";
import type { BodyParams } from "./types.ts";

/** Which MakeHuman parts a figure uses. The rest of it is always the tube body. */
export type PartChoice = { hands: boolean; feet: boolean };

/**
 * Reads the two checkboxes, mapping older files:
 * - detailedHands missing: the old "Hands & feet" dropdown decides (tube = off, otherwise on).
 * - the old dropdown set to tube: the feet were tubes too, so detailed feet is read as off.
 * The old detailedBody flag is ignored.
 */
export function partChoice(fig: { detailedHands?: boolean; detailedFeet?: boolean; bodyModel?: unknown }): PartChoice {
  const legacyTube = fig.bodyModel === "tube";
  const hands = typeof fig.detailedHands === "boolean" ? fig.detailedHands : !legacyTube;
  const feet = fig.detailedFeet === true && !legacyTube;
  return { hands, feet };
}

/** Hand segments the MakeHuman hands replace. Their bones stay; only their tube or box surface is skipped. */
export function replacedByHands(name: string): boolean {
  return /^(hand|thumb\d|index\d|middle\d|ring\d|pinky\d)\.[LR]$/.test(name);
}

/** Foot segments the MakeHuman feet replace. */
export function replacedByFeet(name: string): boolean {
  return /^(foot|hallux\d|second\d|third\d|fourth\d|fifth\d)\.[LR]$/.test(name);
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
  key: "handL" | "handR" | "footL" | "footR";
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
export function seamTapers(segments: Segment[], params: BodyParams, choice: PartChoice = { hands: true, feet: true }): Map<string, SeamTaper> {
  const out = new Map<string, SeamTaper>();
  const hand = decode(MH_HAND_L).meta;
  const foot = decode(MH_FOOT_L).meta;
  for (const side of ["L", "R"] as const) {
    const s = handScale(segments, side);
    // Forearm tubes run along X: rx is across the palm (world Z), rz is its thickness (world Y).
    if (choice.hands) out.set(`lowerArm.${side}`, { rx: seam(hand, "halfZ") * s * 1.04, rz: seam(hand, "halfY") * s * 1.04 });
    const f = footScale(segments, params, side);
    // Shin tubes run down -Y: rx is world X, rz is world Z.
    if (choice.feet) out.set(`lowerLeg.${side}`, { rx: seam(foot, "halfX") * f.x * 1.04, rz: seam(foot, "halfZ") * f.z * 1.04 });
  }
  return out;
}

/** Hands and feet for a figure, placed in figure space at the T-pose. */
export function makeHumanParts(
  segments: Segment[],
  params: BodyParams,
  boneIndex: Map<string, number>,
  choice: PartChoice = { hands: true, feet: true },
): PlacedPart[] {
  const hand = decode(MH_HAND_L);
  const foot = decode(MH_FOOT_L);
  const parts: PlacedPart[] = [];
  for (const side of ["L", "R"] as const) {
    const h = seg(segments, `hand.${side}`);
    if (h && choice.hands) {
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
    if (f && choice.feet) {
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
