/**
 * Turn MediaPipe pose landmarks into Posewright joint angles.
 *
 * World landmarks are metres, origin between the hips. Image x grows to the
 * right and image y grows down; a smaller z is closer to the camera. Figure
 * space is the rest pose: +X is the figure's left, +Y is up, +Z is forward.
 *
 * The mapper works in "view space": +X is screen right, +Y is screen up, +Z is
 * toward the camera. The photo's 2D landmarks fix left-right and up-down. Depth
 * comes from the figure's own bone lengths and how much each bone is
 * foreshortened in the photo; MediaPipe's world z is only a weak hint for the
 * sign. Each arm and leg is then solved with the two-bone IK in ik.ts, with the
 * elbow bending back and the knee bending forward unless the photo clearly
 * shows otherwise. Bone lengths are kept, and fingers and toes are never touched.
 */

import { Euler, Matrix4, Quaternion, Vector3 } from "three";
import { solveElbow } from "./ik.ts";
import { clampEuler, nearestEuler, type Pose } from "./pose.ts";
import type { EulerDeg, Vec3 } from "./types.ts";

export type MpLandmark = { x: number; y: number; z: number; visibility?: number; presence?: number };

export type MatchBoneLengths = {
  upperArm: number;
  forearm: number;
  thigh: number;
  shin: number;
  /** Hip midpoint to shoulder midpoint. */
  torso: number;
  shoulderWidth: number;
  hipWidth: number;
  neck: number;
};

export type PoseMatchOptions = {
  /** Flat image landmarks (normalised 0..1). Their x and y drive the match. */
  landmarks?: readonly MpLandmark[];
  /** Image width divided by height. */
  aspect?: number;
  /** The reference overlay is mirrored, so the photo the user sees is flipped left-right. */
  flipX?: boolean;
  /** Viewport camera. right/up/forward are world-space directions; forward is the look direction. */
  camera?: { fov?: number; right?: Vec3; up?: Vec3; forward?: Vec3 };
  /** The figure's own rotation in the scene, degrees, XYZ order. */
  figureRotation?: EulerDeg;
  /** Bone lengths of the selected figure, metres. */
  boneLengths?: Partial<MatchBoneLengths>;
  /** The figure's segments (layoutFigure output). Used for bone lengths when boneLengths is absent. */
  segments?: readonly { name: string; head: Vec3; tail: Vec3 }[];
};

const NOSE = 0;
const L_EYE = 2;
const R_EYE = 5;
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
const L_HEEL = 29;
const R_HEEL = 30;
const L_FOOT = 31;
const R_FOOT = 32;

const SEEN = 0.35;
/**
 * Knees and ankles need more than that. Legs hidden behind a counter or a desk
 * get guessed knees and ankles, often with middling scores; posing from those
 * bends the legs into a crouch or a kneel. A leg below this is left alone.
 */
const LEG_SEEN = 0.5;
/** Most a torso may lean toward or away from the camera on foreshortening alone, degrees. */
const MAX_FORESHORTENED_LEAN = 35;
/** Projected / expected bone length below which foreshortening starts to set depth, and where it fully does. */
const FORE_START = 0.75;
const FORE_FULL = 0.45;
const DEG = 180 / Math.PI;
const RAD = Math.PI / 180;

/** Adult figure, used when the caller does not pass the figure's own lengths. */
const DEFAULT_LENGTHS: MatchBoneLengths = {
  upperArm: 0.335,
  forearm: 0.262,
  thigh: 0.402,
  shin: 0.407,
  torso: 0.522,
  shoulderWidth: 0.354,
  hipWidth: 0.146,
  neck: 0.071,
};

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
const FORWARD = new Vector3(0, 0, 1);
const FOOT_REST = new Vector3(0, -0.25, 1).normalize();

function seenAt(landmarks: readonly MpLandmark[] | undefined, index: number, min: number): boolean {
  const p = landmarks?.[index];
  if (!p) return false;
  return (p.visibility ?? 1) >= min && (p.presence ?? 1) >= min;
}

function seen(landmarks: readonly MpLandmark[] | undefined, index: number): boolean {
  const p = landmarks?.[index];
  if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y) || !Number.isFinite(p.z)) return false;
  const visibility = p.visibility ?? 1;
  const presence = p.presence ?? 1;
  return visibility >= SEEN && presence >= SEEN;
}

/** Figure-space points: (x, -y, -z). */
export function landmarksToFigure(landmarks: readonly MpLandmark[]): Vector3[] | null {
  if (landmarks.length < 33) return null;
  return landmarks.map((p) => new Vector3(p.x, -p.y, -p.z));
}

function lengthsFrom(options: PoseMatchOptions): MatchBoneLengths {
  const out = { ...DEFAULT_LENGTHS };
  const segs = options.segments;
  if (segs && segs.length) {
    const by = new Map(segs.map((s) => [s.name, s]));
    const len = (name: string) => {
      const s = by.get(name);
      if (!s) return null;
      const d = Math.hypot(s.tail.x - s.head.x, s.tail.y - s.head.y, s.tail.z - s.head.z);
      return d > 1e-4 ? d : null;
    };
    const dist = (a: Vec3 | undefined, b: Vec3 | undefined) =>
      a && b ? Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z) : null;
    const ua = len("upperArm.L") ?? len("upperArm.R");
    const fa = len("lowerArm.L") ?? len("lowerArm.R");
    const th = len("upperLeg.L") ?? len("upperLeg.R");
    const sh = len("lowerLeg.L") ?? len("lowerLeg.R");
    const neck = len("neck");
    const sw = dist(by.get("upperArm.L")?.head, by.get("upperArm.R")?.head);
    const hw = dist(by.get("upperLeg.L")?.head, by.get("upperLeg.R")?.head);
    const hipY = by.get("upperLeg.L")?.head.y ?? by.get("upperLeg.R")?.head.y;
    const shY = by.get("chest")?.tail.y;
    if (ua) out.upperArm = ua;
    if (fa) out.forearm = fa;
    if (th) out.thigh = th;
    if (sh) out.shin = sh;
    if (neck) out.neck = neck;
    if (sw && sw > 1e-3) out.shoulderWidth = sw;
    if (hw && hw > 1e-3) out.hipWidth = hw;
    if (hipY !== undefined && shY !== undefined && shY - hipY > 1e-3) out.torso = shY - hipY;
  }
  if (options.boneLengths) {
    for (const [k, v] of Object.entries(options.boneLengths)) {
      if (typeof v === "number" && v > 1e-4) (out as Record<string, number>)[k] = v;
    }
  }
  return out;
}

