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
