/**
 * How believable one MediaPipe pose detection is, so Match pose can pick the
 * best of several tries on the same photo.
 *
 * MediaPipe finds the person first and then fits the skeleton inside that box.
 * A big object in the foreground (a fist punched at the camera, a hand, a
 * counter) can fool the first step: the skeleton is then fitted to the object,
 * small and often upside down, with confident scores. Posing the figure from
 * that folds it onto all fours. These checks only use the landmarks, so they
 * run anywhere and never look at the photo.
 */

import type { MpLandmark } from "./poseMatch.ts";

export type DetectionQuality = {
  /** Upright enough and big enough to be the person in the photo. */
  plausible: boolean;
  /** Higher is better. Only compare scores for the same photo. */
  score: number;
  /** Torso (or shoulder span) length as a share of the image height. */
  size: number;
  /** Mean visibility x presence over the head, shoulders, arms and hips. */
  confidence: number;
  /** Angle of the torso from upright in the photo, degrees (0 up, 180 upside down). */
  tilt: number;
  /** Short reasons the detection looks wrong, for logs. */
  issues: string[];
};

/** A torso at least this share of the image height counts as full size. */
export const FULL_SIZE = 0.15;
/** Below this share the skeleton is too small to be the main person. */
export const MIN_SIZE = 0.08;
/** A torso tilted further than this from upright, with the head below the shoulders, is upside down. */
export const MAX_TILT = 110;
/** A torso tilted further than this is upside down wherever the head is. */
export const FLIP_TILT = 135;
/** A detection this good is used as is, without trying other crops or the heavy model. */
export const GOOD_CONFIDENCE = 0.6;

const CORE = [0, 11, 12, 13, 14, 15, 16, 23, 24];

const conf = (p: MpLandmark | undefined) => (p ? (p.visibility ?? 1) * (p.presence ?? 1) : 0);
const seen = (p: MpLandmark | undefined) => !!p && (p.visibility ?? 1) >= 0.35 && (p.presence ?? 1) >= 0.35;

/** Score flat image landmarks (normalised 0..1). aspect is image width / height. */
export function detectionQuality(image: readonly MpLandmark[], aspect = 1): DetectionQuality {
  const issues: string[] = [];
  if (image.length < 33) return { plausible: false, score: -1, size: 0, confidence: 0, tilt: 0, issues: ["too few landmarks"] };
  const P = (i: number) => ({ x: image[i].x * aspect, y: image[i].y });
  const mid = (a: number, b: number) => ({ x: (P(a).x + P(b).x) / 2, y: (P(a).y + P(b).y) / 2 });
  const shoulders = seen(image[11]) && seen(image[12]);
  const hips = seen(image[23]) && seen(image[24]);
  const confidence = CORE.reduce((s, i) => s + conf(image[i]), 0) / CORE.length;

  const sh = mid(11, 12);
  const hp = mid(23, 24);
  const shW = Math.hypot(P(11).x - P(12).x, P(11).y - P(12).y);
  const torso = Math.hypot(sh.x - hp.x, sh.y - hp.y);
  const size = Math.max(shoulders && hips ? torso : 0, shoulders ? shW * 1.4 : 0, hips && !shoulders ? torso : 0);

  // Torso direction in the photo: image y grows down, so "up" is -y.
  let tilt = 0;
  if (shoulders && hips && torso > 1e-6) {
    const cos = -(sh.y - hp.y) / torso;
    tilt = (Math.acos(Math.max(-1, Math.min(1, cos))) * 180) / Math.PI;
  }
  const headSeen = seen(image[0]) || seen(image[7]) || seen(image[8]);
  const head = seen(image[0]) ? P(0) : seen(image[7]) && seen(image[8]) ? mid(7, 8) : seen(image[7]) ? P(7) : P(8);
  const headBelow = headSeen && shoulders && head.y > sh.y;

  if (!shoulders && !hips) issues.push("no shoulders or hips");
  const upsideDown = shoulders && hips ? tilt > FLIP_TILT || (tilt > MAX_TILT && (headBelow || !headSeen)) : headBelow && !hips && head.y - sh.y > shW * 0.5;
  if (upsideDown) issues.push("upside down");
  if (size < MIN_SIZE) issues.push("too small");

  const plausible = (shoulders || hips) && !upsideDown && size >= MIN_SIZE;
  // Size only tells a real person from a small false detection; past full size, confidence decides.
  // People in photos are mostly upright, so a tilted torso costs a little.
  const score = (plausible ? 2 : 0) + Math.min(1, size / FULL_SIZE) + confidence - (0.5 * tilt) / 180;
  return { plausible, score, size, confidence, tilt, issues };
}

/** Good enough to use without trying other crops or the heavy model. */
export function isConfident(q: DetectionQuality): boolean {
  return q.plausible && q.size >= FULL_SIZE * 0.8 && q.confidence >= GOOD_CONFIDENCE;
}

/** Index of the best candidate, or -1 when there is none. */
export function pickDetection(qualities: readonly (DetectionQuality | null)[]): number {
  let best = -1;
  for (let i = 0; i < qualities.length; i++) {
    const q = qualities[i];
    if (!q) continue;
    if (best < 0 || q.score > (qualities[best] as DetectionQuality).score) best = i;
  }
  return best;
}

/** Share of the crop next to a cut edge where joints count as cut off too. */
export const CUT_MARGIN = 0.03;

/**
 * Landmarks from a detection on a crop of the photo, mapped back to the whole
 * photo. Joints that land outside the cropped area were never seen by the
 * model, only guessed, so their visibility and presence drop to zero. So do
 * joints right at an edge the crop cut through the photo (not the photo's own
 * edge): the model squeezes hidden joints up against it.
 */
export function uncropLandmarks(
  points: readonly MpLandmark[],
  box: { x0: number; y0: number; x1: number; y1: number },
  canvas: { offX: number; offY: number; scaleX: number; scaleY: number },
): MpLandmark[] {
  const mx = (box.x1 - box.x0) * CUT_MARGIN;
  const my = (box.y1 - box.y0) * CUT_MARGIN;
  const left = box.x0 > 0 ? box.x0 + mx : box.x0;
  const right = box.x1 < 1 ? box.x1 - mx : box.x1;
  const top = box.y0 > 0 ? box.y0 + my : box.y0;
  const bottom = box.y1 < 1 ? box.y1 - my : box.y1;
  return points.map((p) => {
    const x = (p.x - canvas.offX) * canvas.scaleX + box.x0;
    const y = (p.y - canvas.offY) * canvas.scaleY + box.y0;
    const inside = x >= left && x <= right && y >= top && y <= bottom;
    return inside ? { ...p, x, y } : { ...p, x, y, visibility: 0, presence: 0 };
  });
}
