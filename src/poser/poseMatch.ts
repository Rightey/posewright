/**
 * Turn MediaPipe world landmarks into Posewright joint angles.
 *
 * World landmarks are metres, origin between the hips. Image x grows to the
 * right and image y grows down; a smaller z is closer to the camera. Figure
 * space is the rest pose: +X is the figure's left, +Y is up, +Z is forward.
 * Bone lengths stay as they are. Only the direction of each bone is matched,
 * and a joint is left untouched when MediaPipe is not confident about it.
 */

import { Euler, Quaternion, Vector3 } from "three";
import { clampEuler, nearestEuler, type Pose } from "./pose.ts";
import type { EulerDeg } from "./types.ts";

export type MpLandmark = { x: number; y: number; z: number; visibility?: number; presence?: number };

const NOSE = 0;
const L_EAR = 7;
const R_EAR = 8;
const L_SHOULDER = 11;
const R_SHOULDER = 12;
const L_ELBOW = 13;
const R_ELBOW = 14;
const L_WRIST = 15;
const R_WRIST = 16;
const L_PINKY = 17;
const R_PINKY = 18;
const L_INDEX = 19;
const R_INDEX = 20;
const L_HIP = 23;
const R_HIP = 24;
const L_KNEE = 25;
const R_KNEE = 26;
const L_ANKLE = 27;
const R_ANKLE = 28;
const L_FOOT = 31;
const R_FOOT = 32;

const SEEN = 0.35;
const DEG = 180 / Math.PI;

const PARENT: Record<string, string | null> = {
  hips: null,
  spine: "hips",
  abdomen: "spine",
  chest: "abdomen",
  neck: "chest",
  head: "neck",
  "upperArm.L": "chest",
  "lowerArm.L": "upperArm.L",
  "hand.L": "lowerArm.L",
  "upperArm.R": "chest",
  "lowerArm.R": "upperArm.R",
  "hand.R": "lowerArm.R",
  "upperLeg.L": "hips",
  "lowerLeg.L": "upperLeg.L",
  "foot.L": "lowerLeg.L",
  "upperLeg.R": "hips",
  "lowerLeg.R": "upperLeg.R",
  "foot.R": "lowerLeg.R",
};

const UP = new Vector3(0, 1, 0);
const DOWN = new Vector3(0, -1, 0);
const LEFT = new Vector3(1, 0, 0);
const RIGHT = new Vector3(-1, 0, 0);
const FOOT_REST = new Vector3(0, -0.25, 1).normalize();
/** Where the child bone sits when the hinge is flexed, in the parent's rest frame. */
const ARM_BEND = new Vector3(0, 0, 1);
const LEG_BEND = new Vector3(0, 0, -1);

/**
 * Swing aims the bone. Twist then turns it so the hinge bends toward `toward`
 * (the forearm or the shin). A straight limb has no bend to follow, and is left alone.
 */
function twistBend(swing: Quaternion, rest: Vector3, bendRef: Vector3, toward: Vector3): Quaternion {
  const boneDir = rest.clone().normalize().applyQuaternion(swing);
  const current = bendRef.clone().applyQuaternion(swing);
  current.addScaledVector(boneDir, -current.dot(boneDir));
  const desired = toward.clone();
  desired.addScaledVector(boneDir, -desired.dot(boneDir));
  // A nearly straight limb has no reliable bend direction. Twisting it spins the joint.
  if (current.lengthSq() < 1e-6 || desired.length() < toward.length() * 0.25) return swing;
  const twist = new Quaternion().setFromUnitVectors(current.normalize(), desired.normalize());
  return twist.multiply(swing);
}

/** Figure-space points. Flips Y if the shoulders come out below the hips. */
export function landmarksToFigure(landmarks: readonly MpLandmark[]): Vector3[] | null {
  if (landmarks.length < 33) return null;
  const convert = (flipY: boolean) =>
    landmarks.map((p) => new Vector3(p.x, flipY ? -p.y : p.y, -p.z));
  let pts = convert(true);
  const shoulderY = (pts[L_SHOULDER].y + pts[R_SHOULDER].y) / 2;
  const hipY = (pts[L_HIP].y + pts[R_HIP].y) / 2;
  if (shoulderY < hipY) pts = convert(false);
  return pts;
}

function seen(landmarks: readonly MpLandmark[], index: number): boolean {
  const p = landmarks[index];
  if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y) || !Number.isFinite(p.z)) return false;
  const visibility = p.visibility ?? 1;
  const presence = p.presence ?? 1;
  return visibility >= SEEN && presence >= SEEN;
}

