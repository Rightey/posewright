/**
 * Runs MediaPipe's pose model on one still photo, in the browser.
 * The pose model and its runtime are fetched the first time this is called,
 * not bundled into the page. The photo itself never leaves the browser.
 */

import type { MpLandmark } from "./poseMatch.ts";

const MODEL_URL =
  "https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_full/float16/1/pose_landmarker_full.task";

type PoseImage = HTMLImageElement | HTMLCanvasElement;

export type PoseDetection = { world: MpLandmark[]; image: MpLandmark[]; aspect: number };

let loading: Promise<(image: PoseImage) => { worldLandmarks: MpLandmark[][]; landmarks: MpLandmark[][] }> | null = null;

async function createLandmarker() {
  const vision = await import("@mediapipe/tasks-vision");
  const fileset = await vision.FilesetResolver.forVisionTasks();
  const options = (delegate: "GPU" | "CPU") => ({
    baseOptions: { modelAssetPath: MODEL_URL, delegate },
    runningMode: "IMAGE" as const,
    numPoses: 1,
    minPoseDetectionConfidence: 0.25,
    minPosePresenceConfidence: 0.25,
    minTrackingConfidence: 0.25,
  });
  try {
    return await vision.PoseLandmarker.createFromOptions(fileset, options("GPU"));
  } catch {
    return vision.PoseLandmarker.createFromOptions(fileset, options("CPU"));
  }
}

export async function detectPose(image: PoseImage): Promise<PoseDetection | null> {
  if (!loading) {
    loading = createLandmarker().then((landmarker) => (source: PoseImage) => landmarker.detect(source));
  }
  let detect: (image: PoseImage) => { worldLandmarks: MpLandmark[][]; landmarks: MpLandmark[][] };
  try {
    detect = await loading;
  } catch (err) {
    loading = null;
    throw err instanceof Error ? err : new Error("Could not load the pose model.");
  }
  let result: { worldLandmarks?: MpLandmark[][]; landmarks?: MpLandmark[][] };
  try {
    result = detect(image);
  } catch (err) {
    loading = null;
    throw err instanceof Error ? err : new Error("Could not read a pose from that photo.");
  }
  const world = result.worldLandmarks?.[0];
  const flat = result.landmarks?.[0];
  if (!world || world.length < 33 || !flat || flat.length < 33) return null;
  const withScore = (point: MpLandmark, index: number): MpLandmark => ({
    x: point.x,
    y: point.y,
    z: point.z,
    visibility: flat[index]?.visibility ?? point.visibility,
    presence: flat[index]?.presence ?? point.presence,
  });
  const width = "naturalWidth" in image ? image.naturalWidth : image.width;
  const height = "naturalHeight" in image ? image.naturalHeight : image.height;
  return {
    world: world.map(withScore),
    image: flat.map(withScore),
    aspect: height > 0 ? width / height : 1,
  };
}
