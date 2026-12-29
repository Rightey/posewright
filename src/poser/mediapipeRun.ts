/**
 * Runs MediaPipe's pose model on one still photo, in the browser.
 * The pose model and its runtime are fetched the first time this is called,
 * not bundled into the page. The photo itself never leaves the browser.
 *
 * pose_landmarker_full is the fast default. When it finds no person, or only a
 * doubtful one (small, upside down or unsure), the photo is tried again on a
 * padded copy (tight crops often fail because the person fills the frame) and
 * on crops of its top part (a big foreground object can fool the person
 * finder), then with the larger pose_landmarker_heavy model, and the most
 * believable result is used.
 */

import type { MpLandmark } from "./poseMatch.ts";
import { detectionQuality, isConfident, pickDetection, uncropLandmarks, type DetectionQuality } from "./poseQuality.ts";

const MODEL_BASE = "https://storage.googleapis.com/mediapipe-models/pose_landmarker";
const MODEL_URL = `${MODEL_BASE}/pose_landmarker_full/float16/1/pose_landmarker_full.task`;
const HEAVY_MODEL_URL = `${MODEL_BASE}/pose_landmarker_heavy/float16/1/pose_landmarker_heavy.task`;

/** Padding on each side, as a share of the image width and height. */
export const RETRY_PADDING = 0.5;

type PoseImage = HTMLImageElement | HTMLCanvasElement;
type RawResult = { worldLandmarks?: MpLandmark[][]; landmarks?: MpLandmark[][] };
type Detect = (image: PoseImage) => RawResult;

export type PoseDetection = {
  world: MpLandmark[];
  image: MpLandmark[];
  aspect: number;
  /** How believable the chosen detection is. */
  quality: DetectionQuality;
  /** Which model and which try found it, for logs. */
  source: string;
};

let loading: Promise<Detect> | null = null;
let loadingHeavy: Promise<Detect> | null = null;

/** Where the MediaPipe runtime (WASM) can come from, tried in order. */
const WASM_BASES = [
  "https://www.gstatic.com/mediapipe/tasks-vision/1.5.0",
  "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.5.0/wasm",
];

/** Load failure with the step that failed, so the panel can say what went wrong. */
export class PoseModelError extends Error {
  readonly step: "runtime" | "model" | "start" | "run";
  /** The request never got an answer: offline, or blocked by the browser or an extension. */
  readonly blocked: boolean;
  constructor(step: "runtime" | "model" | "start" | "run", detail: string, blocked = false) {
    super(detail);
    this.step = step;
    this.blocked = blocked;
    this.name = "PoseModelError";
  }
}

const MODEL_HOST = new URL(MODEL_BASE).host;
const RUNTIME_HOSTS = WASM_BASES.map((b) => new URL(b).host);

/**
 * The panel's message for a pose model that could not load. Plain Firefox and
 * Chromium browsers download the model fine from a local file (file://), so a
 * download that gets no answer at all is usually a script or privacy
 * extension such as NoScript or an ad blocker, or no connection.
 */
export function poseLoadMessage(err: unknown): string {
  const detail = err instanceof Error && err.message ? ` Details: ${err.message.slice(0, 300)}` : "";
  const runtimeBlocked = err instanceof PoseModelError && err.step === "start" && /networkerror|failed to fetch|load|import|script/i.test(err.message);
  if (err instanceof PoseModelError && (err.blocked || runtimeBlocked)) {
    return (
      "Could not download the pose model. If you are online, a browser extension (such as NoScript or an ad blocker) " +
      `is probably blocking ${MODEL_HOST} or ${RUNTIME_HOSTS.join(" / ")}. Allow those sites for this page, or open Posewright in another browser.` +
      detail
    );
  }
  if (err instanceof PoseModelError && err.step === "run") {
    return `The pose model could not run in this browser. Reload the page and try again, or open Posewright in another browser.${detail}`;
  }
  return `Could not load the pose model. Check the connection and try again.${detail}`;
}

function describe(err: unknown): string {
  if (err instanceof Error) return err.message || err.name;
  if (typeof err === "string") return err;
  if (err && typeof err === "object" && "type" in err) return `${String((err as { type: unknown }).type)} event`;
  return String(err);
}