/**
 * Joints to write onto the figure. Null when neither the shoulders nor the
 * hips were seen, so the caller can leave the pose alone. A waist-up photo
 * still poses the arms and leaves the legs untouched. Fingers and toes are
 * never included: this model does not see them.
 *
 * `image`, when present, is the flat landmarks. Their x and y replace the
 * world x and y so the pose matches the photo, and the world z keeps the
 * front-to-back bend. `aspect` is image width divided by height.
 */
export function poseFromWorldLandmarks(
  landmarks: readonly MpLandmark[],
  previous: Pose = {},
  image?: { landmarks: readonly MpLandmark[]; aspect: number },
): Partial<Pose> | null {
  const shoulders = seen(landmarks, L_SHOULDER) && seen(landmarks, R_SHOULDER);
  const hips = seen(landmarks, L_HIP) && seen(landmarks, R_HIP);
  if (!shoulders && !hips) return null;
  const pts = figurePoints(landmarks, image);
  if (!pts) return null;

  const locals = new Map<string, Quaternion>();
  const out: Partial<Pose> = {};

  const worldOf = (name: string): Quaternion => {
    const chain: string[] = [];
    let cursor: string | null = name;
    while (cursor) {
      chain.push(cursor);
      cursor = PARENT[cursor];
    }
    chain.reverse();
    const q = new Quaternion();
    for (const bone of chain) q.multiply(locals.get(bone) ?? new Quaternion());
    return q;
  };

const setBone = (name: string, rest: Vector3, worldDir: Vector3, bend?: { ref: Vector3; toward: Vector3 }) => {
    if (worldDir.lengthSq() < 1e-8) return;
    const parent = PARENT[name];
    const parentQ = parent ? worldOf(parent) : new Quaternion();
    const localDir = worldDir.clone().normalize().applyQuaternion(parentQ.clone().invert());
    if (localDir.lengthSq() < 1e-8) return;
    let swing = new Quaternion().setFromUnitVectors(rest.clone().normalize(), localDir.normalize());
    if (bend) {
      const localBend = bend.toward.clone().applyQuaternion(parentQ.clone().invert());
      swing = twistBend(swing, rest, bend.ref, localBend);
    }
    const euler = new Euler().setFromQuaternion(swing, "XYZ");
    const raw = { x: euler.x * DEG, y: euler.y * DEG, z: euler.z * DEG };
    const prev: EulerDeg = previous[name] ?? { x: 0, y: 0, z: 0 };
    const clamped = clampEuler(name, nearestEuler(raw, prev));
    locals.set(name, new Quaternion().setFromEuler(new Euler(clamped.x / DEG, clamped.y / DEG, clamped.z / DEG, "XYZ")));
    out[name] = clamped;
  };

  const dir = (from: number, to: number): Vector3 | null => {
    if (!seen(landmarks, from) || !seen(landmarks, to)) return null;
    return new Vector3().subVectors(pts[to], pts[from]);
  };

  const shoulderMid = shoulders ? pts[L_SHOULDER].clone().add(pts[R_SHOULDER]).multiplyScalar(0.5) : null;
  const hipMid = hips ? pts[L_HIP].clone().add(pts[R_HIP]).multiplyScalar(0.5) : null;
  if (shoulderMid && hipMid) {
    const torso = new Vector3().subVectors(shoulderMid, hipMid);
    if (torso.lengthSq() > 1e-8) {
    const full = new Quaternion().setFromUnitVectors(UP, torso.clone().normalize());
    const part = new Quaternion().slerp(full, 1 / 3);
    const euler = new Euler().setFromQuaternion(part, "XYZ");
    const raw = { x: euler.x * DEG, y: euler.y * DEG, z: euler.z * DEG };
    for (const name of ["spine", "abdomen", "chest"]) {
      const prev = previous[name] ?? { x: 0, y: 0, z: 0 };
      const clamped = clampEuler(name, nearestEuler(raw, prev));
      locals.set(name, new Quaternion().setFromEuler(new Euler(clamped.x / DEG, clamped.y / DEG, clamped.z / DEG, "XYZ")));
      out[name] = clamped;
    }
    }
  }

  if (shoulderMid) {
    const ear = (index: number): Vector3 | null => (seen(landmarks, index) ? pts[index] : null);
    const leftEar = ear(L_EAR);
    const rightEar = ear(R_EAR);
    const earMid =
      leftEar && rightEar
        ? leftEar.clone().add(rightEar).multiplyScalar(0.5)
        : (leftEar ?? rightEar ?? (seen(landmarks, NOSE) ? pts[NOSE] : null));
    if (earMid) setBone("neck", UP, new Vector3().subVectors(earMid, shoulderMid));

    if (seen(landmarks, NOSE) && leftEar && rightEar && earMid) {
      const look = new Vector3().subVectors(pts[NOSE], earMid);
      look.applyQuaternion(worldOf("neck").clone().invert());
      if (look.lengthSq() > 1e-8) {
        const raw = {
          x: Math.atan2(-look.y, Math.max(0.05, look.z)) * DEG,
          y: Math.atan2(look.x, Math.max(0.05, look.z)) * DEG,
          z: 0,
        };
        const prev = previous.head ?? { x: 0, y: 0, z: 0 };
        const clamped = clampEuler("head", nearestEuler(raw, prev));
        locals.set("head", new Quaternion().setFromEuler(new Euler(clamped.x / DEG, clamped.y / DEG, clamped.z / DEG, "XYZ")));
        out.head = clamped;
      }
    }

    const limb = (side: "L" | "R", shoulder: number, elbow: number, wrist: number, index: number, pinky: number, restArm: Vector3) => {
      const upper = dir(shoulder, elbow);
      const lower = dir(elbow, wrist);
      if (upper) setBone(`upperArm.${side}`, restArm, upper, lower ? { ref: ARM_BEND, toward: lower } : undefined);
      if (lower) setBone(`lowerArm.${side}`, restArm, lower);
      if (seen(landmarks, wrist) && (seen(landmarks, index) || seen(landmarks, pinky))) {
        const tip = new Vector3();
        let n = 0;
        if (seen(landmarks, index)) {
          tip.add(pts[index]);
          n++;
        }
        if (seen(landmarks, pinky)) {
          tip.add(pts[pinky]);
          n++;
        }
        tip.multiplyScalar(1 / n);
        setBone(`hand.${side}`, restArm, tip.sub(pts[wrist]));
      }
    };
    limb("L", L_SHOULDER, L_ELBOW, L_WRIST, L_INDEX, L_PINKY, LEFT);
    limb("R", R_SHOULDER, R_ELBOW, R_WRIST, R_INDEX, R_PINKY, RIGHT);
  }

  if (hips) {
    const leg = (side: "L" | "R", hip: number, knee: number, ankle: number, foot: number) => {
      const thigh = dir(hip, knee);
      const shin = dir(knee, ankle);
      if (thigh) setBone(`upperLeg.${side}`, DOWN, thigh, shin ? { ref: LEG_BEND, toward: shin } : undefined);
      if (shin) setBone(`lowerLeg.${side}`, DOWN, shin);
      const toes = dir(ankle, foot);
      if (toes) setBone(`foot.${side}`, FOOT_REST, toes);
    };
    leg("L", L_HIP, L_KNEE, L_ANKLE, L_FOOT);
    leg("R", R_HIP, R_KNEE, R_ANKLE, R_FOOT);
  }

  return Object.keys(out).length > 0 ? out : null;
}