/** Rotation taking view-space directions into the figure's own frame. */
function viewToFigure(options: PoseMatchOptions): Quaternion {
  const q = new Quaternion();
  const cam = options.camera;
  if (cam?.right && cam.up && cam.forward) {
    const r = new Vector3(cam.right.x, cam.right.y, cam.right.z);
    const u = new Vector3(cam.up.x, cam.up.y, cam.up.z);
    const f = new Vector3(cam.forward.x, cam.forward.y, cam.forward.z).negate();
    if (r.lengthSq() > 1e-8 && u.lengthSq() > 1e-8 && f.lengthSq() > 1e-8) {
      r.normalize();
      u.addScaledVector(r, -u.dot(r)).normalize();
      f.copy(new Vector3().crossVectors(r, u)).normalize();
      const m = new Matrix4().makeBasis(r, u, f);
      q.setFromRotationMatrix(m);
    }
  }
  if (options.figureRotation) {
    const fr = options.figureRotation;
    const fig = new Quaternion().setFromEuler(new Euler(fr.x * RAD, fr.y * RAD, fr.z * RAD, "XYZ"));
    q.premultiply(fig.invert());
  }
  return q;
}

type Pt = { x: number; y: number };

/**
 * Joints to write onto the figure. Null when neither the shoulders nor the
 * hips were seen, so the caller can leave the pose alone. A waist-up photo
 * still poses the arms and leaves the legs untouched. Fingers and toes are
 * never included: this model does not see them.
 *
 * Called as poseFromWorldLandmarks(world, previous, { landmarks, aspect }), and
 * optionally with flipX, camera, figureRotation and boneLengths/segments.
 */