async function fetchBytes(url: string): Promise<Uint8Array> {
  let response: Response;
  try {
    response = await fetch(url, { mode: "cors", credentials: "omit" });
  } catch (err) {
    throw new PoseModelError("model", `download blocked or offline (${describe(err)})`, true);
  }
  if (!response.ok) throw new PoseModelError("model", `download failed (HTTP ${response.status})`);
  return new Uint8Array(await response.arrayBuffer());
}

async function createLandmarker(modelUrl: string): Promise<Detect> {
  let vision: typeof import("@mediapipe/tasks-vision");
  try {
    vision = await import("@mediapipe/tasks-vision");
  } catch (err) {
    throw new PoseModelError("runtime", describe(err));
  }
  // Download the model ourselves so a blocked download is reported clearly
  // and the runtime gets the bytes directly instead of a URL.
  const modelAssetBuffer = await fetchBytes(modelUrl);
  const options = (delegate: "GPU" | "CPU") => ({
    baseOptions: { modelAssetBuffer, delegate },
    runningMode: "IMAGE" as const,
    numPoses: 1,
    minPoseDetectionConfidence: 0.25,
    minPosePresenceConfidence: 0.25,
    minTrackingConfidence: 0.25,
  });
  const failures: string[] = [];
  for (const base of WASM_BASES) {
    const fileset = await vision.FilesetResolver.forVisionTasks(base);
    for (const delegate of ["GPU", "CPU"] as const) {
      try {
        const landmarker = await vision.PoseLandmarker.createFromOptions(fileset, options(delegate));
        return (source: PoseImage) => landmarker.detect(source);
      } catch (err) {
        failures.push(`${new URL(base).host} ${delegate}: ${describe(err)}`);
      }
    }
  }
  throw new PoseModelError("start", failures.join("; "));
}

function imageSize(image: PoseImage): { width: number; height: number } {
  const width = "naturalWidth" in image ? image.naturalWidth : image.width;
  const height = "naturalHeight" in image ? image.naturalHeight : image.height;
  return { width, height };
}

function found(result: RawResult | null): boolean {
  const world = result?.worldLandmarks?.[0];
  const flat = result?.landmarks?.[0];
  return !!world && world.length >= 33 && !!flat && flat.length >= 33;
}

/** Detection calls made and how they failed, for the current detectPose call. */
let runs = 0;
let runErrors: string[] = [];

function run(detect: Detect, image: PoseImage): RawResult | null {
  runs++;
  try {
    return detect(image);
  } catch (err) {
    runErrors.push(describe(err));
    return null;
  }
}

/** Draw the photo centred on a larger canvas with a neutral border around it. */
function paddedCanvas(image: PoseImage, pad: number): { canvas: HTMLCanvasElement; padX: number; padY: number } | null {
  if (typeof document === "undefined") return null;
  const { width, height } = imageSize(image);
  if (!(width > 0 && height > 0)) return null;
  const padX = Math.round(width * pad);
  const padY = Math.round(height * pad);
  const canvas = document.createElement("canvas");
  canvas.width = width + padX * 2;
  canvas.height = height + padY * 2;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.fillStyle = "#808080";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(image, padX, padY, width, height);
  return { canvas, padX: padX / width, padY: padY / height };
}

/**
 * Map normalised landmarks from the padded canvas back to the original image.
 * The padding is the same share on every side, so the padded canvas keeps the
 * image aspect and x and y map the same way. Joints guessed outside the photo
 * can land outside 0..1, just as they can on the raw photo.
 */
export function unpadLandmarks(points: readonly MpLandmark[], padX: number, padY = padX): MpLandmark[] {
  return points.map((p) => ({ ...p, x: p.x * (1 + 2 * padX) - padX, y: p.y * (1 + 2 * padY) - padY }));
}

type Attempt = { label: string; build: (image: PoseImage) => { canvas: PoseImage; unmap: (points: MpLandmark[]) => MpLandmark[] } | null };

const RAW: Attempt = { label: "photo", build: (image) => ({ canvas: image, unmap: (p) => p }) };

const PADDED: Attempt = {
  label: "padded",
  build: (image) => {
    const padded = paddedCanvas(image, RETRY_PADDING);
    if (!padded) return null;
    return { canvas: padded.canvas, unmap: (p) => unpadLandmarks(p, padded.padX, padded.padY) };
  },
};

/** Share of the photo height kept by the top crops. */
export const TOP_CROPS = [0.8, 0.65, 0.5];

