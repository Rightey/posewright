/**
 * Runs MediaPipe's pose model on one still photo, in the browser.
 * The pose model and its runtime are fetched the first time this is called,
 * not bundled into the page. The photo itself never leaves the browser.
 *
 * pose_landmarker_full is the fast default. When it finds no person, the photo
 * is tried again on a padded copy (tight crops often fail because the person
 * fills the frame), and if that also fails the larger pose_landmarker_heavy
 * model is loaded and tried on the raw and padded photo.
 */

import type { MpLandmark } from "./poseMatch.ts";

const MODEL_BASE = "https://storage.googleapis.com/mediapipe-models/pose_landmarker";
const MODEL_URL = `${MODEL_BASE}/pose_landmarker_full/float16/1/pose_landmarker_full.task`;
const HEAVY_MODEL_URL = `${MODEL_BASE}/pose_landmarker_heavy/float16/1/pose_landmarker_heavy.task`;

/** Padding on each side, as a share of the image width and height. */
export const RETRY_PADDING = 0.5;

type PoseImage = HTMLImageElement | HTMLCanvasElement;
type RawResult = { worldLandmarks?: MpLandmark[][]; landmarks?: MpLandmark[][] };
type Detect = (image: PoseImage) => RawResult;

export type PoseDetection = { world: MpLandmark[]; image: MpLandmark[]; aspect: number };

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

function paddedAttempt(detect: Detect, image: PoseImage): RawResult | null {
  const padded = paddedCanvas(image, RETRY_PADDING);
  if (!padded) return null;
  const result = run(detect, padded.canvas);
  if (!found(result) || !result) return null;
  return {
    worldLandmarks: result.worldLandmarks,
    landmarks: [unpadLandmarks(result.landmarks![0], padded.padX, padded.padY)],
  };
}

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
  let result = run(detect, image);
  if (!found(result)) result = paddedAttempt(detect, image);
  if (!found(result)) {
    // Last resort: the heavy model, loaded only now and kept for later photos.
    try {
      if (!loadingHeavy) loadingHeavy = createLandmarker(HEAVY_MODEL_URL);
      const heavy = await loadingHeavy;
      result = run(heavy, image);
      if (!found(result)) result = paddedAttempt(heavy, image);
    } catch {
      loadingHeavy = null;
    }
  }
  if (!found(result) && runs > 0 && runErrors.length === runs) {
    // Every attempt crashed inside the runtime: that is not "no person found".
    // Start fresh next time, since a crashed runtime stays broken.
    loading = null;
    loadingHeavy = null;
    throw new PoseModelError("run", `the pose model stopped with an error (${runErrors[0]})`);
  }
  if (!found(result) || !result) return null;

  const world = result.worldLandmarks![0];
  const flat = result.landmarks![0];
  const withScore = (point: MpLandmark, index: number): MpLandmark => ({
    x: point.x,
    y: point.y,
    z: point.z,
    visibility: flat[index]?.visibility ?? point.visibility,
    presence: flat[index]?.presence ?? point.presence,
  });
  const { width, height } = imageSize(image);
  return {
    world: world.map(withScore),
    image: flat.map(withScore),
    aspect: height > 0 ? width / height : 1,
  };
}