export function poseFromWorldLandmarks(
  landmarks: readonly MpLandmark[],
  previous: Pose = {},
  image?: PoseMatchOptions,
): Partial<Pose> | null {
  if (landmarks.length < 33) return null;
  const options: PoseMatchOptions = image ?? {};
  let img = options.landmarks && options.landmarks.length >= 33 ? options.landmarks : null;
  const aspect = options.aspect && options.aspect > 0 ? options.aspect : 1;
  const flip = options.flipX === true;
  const L = lengthsFrom(options);

  // A mirrored overlay shows the photo flipped left-right. Mirror x and swap the
  // left/right landmark labels, so the figure still faces the camera and the
  // limb on the viewer's left is posed as the figure's left.
  if (flip) {
    const swapSides = (list: readonly MpLandmark[]): MpLandmark[] => {
      const copy = list.map((p) => ({ ...p, x: -p.x }));
      for (let i = 1; i + 1 < Math.min(33, copy.length); i += 2) {
        const t = copy[i];
        copy[i] = copy[i + 1];
        copy[i + 1] = t;
      }
      return copy;
    };
    const swapImage = (list: readonly MpLandmark[]): MpLandmark[] => {
      const copy = list.map((p) => ({ ...p, x: 1 - p.x }));
      for (let i = 1; i + 1 < Math.min(33, copy.length); i += 2) {
        const t = copy[i];
        copy[i] = copy[i + 1];
        copy[i + 1] = t;
      }
      return copy;
    };
    landmarks = swapSides(landmarks);
    if (img) img = swapImage(img);
  }

  // Visibility: a joint counts when either set of landmarks sees it.
  const vis = (i: number) => (img ? seen(img, i) || seen(landmarks, i) : seen(landmarks, i));
  const shoulders = vis(L_SHOULDER) && vis(R_SHOULDER);
  const hipsSeen = vis(L_HIP) && vis(R_HIP);
  if (!shoulders && !hipsSeen) return null;

  // 2D points in view space (x right, y up), in units of image height.
  const p2: Pt[] = [];
  for (let i = 0; i < 33; i++) {
    if (img) {
      const p = img[i];
      const x = p.x;
      p2.push({ x: x * aspect, y: -p.y });
    } else {
      const p = landmarks[i];
      p2.push({ x: p.x, y: -p.y });
    }
  }
  // World points in view space, metres. Only their depth is used, as a hint.
  const w3: Vector3[] = landmarks.map((p) => new Vector3(p.x, -p.y, -p.z));

  const mid = (a: number, b: number): Pt => ({ x: (p2[a].x + p2[b].x) / 2, y: (p2[a].y + p2[b].y) / 2 });
  const d2 = (a: Pt, b: Pt) => Math.hypot(a.x - b.x, a.y - b.y);

  // ---- scale: image units per world metre ----------------------------------
  // Bone lengths come from the person's own world landmarks, so a straight limb
  // stays straight even when the person's proportions differ from the figure.
  const wlen = (a: Vector3, b: Vector3) => a.distanceTo(b);
  const wshMid = w3[L_SHOULDER].clone().add(w3[R_SHOULDER]).multiplyScalar(0.5);
  const whipMid = w3[L_HIP].clone().add(w3[R_HIP]).multiplyScalar(0.5);
  const ratios: number[] = [];
  const ratio = (proj: number, len: number) => {
    if (len > 1e-4 && proj > 1e-6) ratios.push(proj / len);
  };
  const shMid = mid(L_SHOULDER, R_SHOULDER);
  const hipMid = mid(L_HIP, R_HIP);
  if (shoulders && hipsSeen) ratio(d2(shMid, hipMid), wlen(wshMid, whipMid));
  if (shoulders) ratio(d2(p2[L_SHOULDER], p2[R_SHOULDER]), wlen(w3[L_SHOULDER], w3[R_SHOULDER]));
  if (hipsSeen) ratio(d2(p2[L_HIP], p2[R_HIP]), wlen(w3[L_HIP], w3[R_HIP]));
  const seg = (a: number, b: number, ok: boolean) => {
    if (ok) ratio(d2(p2[a], p2[b]), wlen(w3[a], w3[b]));
  };
  seg(L_SHOULDER, L_ELBOW, vis(L_SHOULDER) && vis(L_ELBOW));
  seg(R_SHOULDER, R_ELBOW, vis(R_SHOULDER) && vis(R_ELBOW));
  seg(L_ELBOW, L_WRIST, vis(L_ELBOW) && vis(L_WRIST));
  seg(R_ELBOW, R_WRIST, vis(R_ELBOW) && vis(R_WRIST));
  seg(L_HIP, L_KNEE, hipsSeen && vis(L_KNEE));
  seg(R_HIP, R_KNEE, hipsSeen && vis(R_KNEE));
  seg(L_KNEE, L_ANKLE, vis(L_KNEE) && vis(L_ANKLE));
  seg(R_KNEE, R_ANKLE, vis(R_KNEE) && vis(R_ANKLE));
  if (!ratios.length) return null;
  ratios.sort((a, b) => a - b);
  // The least foreshortened segment gives the scale. Ignore a lone outlier.
  let scale = ratios[ratios.length - 1];
  if (ratios.length >= 3 && scale > ratios[ratios.length - 2] * 1.35) scale = ratios[ratios.length - 2];
  if (!(scale > 1e-9)) return null;

  // Depth magnitude (image units) for a bone whose 3D length is len metres and whose projection is proj.
  const depthOf = (proj: number, len: number) => {
    const full = len * scale;
    const p = Math.min(proj, full);
    return Math.sqrt(Math.max(0, full * full - p * p));
  };

  // Depth for a segment from a to b. A single scale for the whole body cannot
  // fit every bone: in a real photo the person's world bone lengths and the
  // picture disagree by 10-25% (camera height, lens, loose clothes, where the
  // model puts the hip joints). Read purely from foreshortening, that error
  // turns a straight leg into a thigh pointing about 40 degrees toward the
  // camera. So a bone that is only mildly shorter than expected takes its
  // depth from the world landmarks, scaled by its own in-plane length; only a
  // clearly foreshortened bone (well under 80% of its expected length) falls
  // back to foreshortening, which also catches a world z that is too flat.
  const depthSeg = (proj: number, a: Vector3, b: Vector3, len = wlen(a, b)) => {
    const fore = depthOf(proj, len);
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const dzw = Math.abs(b.z - a.z);
    const planar = Math.hypot(dx, dy);
    const full = len * scale;
    let local = scale;
    if (planar > 0.35 * len && proj > 1e-6) local = Math.min(scale * 1.3, Math.max(scale * 0.7, proj / planar));
    const fromWorld = Math.min(full, dzw * local);
    const r = full > 1e-9 ? proj / full : 1;
    const t = Math.min(1, Math.max(0, (FORE_START - r) / (FORE_START - FORE_FULL)));
    return fromWorld + (fore - fromWorld) * t;
  };

  // ---- output helpers ----------------------------------------------------
  const locals = new Map<string, Quaternion>();
  const out: Partial<Pose> = {};
  const toFig = viewToFigure(options);

  const prevLocal = (name: string): Quaternion => {
    const e = previous[name];
    if (!e) return new Quaternion();
    return new Quaternion().setFromEuler(new Euler(e.x * RAD, e.y * RAD, e.z * RAD, "XYZ"));
  };
  const localOf = (name: string) => locals.get(name) ?? prevLocal(name);
  const worldOf = (name: string | null): Quaternion => {
    const chain: string[] = [];
    let cursor: string | null = name;
    while (cursor) {
      chain.push(cursor);
      cursor = PARENT[cursor];
    }
    chain.reverse();
    const q = new Quaternion();
    for (const bone of chain) q.multiply(localOf(bone));
    return q;
  };
  const store = (name: string, local: Quaternion) => {
    const euler = new Euler().setFromQuaternion(local, "XYZ");
    const raw = { x: euler.x * DEG, y: euler.y * DEG, z: euler.z * DEG };
    const prev: EulerDeg = previous[name] ?? { x: 0, y: 0, z: 0 };
    const clamped = clampEuler(name, nearestEuler(raw, prev));
    locals.set(name, new Quaternion().setFromEuler(new Euler(clamped.x * RAD, clamped.y * RAD, clamped.z * RAD, "XYZ")));
    out[name] = clamped;
  };
  /** Write a bone whose orientation in figure space is known. */
  const setWorld = (name: string, world: Quaternion) => {
    const parent = PARENT[name];
    const parentQ = parent ? worldOf(parent) : new Quaternion();
    store(name, parentQ.clone().invert().multiply(world));
  };
  /** Aim a bone along a figure-space direction with the smallest swing. */
  const aimBone = (name: string, rest: Vector3, dirFig: Vector3) => {
    if (dirFig.lengthSq() < 1e-10) return;
    const parent = PARENT[name];
    const parentQ = parent ? worldOf(parent) : new Quaternion();
    const localDir = dirFig.clone().normalize().applyQuaternion(parentQ.clone().invert());
    store(name, new Quaternion().setFromUnitVectors(rest.clone().normalize(), localDir));
  };

  // ---- torso -------------------------------------------------------------
  // Lateral axes in the photo, lifted with foreshortening.
  const lateral = (a: number, b: number, width: number, wa: number, wb: number): Vector3 => {
    const dx = p2[a].x - p2[b].x;
    const dy = p2[a].y - p2[b].y;
    const dz = depthSeg(Math.hypot(dx, dy), w3[wb], w3[wa], width);
    const hint = w3[wa].z - w3[wb].z;
    const sign = Math.abs(hint) > 0.015 ? Math.sign(hint) : 1;
    return new Vector3(dx, dy, dz * sign);
  };

  let chestQ = new Quaternion();
  let pelvisQ = new Quaternion();
  // Lateral axes (right to left) in view space, with depth, for limb depth signs.
  const chestLatV = shoulders
    ? lateral(L_SHOULDER, R_SHOULDER, wlen(w3[L_SHOULDER], w3[R_SHOULDER]), L_SHOULDER, R_SHOULDER)
    : lateral(L_HIP, R_HIP, wlen(w3[L_HIP], w3[R_HIP]), L_HIP, R_HIP);
  const pelvisLatV = hipsSeen
    ? lateral(L_HIP, R_HIP, wlen(w3[L_HIP], w3[R_HIP]), L_HIP, R_HIP)
    : chestLatV.clone();
  const haveTorso = shoulders && hipsSeen;
  if (haveTorso) {
    const shLat = lateral(L_SHOULDER, R_SHOULDER, wlen(w3[L_SHOULDER], w3[R_SHOULDER]), L_SHOULDER, R_SHOULDER);
    const hipLat = lateral(L_HIP, R_HIP, wlen(w3[L_HIP], w3[R_HIP]), L_HIP, R_HIP);
    const up = new Vector3(shMid.x - hipMid.x, shMid.y - hipMid.y, 0);
    const upPlanar = Math.hypot(up.x, up.y);
    let tdz = depthSeg(upPlanar, whipMid, wshMid);
    // A short torso in the photo reads as a lean toward or away from the camera.
    // But a wide-angle lens, a hip guessed too high or a crop also shorten it,
    // so foreshortening alone may lean the torso only so far. A bigger lean
    // needs MediaPipe's own depth to agree.
    const worldLean = Math.abs(wshMid.z - whipMid.z) * scale;
    const leanCap = Math.max(worldLean, upPlanar * Math.tan(MAX_FORESHORTENED_LEAN * RAD));
    if (tdz > leanCap) tdz = leanCap;
    const hintUp = (w3[L_SHOULDER].z + w3[R_SHOULDER].z) / 2 - (w3[L_HIP].z + w3[R_HIP].z) / 2;
    up.z = tdz * (hintUp < -0.04 ? -1 : 1);
    if (up.lengthSq() < 1e-10) up.copy(UP);

    const frame = (lat: Vector3, upHint: Vector3): Quaternion => {
      const x = lat.clone();
      if (x.lengthSq() < 1e-10) x.copy(LEFT);
      x.normalize();
      let y = upHint.clone().addScaledVector(x, -upHint.dot(x));
      if (y.lengthSq() < 1e-8) y = UP.clone().addScaledVector(x, -UP.dot(x));
      if (y.lengthSq() < 1e-8) y = FORWARD.clone().addScaledVector(x, -FORWARD.dot(x));
      y.normalize();
      const z = new Vector3().crossVectors(x, y).normalize();
      y = new Vector3().crossVectors(z, x).normalize();
      return new Quaternion().setFromRotationMatrix(new Matrix4().makeBasis(x, y, z));
    };
    // Chest follows the shoulders; the pelvis follows the hips, sharing the torso direction.
    chestQ = frame(shLat, up);
    pelvisQ = frame(hipLat, up);
  } else if (shoulders) {
    const shLat = lateral(L_SHOULDER, R_SHOULDER, wlen(w3[L_SHOULDER], w3[R_SHOULDER]), L_SHOULDER, R_SHOULDER);
    const x = shLat.clone().normalize();
    let y = UP.clone().addScaledVector(x, -UP.dot(x));
    if (y.lengthSq() < 1e-8) y = FORWARD.clone();
    y.normalize();
    const z = new Vector3().crossVectors(x, y).normalize();
    y = new Vector3().crossVectors(z, x).normalize();
    chestQ = new Quaternion().setFromRotationMatrix(new Matrix4().makeBasis(x, y, z));
    pelvisQ = chestQ.clone();
  } else {
    const hipLat = lateral(L_HIP, R_HIP, wlen(w3[L_HIP], w3[R_HIP]), L_HIP, R_HIP);
    const x = hipLat.clone().normalize();
    let y = UP.clone().addScaledVector(x, -UP.dot(x));
    if (y.lengthSq() < 1e-8) y = FORWARD.clone();
    y.normalize();
    const z = new Vector3().crossVectors(x, y).normalize();
    y = new Vector3().crossVectors(z, x).normalize();
    pelvisQ = new Quaternion().setFromRotationMatrix(new Matrix4().makeBasis(x, y, z));
    chestQ = pelvisQ.clone();
  }

  // Move from view space into the figure's frame (camera orientation and figure rotation).
  chestQ = toFig.clone().multiply(chestQ);
  pelvisQ = toFig.clone().multiply(pelvisQ);
  const chestLat = chestLatV.clone().applyQuaternion(toFig);
  const pelvisLat = pelvisLatV.clone().applyQuaternion(toFig);

  if (haveTorso || hipsSeen) {
    // The pelvis carries the body's turn (yaw). Lean and side bend are shared
    // down the spine, so a pitched torso still bends at the spine.
    const yaw = new Quaternion(0, pelvisQ.y, 0, pelvisQ.w);
    if (yaw.lengthSq() < 1e-8) yaw.identity();
    else yaw.normalize();
    store("hips", yaw);
    const rel = yaw.clone().invert().multiply(chestQ);
    const cuts = [0.25, 0.6];
    const q1 = new Quaternion().slerp(rel, cuts[0]);
    const q12 = new Quaternion().slerp(rel, cuts[1]);
    const parts = [q1, q1.clone().invert().multiply(q12), q12.clone().invert().multiply(rel)];
    ["spine", "abdomen", "chest"].forEach((name, i) => store(name, parts[i]));
  } else {
    // No hips: keep the pelvis and put the shoulder orientation on the spine chain.
    const base = worldOf("hips");
    const rel = base.clone().invert().multiply(chestQ);
    const q1 = new Quaternion().slerp(rel, 1 / 3);
    const q12 = new Quaternion().slerp(rel, 2 / 3);
    const parts = [q1, q1.clone().invert().multiply(q12), q12.clone().invert().multiply(rel)];
    ["spine", "abdomen", "chest"].forEach((name, i) => store(name, parts[i]));
  }

  // Figure-space 2D basis: view axes expressed in figure space, for lifting limbs.
  const vx = new Vector3(1, 0, 0).applyQuaternion(toFig);
  const vy = new Vector3(0, 1, 0).applyQuaternion(toFig);
  const vz = new Vector3(0, 0, 1).applyQuaternion(toFig);
  /** Point from 2D view coords and a view depth, in figure space. */
  const lift = (p: Pt, z: number) => vx.clone().multiplyScalar(p.x).addScaledVector(vy, p.y).addScaledVector(vz, z);
  const viewZ = (v: Vector3) => v.dot(vz);

  // ---- head and neck -----------------------------------------------------
  if (shoulders) {
    const earL = vis(L_EAR);
    const earR = vis(R_EAR);
    if (earL || earR || vis(NOSE)) {
      const headC: Pt =
        earL && earR ? mid(L_EAR, R_EAR) : earL ? p2[L_EAR] : earR ? p2[R_EAR] : p2[NOSE];
      const neckDir = new Vector3(headC.x - shMid.x, headC.y - shMid.y, 0);
      if (neckDir.lengthSq() > 1e-10) aimBone("neck", UP, neckDir.applyQuaternion(toFig));
    }

    if (earL && earR) {
      // Head frame from the ear line (lifted with foreshortening) and the head's up.
      const lat = lateral(L_EAR, R_EAR, Math.max(wlen(w3[L_EAR], w3[R_EAR]), 1e-3), L_EAR, R_EAR).applyQuaternion(toFig);
      const x = lat.clone();
      if (x.lengthSq() > 1e-10) {
        x.normalize();
        let up = UP.clone().applyQuaternion(worldOf("neck"));
        const headC = mid(L_EAR, R_EAR);
        if (vis(NOSE)) {
          const noseUp = new Vector3(p2[NOSE].x - headC.x, p2[NOSE].y - headC.y, 0).applyQuaternion(toFig);
          // keep up from the neck; nose only tells facing
          void noseUp;
        }
        up.addScaledVector(x, -up.dot(x));
        if (up.lengthSq() < 1e-8) up = UP.clone();
        up.normalize();
        const f = new Vector3().crossVectors(x, up).normalize();
        if (vis(NOSE)) {
          const nose = new Vector3(p2[NOSE].x - headC.x, p2[NOSE].y - headC.y, (w3[NOSE].z - (w3[L_EAR].z + w3[R_EAR].z) / 2) * scale).applyQuaternion(toFig);
          if (nose.dot(f) < 0 && Math.abs(nose.dot(f)) > 0.01 * scale) f.negate();
        }
        const y = new Vector3().crossVectors(f, x).normalize();
        const xx = new Vector3().crossVectors(y, f).normalize();
        setWorld("head", new Quaternion().setFromRotationMatrix(new Matrix4().makeBasis(xx, y, f)));
      }
    } else if (vis(NOSE) && vis(L_EYE) && vis(R_EYE)) {
      const lat = new Vector3(p2[L_EYE].x - p2[R_EYE].x, p2[L_EYE].y - p2[R_EYE].y, 0).applyQuaternion(toFig);
      const f = FORWARD.clone().applyQuaternion(chestQ);
      const x = lat.addScaledVector(f, -lat.dot(f));
      if (x.lengthSq() > 1e-8) {
        x.normalize();
        const y = new Vector3().crossVectors(f, x).normalize();
        setWorld("head", new Quaternion().setFromRotationMatrix(new Matrix4().makeBasis(x, y, f)));
      }
    }
  }

  // ---- limbs -------------------------------------------------------------
  type LimbSpec = {
    side: "L" | "R";
    root: number;
    midJoint: number;
    end: number;
    upperName: string;
    lowerName: string;
    len1: number;
    len2: number;
    rest: Vector3;
    pole: Vector3;
    /** Root point to use instead of the landmark (the hip joint centre for legs). */
    rootPt?: Pt;
    rootWorld?: Vector3;
    frame: Quaternion;
    hingeLeftAxis: boolean;
  };

  const solveLimb = (spec: LimbSpec) => {
    const { root, midJoint, end } = spec;
    if (!vis(root) || !vis(end)) return;
    const haveMid = vis(midJoint);
    const wRoot = spec.rootWorld ?? w3[root];
    let l1 = Math.max(1e-4, wlen(wRoot, w3[midJoint])) * scale;
    let l2 = Math.max(1e-4, wlen(w3[midJoint], w3[end])) * scale;
    const S = spec.rootPt ?? p2[root];
    const W = p2[end];
    const E = p2[midJoint];

    // Depth magnitudes from foreshortening.
    let dz1 = 0;
    let dz2 = 0;
    if (haveMid) {
      dz1 = depthSeg(d2(S, E), wRoot, w3[midJoint]);
      dz2 = depthSeg(d2(E, W), w3[midJoint], w3[end]);
      // Solve with the lengths this photo shows, so the IK lands on the
      // detected knee or elbow instead of bending to absorb a length mismatch.
      // The figure keeps its own bone lengths; only directions are written.
      l1 = Math.max(1e-4, Math.hypot(d2(S, E), dz1));
      l2 = Math.max(1e-4, Math.hypot(d2(E, W), dz2));
    }
    const straight = haveMid ? 0 : depthSeg(d2(S, W), wRoot, w3[end], (l1 + l2) / scale);

    const poleAnat = spec.pole.clone().applyQuaternion(spec.frame);
    const fwdBody = FORWARD.clone().applyQuaternion(spec.frame);

    type Cand = { e: Vector3; w: Vector3; score: number };
    const cands: Cand[] = [];
    const s3 = lift(S, 0);
    const rootZ = 0;
    if (haveMid) {
      for (const s1 of [1, -1]) {
        for (const s2 of [1, -1]) {
          const e = lift(E, rootZ + s1 * dz1);
          const w = lift(W, rootZ + s1 * dz1 + s2 * dz2);
          cands.push({ e, w, score: 0 });
          if (dz1 < 1e-6 && s1 < 0) break;
        }
        if (dz2 < 1e-6) {
          // second sign irrelevant; loop still fine but duplicates are harmless
        }
      }
    } else {
      for (const s of [1, -1]) {
        const w = lift(W, s * straight);
        cands.push({ e: s3.clone().lerp(w, 0.5), w, score: 0 });
      }
    }

    const hintMid = haveMid ? w3[midJoint].z - wRoot.z : 0;
    const hintEnd = w3[end].z - wRoot.z;

    // Is the limb straight in the photo? Then a depth bend is unlikely.
    let straight2d = true;
    if (haveMid) {
      const a1 = { x: E.x - S.x, y: E.y - S.y };
      const a2 = { x: W.x - E.x, y: W.y - E.y };
      const n1 = Math.hypot(a1.x, a1.y);
      const n2 = Math.hypot(a2.x, a2.y);
      if (n1 > 0.15 * l1 && n2 > 0.15 * l2) {
        const cross = (a1.x * a2.y - a1.y * a2.x) / (n1 * n2);
        const dot = (a1.x * a2.x + a1.y * a2.y) / (n1 * n2);
        straight2d = Math.abs(cross) < 0.2 && dot > 0;
      }
    }

    // Expected depth direction of a limb held out to the side: follow the shoulder / hip line.
    const lateralAxis = (spec.upperName.startsWith("upperArm") ? chestLat : pelvisLat).clone();
    if (spec.side === "R") lateralAxis.negate();
    const out2 = { x: W.x - S.x, y: W.y - S.y };
    const outLen = Math.hypot(out2.x, out2.y);
    const latLen = Math.hypot(lateralAxis.x, lateralAxis.y);
    let lateralSign = 0;
    if (outLen > 0.2 * (l1 + l2) && latLen > 1e-6) {
      const align = (out2.x * lateralAxis.x + out2.y * lateralAxis.y) / (outLen * latLen);
      if (align > 0.6 && Math.abs(lateralAxis.z) > 0.08 * Math.max(1e-6, lateralAxis.length())) lateralSign = Math.sign(lateralAxis.z);
    }

    let best = cands[0];
    let bestScore = -Infinity;
    for (const c of cands) {
      let score = 0;
      const reach = c.w.distanceTo(s3);
      if (reach > l1 + l2 + 1e-6) score -= ((reach - l1 - l2) / (l1 + l2)) * 6;
      const axis = c.w.clone().sub(s3);
      const bend = c.e.clone().sub(s3);
      if (axis.lengthSq() > 1e-10) bend.addScaledVector(axis, -bend.dot(axis) / axis.lengthSq());
      const bendAmt = bend.length() / Math.max(1e-6, l1);
      const isArm = spec.upperName.startsWith("upperArm");
      // Depth offset of the detected middle joint from the root-end line (world metres).
      let worldOffZ = 0;
      if (haveMid) {
        const wr = wRoot, wm = w3[midJoint], we = w3[end];
        const line = we.clone().sub(wr);
        const off = wm.clone().sub(wr);
        if (line.lengthSq() > 1e-8) off.addScaledVector(line, -off.dot(line) / line.lengthSq());
        worldOffZ = off.z;
      }
      const worldBend = haveMid && straight2d && Math.abs(worldOffZ) > 0.04;
      if (haveMid && straight2d) {
        // Collinear in the photo: prefer the unbent reading, unless world depth
        // shows the middle joint bent toward or away from the camera.
        score -= (worldBend ? 0.4 : 1.5) * bendAmt;
      } else if (haveMid && bendAmt > 0.08) {
        score += 1.2 * bend.clone().normalize().dot(poleAnat.clone().normalize()) * Math.min(1, bendAmt * 3);
      }
      const eDepth = viewZ(c.e) - viewZ(s3);
      const wDepth = viewZ(c.w) - viewZ(s3);
      if (lateralSign !== 0) {
        score += 0.9 * lateralSign * Math.sign(wDepth || eDepth);
      } else {
        // Otherwise prefer the limb toward the body's front.
        const endDepthBody = c.w.clone().sub(s3).dot(fwdBody);
        score += 0.45 * (endDepthBody / Math.max(1e-6, l1 + l2));
      }
      // World z is only a weak hint, never enough to turn a forward reach backward.
      if (haveMid && Math.abs(hintMid) > 0.03) score += 0.08 * Math.sign(hintMid) * Math.sign(eDepth);
      if (Math.abs(hintEnd) > 0.03) score += 0.08 * Math.sign(hintEnd) * Math.sign(wDepth);
      void isArm;
      // A bend straight toward or away from the camera is invisible in 2D.
      // World depth is the only cue for it, so let it choose the bend (not the reach).
      if (worldBend) {
        // Compare how far this candidate bends the middle joint in depth with
        // the world reading, so a nearly straight candidate is not rewarded.
        const candOffZ = bend.dot(vz) / Math.max(1e-9, scale);
        const agree = Math.max(-1, Math.min(1, candOffZ / Math.abs(worldOffZ))) * Math.sign(worldOffZ);
        score += 1.6 * agree;
      }
      c.score = score;
      if (score > bestScore) {
        bestScore = score;
        best = c;
      }
    }

    // Two-bone IK toward the chosen wrist/ankle, pole from anatomy blended with the detected bend.
    const target = best.w.clone();
    const axis = target.clone().sub(s3);
    const dist = axis.length();
    const maxReach = (l1 + l2) * 0.999;
    if (dist > maxReach && dist > 1e-9) target.copy(s3).addScaledVector(axis, maxReach / dist);
    let pole = s3.clone().add(poleAnat.clone().normalize().multiplyScalar(l1));
    if (haveMid) {
      const line = target.clone().sub(s3);
      const off = best.e.clone().sub(s3);
      if (line.lengthSq() > 1e-10) off.addScaledVector(line, -off.dot(line) / line.lengthSq());
      const amt = off.length() / Math.max(1e-6, l1);
      // The solve lengths come from this candidate, so its middle joint is
      // reachable as is: follow even a small detected bend (a knee slightly
      // out to the side), not only a large one.
      if (amt > 0.02) {
        const blend = Math.min(1, (amt - 0.02) / 0.06);
        const anat = poleAnat.clone().normalize();
        const det = off.clone().normalize();
        // Only follow the detected bend when it does not point the opposite way from anatomy,
        // unless it is very clearly bent.
        const agree = det.dot(anat);
        // A bend the photo shows in 2D already fixes which way the joint went, so an
        // opposite detected bend there is a depth mix-up: keep the anatomical bend.
        // A bend hidden in depth (collinear in 2D) may follow the detected side.
        const use = agree > -0.35 || (straight2d && amt > 0.45) ? blend : 0;
        const mixed = anat.multiplyScalar(1 - use).addScaledVector(det, use);
        if (mixed.lengthSq() > 1e-8) pole = s3.clone().add(mixed.normalize().multiplyScalar(l1));
      }
    }
    const elbow = solveElbow(s3, target, l1, l2, pole, new Vector3());
    const upperDir = elbow.clone().sub(s3);
    const lowerDir = target.clone().sub(elbow);
    if (upperDir.lengthSq() < 1e-10 || lowerDir.lengthSq() < 1e-10) return;

    // Upper bone orientation: aim rest direction, twist so the hinge axis is right.
    const parent = PARENT[spec.upperName];
    const parentQ = parent ? worldOf(parent) : new Quaternion();
    const u = upperDir.clone().normalize();
    const f = lowerDir.clone().normalize();
    const hinge = new Vector3().crossVectors(u, f);
    const bendSin = hinge.length();
    const swing = new Quaternion().setFromUnitVectors(spec.rest.clone().normalize(), u.clone().applyQuaternion(parentQ.clone().invert()));
    let upperWorld = parentQ.clone().multiply(swing);
    if (bendSin > 0.2) {
      hinge.normalize();
      // Left elbow flexion is negative local Y, so local Y points opposite to u x f.
      // Right side is mirrored. Knees flex about local X: left and right both positive X, heel toward -Z.
      let desiredY: Vector3;
      if (spec.upperName.startsWith("upperArm")) {
        desiredY = spec.side === "L" ? hinge.clone().negate() : hinge.clone();
      } else {
        // Knee: positive X flexion. shin direction relative to thigh.
        // Thigh down -Y, shin bends heel back: rotation about +X moves -Y toward -Z.
        // thighDir x shinDir: (-Y) x (-Z) = ... compute: (0,-1,0) x (0,0,-1) = (1, 0, 0).
        desiredY = hinge.clone();
      }
      const isLeg = spec.upperName.startsWith("upperLeg");
      const currentAxis = (isLeg ? new Vector3(1, 0, 0) : new Vector3(0, 1, 0)).applyQuaternion(upperWorld);
      const cur = currentAxis.addScaledVector(u, -currentAxis.dot(u));
      const des = desiredY.clone().addScaledVector(u, -desiredY.dot(u));
      if (cur.lengthSq() > 1e-8 && des.lengthSq() > 1e-8) {
        const twist = new Quaternion().setFromUnitVectors(cur.normalize(), des.normalize());
        upperWorld = twist.multiply(upperWorld);
      }
    }
    setWorld(spec.upperName, upperWorld);

    // Lower bone: pure hinge relative to the upper bone when the twist is set; otherwise aim.
    const lowerRest = spec.rest;
    const lowerLocalDir = lowerDir.clone().normalize().applyQuaternion(upperWorld.clone().invert());
    let lowerLocal = new Quaternion().setFromUnitVectors(lowerRest.clone().normalize(), lowerLocalDir);
    if (spec.upperName.startsWith("upperArm")) {
      // Keep the forearm hinge on local Y: flexion sign depends on side.
      const ang = Math.acos(Math.min(1, Math.max(-1, u.dot(f))));
      const flex = spec.side === "L" ? -ang : ang;
      // Only use the hinge if the bend is a real flexion (forearm not twisted sideways badly).
      lowerLocal = new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), flex);
      // If the forearm rest direction is not the same as the upper rest, fall back.
      if (lowerRest.dot(spec.rest) < 0.99) lowerLocal = new Quaternion().setFromUnitVectors(lowerRest.clone().normalize(), lowerLocalDir);
    } else {
      const ang = Math.acos(Math.min(1, Math.max(-1, u.dot(f))));
      lowerLocal = new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), ang);
    }
    store(spec.lowerName, lowerLocal);
    void bendSin;
  };

  if (shoulders) {
    for (const side of ["L", "R"] as const) {
      solveLimb({
        side,
        root: side === "L" ? L_SHOULDER : R_SHOULDER,
        midJoint: side === "L" ? L_ELBOW : R_ELBOW,
        end: side === "L" ? L_WRIST : R_WRIST,
        upperName: "upperArm." + side,
        lowerName: "lowerArm." + side,
        len1: L.upperArm,
        len2: L.forearm,
        rest: side === "L" ? LEFT : RIGHT,
        pole: new Vector3(0, -0.25, -1),
        frame: chestQ,
        hingeLeftAxis: false,
      });
      const wrist = side === "L" ? L_WRIST : R_WRIST;
      const index = side === "L" ? L_INDEX : R_INDEX;
      const pinky = side === "L" ? L_PINKY : R_PINKY;
      if (vis(wrist) && (vis(index) || vis(pinky))) {
        const tip = { x: 0, y: 0 };
        let n = 0;
        for (const i of [index, pinky]) {
          if (!vis(i)) continue;
          tip.x += p2[i].x;
          tip.y += p2[i].y;
          n++;
        }
        tip.x /= n;
        tip.y /= n;
        let tz = 0;
        let tn = 0;
        for (const i of [index, pinky]) {
          if (!vis(i)) continue;
          tz += w3[i].z;
          tn++;
        }
        const dir = new Vector3(tip.x - p2[wrist].x, tip.y - p2[wrist].y, tn ? (tz / tn - w3[wrist].z) * scale : 0);
        if (dir.lengthSq() > 1e-10) aimBone("hand." + side, side === "L" ? LEFT : RIGHT, dir.applyQuaternion(toFig));
      }
    }
  }

  // Legs: skip when hips are hidden, or the legs are not visible or fall outside the photo.
  const inFrame = (i: number) => {
    if (!img) return true;
    const p = img[i];
    return p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1;
  };
  const legVis = (i: number) => (img ? seenAt(img, i, LEG_SEEN) || seenAt(landmarks, i, LEG_SEEN) : seenAt(landmarks, i, LEG_SEEN));
  // The foot has to show too. When the feet are hidden (behind a counter, or
  // below the photo) MediaPipe still places the knees and ankles, squeezed into
  // the visible part with fair scores, and posing from them kneels the figure.
  const footSeen = (heel: number, foot: number) => (legVis(heel) && inFrame(heel)) || (legVis(foot) && inFrame(foot));
  const legSeen = (knee: number, ankle: number, heel: number, foot: number) =>
    legVis(knee) && legVis(ankle) && inFrame(knee) && inFrame(ankle) && footSeen(heel, foot);
  // MediaPipe puts its hip points on the outside of the hips, well wider than
  // the hip joints the figure's thighs turn about. Measuring the thighs from
  // those points loses most of a wide stance (the feet end up close together),
  // so pull them in to the figure's own hip width, keeping the knees and ankles
  // where the photo has them.
  const hipW = wlen(w3[L_HIP], w3[R_HIP]);
  const hipK = hipW > 1e-4 ? Math.min(1, Math.max(0.45, L.hipWidth / hipW)) : 1;
  const hipJoint2D = (i: number): Pt => ({ x: hipMid.x + (p2[i].x - hipMid.x) * hipK, y: hipMid.y + (p2[i].y - hipMid.y) * hipK });
  const hipJointW = (i: number) => whipMid.clone().lerp(w3[i], hipK);
  if (hipsSeen) {
    for (const side of ["L", "R"] as const) {
      const knee = side === "L" ? L_KNEE : R_KNEE;
      const ankle = side === "L" ? L_ANKLE : R_ANKLE;
      const foot = side === "L" ? L_FOOT : R_FOOT;
      if (!legSeen(knee, ankle, side === "L" ? L_HEEL : R_HEEL, foot)) continue;
      solveLimb({
        side,
        root: side === "L" ? L_HIP : R_HIP,
        rootPt: hipJoint2D(side === "L" ? L_HIP : R_HIP),
        rootWorld: hipJointW(side === "L" ? L_HIP : R_HIP),
        midJoint: knee,
        end: ankle,
        upperName: "upperLeg." + side,
        lowerName: "lowerLeg." + side,
        len1: L.thigh,
        len2: L.shin,
        rest: DOWN,
        pole: new Vector3(0, -0.15, 1),
        frame: pelvisQ,
        hingeLeftAxis: true,
      });
      if (vis(foot) && inFrame(foot)) {
        const dir = new Vector3(p2[foot].x - p2[ankle].x, p2[foot].y - p2[ankle].y, (w3[foot].z - w3[ankle].z) * scale);
        const heel = side === "L" ? L_HEEL : R_HEEL;
        if (dir.lengthSq() < 1e-10 && vis(heel)) dir.set(p2[ankle].x - p2[heel].x, p2[ankle].y - p2[heel].y, (w3[ankle].z - w3[heel].z) * scale);
        if (dir.lengthSq() > 1e-10) aimBone("foot." + side, FOOT_REST, dir.applyQuaternion(toFig));
      }
    }
  }

  return Object.keys(out).length > 0 ? out : null;
}