/**
 * The top part of the photo on a square canvas. A big object at the bottom of
 * the frame (a counter, a table, a fist punched at the camera) can pull the
 * person finder onto itself; the head and shoulders are nearly always in the
 * upper part. Joints guessed below the crop are marked as not seen.
 */
function topCrop(share: number): Attempt {
  return {
    label: `top ${Math.round(share * 100)}%`,
    build: (image) => {
      if (typeof document === "undefined") return null;
      const { width, height } = imageSize(image);
      if (!(width > 0 && height > 0)) return null;
      const cropH = Math.round(height * share);
      const side = Math.max(width, cropH);
      const offX = Math.round((side - width) / 2);
      const offY = Math.round((side - cropH) / 2);
      const canvas = document.createElement("canvas");
      canvas.width = side;
      canvas.height = side;
      const ctx = canvas.getContext("2d");
      if (!ctx) return null;
      ctx.fillStyle = "#808080";
      ctx.fillRect(0, 0, side, side);
      ctx.drawImage(image, 0, 0, width, cropH, offX, offY, width, cropH);
      const box = { x0: 0, y0: 0, x1: 1, y1: cropH / height };
      const map = { offX: offX / side, offY: offY / side, scaleX: side / width, scaleY: side / height };
      return { canvas, unmap: (p) => uncropLandmarks(p, box, map) };
    },
  };
}

const RETRIES: Attempt[] = [PADDED, ...TOP_CROPS.map(topCrop)];

type Candidate = { world: MpLandmark[]; image: MpLandmark[]; quality: DetectionQuality; model: "full" | "heavy"; label: string };

function attempt(detect: Detect, image: PoseImage, how: Attempt, model: "full" | "heavy", aspect: number): Candidate | null {
  const built = how.build(image);
  if (!built) return null;
  const result = run(detect, built.canvas);
  if (!found(result) || !result) return null;
  const world = result.worldLandmarks![0];
  const flat = built.unmap(result.landmarks![0]);
  return { world, image: flat, quality: detectionQuality(flat, aspect), model, label: how.label };
}

/**
 * Find the person in the photo. The full model on the photo as is comes first,
 * and is used when it gives a confident, upright, full-size skeleton (most
 * photos). Otherwise the photo is also tried padded and as top crops, then
 * with the heavy model, and the most believable detection wins (see
 * poseQuality.ts). Null when no try finds a person.
 */
export async function detectPose(image: PoseImage): Promise<PoseDetection | null> {
  if (!loading) loading = createLandmarker(MODEL_URL);
  let detect: Detect;
  try {
    detect = await loading;
  } catch (err) {
    loading = null;
    throw err instanceof Error ? err : new PoseModelError("start", describe(err));
  }

  runs = 0;
  runErrors = [];
  const { width, height } = imageSize(image);
  const aspect = height > 0 ? width / height : 1;
  const candidates: Candidate[] = [];
  const add = (c: Candidate | null) => {
    if (c) candidates.push(c);
    return c;
  };
  const first = add(attempt(detect, image, RAW, "full", aspect));
  if (!first || !isConfident(first.quality)) {
    for (const how of RETRIES) add(attempt(detect, image, how, "full", aspect));
    // Then the heavy model, loaded only now and kept for later photos.
    try {
      if (!loadingHeavy) loadingHeavy = createLandmarker(HEAVY_MODEL_URL);
      const heavy = await loadingHeavy;
      for (const how of [RAW, ...RETRIES]) add(attempt(heavy, image, how, "heavy", aspect));
    } catch {
      loadingHeavy = null;
    }
  }
  if (!candidates.length && runs > 0 && runErrors.length === runs) {
    // Every attempt crashed inside the runtime: that is not "no person found".
    // Start fresh next time, since a crashed runtime stays broken.
    loading = null;
    loadingHeavy = null;
    throw new PoseModelError("run", `the pose model stopped with an error (${runErrors[0]})`);
  }
  const best = candidates[pickDetection(candidates.map((c) => c.quality))];
  if (!best) return null;

  const withScore = (point: MpLandmark, index: number): MpLandmark => ({
    x: point.x,
    y: point.y,
    z: point.z,
    visibility: best.image[index]?.visibility ?? point.visibility,
    presence: best.image[index]?.presence ?? point.presence,
  });
  return {
    world: best.world.map(withScore),
    image: best.image.map(withScore),
    aspect,
    quality: best.quality,
    source: `${best.model} model, ${best.label}`,
  };
}
