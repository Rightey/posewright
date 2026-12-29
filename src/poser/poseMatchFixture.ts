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

/**
 * MediaPipe output for a second real photo (1088 x 1920 px, wide-angle): a burly man
 * in a diner throwing a right punch straight at the camera, his fist huge in the
 * foreground and his left fist low by his side, leaning forward a little. His legs
 * are hidden behind the counter. Only the numbers are stored, never the photo.
 * Rows are x, y, z, visibility, presence.
 *
 * PUNCH_* is what Match pose uses now: pose_landmarker_full on the top 65% of the
 * photo (a square crop), mapped back to the whole photo, with joints at or below
 * the cut marked unseen. The knees and ankles are guesses inside the coat.
 * PUNCH_FIST_IMAGE is what the padded full-photo try found before: a small
 * upside-down skeleton fitted to the fist, which folded the figure onto all fours.
 */
export const PUNCH_ASPECT = 1088 / 1920;
const PUNCH_IMAGE_ROWS: readonly (readonly number[])[] = [
  [0.6471, 0.2096, -1.0151, 0.9999, 0.9997],
  [0.6878, 0.1908, -0.9814, 0.9999, 0.9992],
  [0.7045, 0.1932, -0.9814, 0.9998, 0.9991],
  [0.7175, 0.1946, -0.9814, 0.9998, 0.9987],
  [0.6277, 0.1785, -1.005, 0.9999, 0.9994],
  [0.6083, 0.1745, -1.005, 0.9998, 0.9992],
  [0.593, 0.1715, -1.005, 0.9998, 0.9989],
  [0.7299, 0.2023, -0.6867, 0.9997, 0.9986],
  [0.5583, 0.1725, -0.8061, 0.9999, 0.9982],
  [0.6589, 0.2417, -0.894, 0.9994, 0.9979],
  [0.5983, 0.2276, -0.9268, 0.9997, 0.9982],
  [0.7159, 0.2859, -0.403, 0.9985, 0.9982],
  [0.4352, 0.2288, -0.6513, 0.9991, 0.9959],
  [0.6678, 0.3887, -0.0806, 0.2325, 0.9737],
  [0.2579, 0.2968, -0.7678, 0.8256, 0.9412],
  [0.681, 0.4514, -0.0455, 0.5285, 0.9543],
  [0.2915, 0.3141, -1.026, 0.803, 0.9239],
  [0.6894, 0.4765, -0.0558, 0.5664, 0.9183],
  [0.294, 0.3253, -1.1017, 0.7835, 0.8824],
  [0.6956, 0.4676, -0.0998, 0.5615, 0.9352],
  [0.3197, 0.3116, -1.1177, 0.7848, 0.9154],
  [0.6743, 0.4581, -0.0655, 0.5889, 0.9499],
  [0.3257, 0.3127, -1.042, 0.7991, 0.939],
  [0.4865, 0.4906, 0.0751, 0.9955, 0.9972],
  [0.3413, 0.4711, -0.0744, 0.9969, 0.9965],
  [0.6016, 0.5544, 0.6745, 0.7835, 0.9684],
  [0.3795, 0.5612, 0.4609, 0.8448, 0.9785],
  [0.5796, 0.6303, 1.2455, 0.6966, 0.8933],
  [0.357, 0.6473, 1.0092, 0, 0],
  [0.5498, 0.6389, 1.296, 0, 0],
  [0.3533, 0.66, 1.0613, 0, 0],
  [0.6244, 0.6968, 1.2581, 0, 0],
  [0.35, 0.7092, 0.9579, 0, 0],
];
const PUNCH_WORLD_ROWS: readonly (readonly number[])[] = [
  [0.2253, -0.3739, -0.4941, 0.9999, 0.9997],
  [0.2499, -0.407, -0.4805, 0.9999, 0.9992],
  [0.2511, -0.4083, -0.4792, 0.9998, 0.9991],
  [0.2505, -0.4083, -0.4795, 0.9998, 0.9987],
  [0.2141, -0.4186, -0.4895, 0.9999, 0.9994],
  [0.2149, -0.4185, -0.4912, 0.9998, 0.9992],
  [0.2154, -0.4202, -0.4897, 0.9998, 0.9989],
  [0.2925, -0.425, -0.3335, 0.9997, 0.9986],
  [0.1399, -0.4716, -0.3855, 0.9999, 0.9982],
  [0.2343, -0.3619, -0.4373, 0.9994, 0.9979],
  [0.1888, -0.3747, -0.4502, 0.9997, 0.9982],
  [0.2807, -0.3052, -0.2094, 0.9985, 0.9982],
  [0.015, -0.3878, -0.3157, 0.9991, 0.9959],
  [0.2392, -0.173, -0.0961, 0.2325, 0.9737],
  [-0.1367, -0.2989, -0.3589, 0.8256, 0.9412],
  [0.2742, -0.039, -0.1147, 0.5285, 0.9543],
  [-0.115, -0.2255, -0.4832, 0.803, 0.9239],
  [0.2781, 0.0146, -0.1246, 0.5664, 0.9183],
  [-0.1061, -0.2032, -0.5073, 0.7835, 0.8824],
  [0.2835, -0.0001, -0.1421, 0.5615, 0.9352],
  [-0.0805, -0.2268, -0.5181, 0.7848, 0.9154],
  [0.2751, -0.0332, -0.1205, 0.5889, 0.9499],
  [-0.1015, -0.2264, -0.4949, 0.7991, 0.939],
  [0.0877, 0.0196, 0.0302, 0.9955, 0.9972],
  [-0.0879, -0.0205, -0.0298, 0.9969, 0.9965],
  [0.1648, 0.2016, 0.2798, 0.7835, 0.9684],
  [-0.0599, 0.2168, 0.2097, 0.8448, 0.9785],
  [0.1659, 0.4015, 0.5913, 0.6966, 0.8933],
  [-0.0914, 0.4413, 0.4971, 0, 0],
  [0.1707, 0.4318, 0.6172, 0, 0],
  [-0.0978, 0.4742, 0.5229, 0, 0],
  [0.2034, 0.5041, 0.6104, 0, 0],
  [-0.0958, 0.5472, 0.4849, 0, 0],
];
const PUNCH_FIST_IMAGE_ROWS: readonly (readonly number[])[] = [
  [0.2712, 0.4307, -0.0272, 0.9913, 0.9459],
  [0.2678, 0.4319, -0.0262, 0.9871, 0.9315],
  [0.2675, 0.4312, -0.0262, 0.9849, 0.9331],
  [0.2672, 0.4306, -0.0262, 0.9831, 0.9325],
  [0.2696, 0.4335, -0.0284, 0.9888, 0.9369],
  [0.2706, 0.434, -0.0284, 0.9865, 0.9348],
  [0.2715, 0.4345, -0.0284, 0.9875, 0.9355],
  [0.2735, 0.4274, -0.0114, 0.9777, 0.9519],
  [0.2784, 0.4323, -0.0206, 0.9887, 0.9645],
  [0.2764, 0.4266, -0.0205, 0.9851, 0.9529],
  [0.2786, 0.4286, -0.0231, 0.9846, 0.9611],
  [0.3052, 0.4118, -0.0082, 0.9615, 0.9378],
  [0.3024, 0.4198, -0.0135, 0.9931, 0.9826],
  [0.3643, 0.4234, -0.011, 0.101, 0.9066],
  [0.3248, 0.4313, -0.0411, 0.0495, 0.9696],
  [0.3967, 0.437, -0.0191, 0.0949, 0.7656],
  [0.333, 0.4457, -0.0611, 0.0635, 0.953],
  [0.405, 0.4407, -0.0263, 0.1454, 0.714],
  [0.3301, 0.4498, -0.0687, 0.0932, 0.9424],
  [0.4006, 0.441, -0.0246, 0.1502, 0.7297],
  [0.3332, 0.4484, -0.0701, 0.0831, 0.9356],
  [0.3969, 0.4392, -0.0193, 0.1454, 0.754],
  [0.3351, 0.4472, -0.0624, 0.0795, 0.9391],
  [0.3589, 0.3636, 0.006, 0.9949, 0.9848],
  [0.3597, 0.3685, -0.0061, 0.9979, 0.9921],
  [0.36, 0.3656, 0.0097, 0.5415, 0.9331],
  [0.4161, 0.3873, -0.0086, 0.9264, 0.9626],
  [0.3225, 0.405, 0.0288, 0.8855, 0.9546],
  [0.407, 0.4314, 0.0129, 0.9393, 0.9508],
  [0.3173, 0.409, 0.0307, 0.778, 0.9515],
  [0.4021, 0.4359, 0.0152, 0.85, 0.9304],
  [0.3092, 0.4212, 0.0193, 0.8499, 0.9058],
  [0.4053, 0.4477, 0.0029, 0.8948, 0.8479],
];
const rows5 = (r: readonly (readonly number[])[]): MpLandmark[] => r.map(([x, y, z, visibility, presence]) => ({ x, y, z, visibility, presence }));
export const PUNCH_IMAGE: readonly MpLandmark[] = rows5(PUNCH_IMAGE_ROWS);
export const PUNCH_WORLD: readonly MpLandmark[] = rows5(PUNCH_WORLD_ROWS);
export const PUNCH_FIST_IMAGE: readonly MpLandmark[] = rows5(PUNCH_FIST_IMAGE_ROWS);