/**
 * Prefer the photo's flat landmarks for left-right and up-down, and keep the
 * world depth. Falls back to the world points when the photo has no scale.
 */
function figurePoints(
  world: readonly MpLandmark[],
  image: { landmarks: readonly MpLandmark[]; aspect: number } | undefined,
): Vector3[] | null {
  const worldPts = landmarksToFigure(world);
  if (!worldPts || !image || image.landmarks.length < 33 || !(image.aspect > 0)) return worldPts;
  const pair =
    seen(world, L_SHOULDER) && seen(world, R_SHOULDER)
      ? [L_SHOULDER, R_SHOULDER]
      : seen(world, L_HIP) && seen(world, R_HIP)
        ? [L_HIP, R_HIP]
        : null;
  if (!pair) return worldPts;
  const [a, b] = pair;
  const span = worldPts[a].distanceTo(worldPts[b]);
  const dx = (image.landmarks[a].x - image.landmarks[b].x) * image.aspect;
  const dy = image.landmarks[a].y - image.landmarks[b].y;
  const imageSpan = Math.hypot(dx, dy);
  if (span < 1e-4 || imageSpan < 1e-4) return worldPts;
  const scale = span / imageSpan;
  const midX = ((image.landmarks[a].x + image.landmarks[b].x) / 2) * image.aspect;
  const midY = (image.landmarks[a].y + image.landmarks[b].y) / 2;
  const mid = worldPts[a].clone().add(worldPts[b]).multiplyScalar(0.5);
  return image.landmarks.map((p, i) => new Vector3((p.x * image.aspect - midX) * scale + mid.x, (midY - p.y) * scale + mid.y, worldPts[i].z));
}
