import { Bone, Euler, Object3D, Quaternion, Vector3 } from "three";
import { layoutFigure } from "./proportions.ts";
import type { BodyParams, EulerDeg } from "./types.ts";
import type { Pose } from "./pose.ts";
import type { MpLandmark } from "./poseMatch.ts";

export const TEST_BODY: BodyParams = { sex: 0.5, age: 30, heightCm: 170, mass: 0.5, muscle: 0.5, shoulder: 1, hip: 1, torso: 1, leg: 1 };

type Rig = { root: Bone; bones: Map<string, Bone>; rest: Map<string, Vector3> };

export function buildRig(params: BodyParams = TEST_BODY): Rig {
  const segs = layoutFigure(params, true);
  const by = new Map(segs.map((s) => [s.name, s]));
  const origin = (name: string) => {
    if (name === "hips") {
      const leg = by.get("upperLeg.L") ?? by.get("upperLeg.R");
      if (leg) return leg.head;
    }
    return by.get(name)!.head;
  };
  const bones = new Map<string, Bone>();
  for (const s of segs) {
    const b = new Bone();
    b.name = s.name;
    bones.set(s.name, b);
  }
  let root: Bone | null = null;
  for (const s of segs) {
    const b = bones.get(s.name)!;
    if (s.parent) {
      bones.get(s.parent)!.add(b);
      const p = origin(s.parent);
      const o = origin(s.name);
      b.position.set(o.x - p.x, o.y - p.y, o.z - p.z);
    } else {
      root = b;
      const o = origin(s.name);
      b.position.set(o.x, o.y, o.z);
    }
  }
  const rest = new Map<string, Vector3>();
  for (const s of segs) rest.set(s.name, new Vector3(s.tail.x, s.tail.y, s.tail.z));
  return { root: root!, bones, rest };
}

export type Joints = Record<string, Vector3>;

/** Joint positions in figure space after applying a pose. */
export function posedJoints(pose: Pose, params: BodyParams = TEST_BODY): Joints {
  const rig = buildRig(params);
  const e = new Euler();
  for (const [name, bone] of rig.bones) {
    const a: EulerDeg = pose[name] ?? { x: 0, y: 0, z: 0 };
    e.set((a.x * Math.PI) / 180, (a.y * Math.PI) / 180, (a.z * Math.PI) / 180, "XYZ");
    bone.quaternion.setFromEuler(e);
  }
  const holder = new Object3D();
  holder.add(rig.root);
  holder.updateWorldMatrix(true, true);
  const out: Joints = {};
  for (const [name, bone] of rig.bones) {
    const p = new Vector3();
    bone.getWorldPosition(p);
    out[name] = p;
  }
  // tails
  for (const [name, bone] of rig.bones) {
    const tail = rig.rest.get(name)!.clone();
    const head = new Vector3();
    // rest tail relative to bone origin
    const seg = layoutFigure(params, true).find((s) => s.name === name)!;
    const o = name === "hips" ? (layoutFigure(params, true).find((s) => s.name === "upperLeg.L")?.head ?? seg.head) : seg.head;
    tail.set(seg.tail.x - o.x, seg.tail.y - o.y, seg.tail.z - o.z);
    tail.applyQuaternion(bone.getWorldQuaternion(new Quaternion())).add(bone.getWorldPosition(head));
    out[name + ".tail"] = tail;
  }
  return out;
}

export type Fig = { x: number; y: number; z: number };

/** MediaPipe-style landmarks from figure-space points (figure: +X left, +Y up, +Z forward). */
export function mpFromFigure(points: Record<number, Fig>, visibility = 1): MpLandmark[] {
  const lm: MpLandmark[] = Array.from({ length: 33 }, () => ({ x: 0, y: 0, z: 0, visibility: 0 }));
  for (const [k, p] of Object.entries(points)) lm[Number(k)] = { x: p.x, y: -p.y, z: -p.z, visibility };
  return lm;
}

/** Orthographic image landmarks from figure-space points, as a camera facing the figure would see them. */
export function imageFromFigure(points: Record<number, Fig>, aspect = 1, scale = 0.5, visibility = 1): MpLandmark[] {
  const lm: MpLandmark[] = Array.from({ length: 33 }, () => ({ x: 0.5, y: 0.5, z: 0, visibility: 0 }));
  for (const [k, p] of Object.entries(points)) {
    lm[Number(k)] = { x: 0.5 + (p.x * scale) / aspect, y: 0.5 - p.y * scale, z: -p.z * scale, visibility };
  }
  return lm;
}

/**
 * MediaPipe pose_landmarker_full output for a real photo (1278 x 2289 px): a
 * woman standing front-on in a wide A-shaped stance, right hand hanging, left
 * hand in her pocket with the elbow out. Only the numbers are stored, never the
 * photo. Rows are x, y, z, visibility.
 */
export const WIDE_STANCE_ASPECT = 1278 / 2289;
const WIDE_STANCE_IMAGE_ROWS: readonly (readonly number[])[] = [
  [0.4656, 0.1207, -1.1894, 1],
  [0.4775, 0.1028, -1.1412, 0.9999],
  [0.4858, 0.103, -1.1413, 0.9999],
  [0.4959, 0.1034, -1.1413, 0.9999],
  [0.4393, 0.1026, -1.1427, 0.9999],
  [0.4231, 0.1027, -1.1428, 0.9999],
  [0.4079, 0.1034, -1.1428, 0.9999],
  [0.5047, 0.1128, -0.7862, 0.9998],
  [0.3752, 0.1137, -0.7933, 0.9998],
  [0.4809, 0.1433, -1.0519, 1],
  [0.4284, 0.1435, -1.054, 1],
  [0.6257, 0.2201, -0.5513, 1],
  [0.2534, 0.2434, -0.4869, 0.9999],
  [0.7052, 0.3598, -0.4278, 0.9908],
  [0.2124, 0.4043, -0.2949, 0.9733],
  [0.6013, 0.4587, -0.745, 0.9708],
  [0.1877, 0.5307, -0.5522, 0.9338],
  [0.5858, 0.4931, -0.8521, 0.9349],
  [0.1842, 0.572, -0.6507, 0.8897],
  [0.5556, 0.4792, -0.9404, 0.9361],
  [0.2034, 0.5738, -0.7567, 0.8943],
  [0.5503, 0.4665, -0.7824, 0.9253],
  [0.2104, 0.5608, -0.6022, 0.8902],
  [0.5219, 0.5017, 0.0006, 0.9995],
  [0.3146, 0.5024, -0.0008, 0.9995],
  [0.6125, 0.6905, -0.0614, 0.9914],
  [0.3343, 0.6984, -0.0129, 0.9925],
  [0.6843, 0.8953, 0.2587, 0.9913],
  [0.3927, 0.8881, 0.4047, 0.9899],
  [0.657, 0.9293, 0.2621, 0.912],
  [0.4146, 0.9088, 0.4194, 0.8911],
  [0.782, 0.9667, -0.1646, 0.9801],
  [0.3725, 0.966, 0.0187, 0.9784],
];
const WIDE_STANCE_WORLD_ROWS: readonly (readonly number[])[] = [
  [0.0343, -0.5884, -0.3638, 1],
  [0.04, -0.6266, -0.3492, 0.9999],
  [0.0404, -0.6272, -0.3485, 0.9999],
  [0.0404, -0.6276, -0.3486, 0.9999],
  [0.0071, -0.6221, -0.3497, 0.9999],
  [0.0074, -0.6228, -0.3506, 0.9999],
  [0.0073, -0.6241, -0.3496, 0.9999],
  [0.0886, -0.6224, -0.2362, 0.9998],
  [-0.0595, -0.6119, -0.2474, 0.9998],
  [0.0577, -0.5677, -0.3222, 1],
  [0.0142, -0.5632, -0.3244, 1],
  [0.1897, -0.4543, -0.1626, 1],
  [-0.153, -0.4286, -0.173, 0.9999],
  [0.2306, -0.2345, -0.1521, 0.9908],
  [-0.2002, -0.1649, -0.1258, 0.9733],
  [0.1711, -0.046, -0.2581, 0.9708],
  [-0.214, 0.0639, -0.2078, 0.9338],
  [0.1496, 0.0305, -0.29, 0.9349],
  [-0.2143, 0.1466, -0.2328, 0.8897],
  [0.1123, 0.0176, -0.3162, 0.9361],
  [-0.196, 0.1328, -0.2602, 0.8943],
  [0.1489, -0.0366, -0.2669, 0.9253],
  [-0.1978, 0.0761, -0.2214, 0.8902],
  [0.1166, -0.004, 0.0079, 0.9995],
  [-0.1169, 0.0033, -0.0065, 0.9995],
  [0.1683, 0.3986, -0.0114, 0.9914],
  [-0.0589, 0.392, 0.0098, 0.9925],
  [0.2753, 0.7506, 0.088, 0.9913],
  [0.0053, 0.731, 0.1248, 0.9899],
  [0.2931, 0.7958, 0.0897, 0.912],
  [0.0098, 0.7766, 0.129, 0.8911],
  [0.3481, 0.8473, -0.0262, 0.9801],
  [-0.0265, 0.8455, 0.016, 0.9784],
];
const rows = (r: readonly (readonly number[])[]): MpLandmark[] => r.map(([x, y, z, visibility]) => ({ x, y, z, visibility }));
export const WIDE_STANCE_IMAGE: readonly MpLandmark[] = rows(WIDE_STANCE_IMAGE_ROWS);
export const WIDE_STANCE_WORLD: readonly MpLandmark[] = rows(WIDE_STANCE_WORLD_ROWS);
