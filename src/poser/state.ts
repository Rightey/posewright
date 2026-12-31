import { NEUTRAL_FACE, emptyFaceOffsets } from "./face.ts";
import { v3, type BodyParams, type ExportSettings, type FigureData, type GizmoTool, type PropData, type PropKind, type SceneState, type Vec3 } from "./types.ts";
import { clampParams } from "./proportions.ts";
import { poseById, writeHand, type Pose } from "./pose.ts";

export const FIGURE_CAP = 8;

export const FIGURE_COLORS = ["#3ecfb2", "#e0a045", "#d4654f", "#7aa2d4", "#6cbf6a", "#c47ad4", "#e58ab0", "#d4c45a"];

export const BODY_PRESETS: { id: string; name: string; params: BodyParams }[] = [
  {
    id: "adult-f",
    name: "Adult female average",
    params: { sex: 0.05, age: 30, heightCm: 163, mass: 0.42, muscle: 0.28, shoulder: 1, hip: 1.02, torso: 1, leg: 1 },
  },
  {
    id: "thin-f",
    name: "Adult female thin",
    params: { sex: 0.05, age: 25, heightCm: 168, mass: 0, muscle: 0, shoulder: 0.75, hip: 0.75, torso: 1, leg: 1.01 },
  },
  {
    id: "average-m",
    name: "Adult male average",
    params: { sex: 1, age: 32, heightCm: 176, mass: 0.45, muscle: 0.45, shoulder: 1.04, hip: 0.98, torso: 1, leg: 1 },
  },
  {
    id: "adult-m",
    name: "Adult male muscular",
    params: { sex: 1, age: 28, heightCm: 181, mass: 0.55, muscle: 0.88, shoulder: 1.12, hip: 0.96, torso: 1.02, leg: 1 },
  },
  {
    id: "child",
    name: "Child 6y",
    params: { sex: 0.5, age: 6, heightCm: 115, mass: 0.38, muscle: 0.18, shoulder: 0.98, hip: 1, torso: 1, leg: 0.98 },
  },
  {
    id: "teen",
    name: "Teen male slim",
    params: { sex: 0.85, age: 15, heightCm: 170, mass: 0.22, muscle: 0.32, shoulder: 0.96, hip: 0.94, torso: 1, leg: 1.05 },
  },
  {
    id: "elder-f",
    name: "Elderly female",
    params: { sex: 0.08, age: 78, heightCm: 156, mass: 0.5, muscle: 0.12, shoulder: 0.94, hip: 1.06, torso: 0.96, leg: 0.97 },
  },
  {
    id: "heavy-m",
    name: "Heavy adult male",
    params: { sex: 0.92, age: 45, heightCm: 178, mass: 0.94, muscle: 0.34, shoulder: 1.06, hip: 1.1, torso: 1.05, leg: 0.98 },
  },
];

const ZERO_TARGETS = {
  handL: v3(),
  handR: v3(),
  footL: v3(),
  footR: v3(),
  head: v3(),
  pelvis: v3(),
};

export function defaultExport(): ExportSettings {
  return {
    preset: "768",
    width: 768,
    height: 768,
    includeHandsFace: false,
    hideOccluded: false,
    wireThickness: 1.35,
    wireInvert: false,
    wireColored: false,
    wireXray: false,
    wireAA: false,
    depthAuto: true,
    overlay: "off",
  };
}

export function makeFigure(index: number, presetId = "adult-f"): FigureData {
  const preset = BODY_PRESETS.find((p) => p.id === presetId) ?? BODY_PRESETS[0];
  const pose: Pose = { ...(poseById("stand") ?? {}) };
  writeHand(pose, "L", "relaxed");
  writeHand(pose, "R", "relaxed");
  return {
    id: `f${index}`,
    name: `Figure ${index}`,
    color: FIGURE_COLORS[(index - 1) % FIGURE_COLORS.length],
    visible: true,
    params: clampParams({ ...preset.params }),
    position: v3((index - 1) * 0.85 - 0, 0, 0),
    rotation: { x: 0, y: 0, z: 0 },
    rotationY: 0,
    scale: 1,
    pose,
    ik: false,
    ikTargets: { ...ZERO_TARGETS, handL: v3(), handR: v3(), footL: v3(), footR: v3(), head: v3(), pelvis: v3() },
    pelvisOffset: v3(),
    detailedFeet: false,
    detailedHands: false,
    detailedHead: false,
    face: { ...NEUTRAL_FACE },
    faceOffsets: emptyFaceOffsets(),
    faceMirror: true,
  };
}

export const PROP_COLORS = ["#9a8f84", "#6e7c86", "#8d7358", "#5c6b62"];

const PROP_SIZE: Record<PropKind, { x: number; y: number; z: number }> = {
  box: { x: 0.45, y: 0.45, z: 0.45 },
  sphere: { x: 0.36, y: 0.36, z: 0.36 },
  cylinder: { x: 0.22, y: 1.1, z: 0.22 },
  pyramid: { x: 0.5, y: 0.55, z: 0.5 },
  model: { x: 1, y: 1, z: 1 },
};

export function makeProp(index: number, kind: PropKind, slot = 0): PropData {
  const size = { ...PROP_SIZE[kind] };
  const label = kind === "box" ? "Cube" : kind.charAt(0).toUpperCase() + kind.slice(1);
  return {
    id: `p${index}`,
    name: `${label} ${slot + 1}`,
    kind,
    color: PROP_COLORS[slot % PROP_COLORS.length],
    visible: true,
    position: v3(slot * 0.55, size.y / 2, 0.85),
    rotation: { x: 0, y: 0, z: 0 },
    size,
    uniform: false,
  };
}

/**
 * An imported model. Size is its normalized size in metres (largest side about 1 m),
 * and it stands on the floor like a new cube. The prop only holds the asset id.
 */
export function makeModelProp(index: number, slot: number, name: string, model: string, size: Vec3): PropData {
  const base = makeProp(index, "model", slot);
  const s = { x: clampPropAxis(size.x), y: clampPropAxis(size.y), z: clampPropAxis(size.z) };
  return { ...base, name: name.slice(0, 40) || base.name, model, size: s, uniform: true, position: v3(slot * 0.55, s.y / 2, 0.85) };
}

function axis(n: unknown, fallback: number): number {
  const v = Number(n);
  if (!Number.isFinite(v)) return fallback;
  return Math.min(6, Math.max(0.02, v));
}

/** Drop a prop that is not one of the known kinds, or a model without an asset id. Old scenes have none. */
export function normalizeProp(raw: Partial<PropData> | null | undefined, index: number): PropData | null {
  const kind = raw?.kind;
  if (kind !== "box" && kind !== "sphere" && kind !== "cylinder" && kind !== "pyramid" && kind !== "model") return null;
  if (kind === "model" && !(typeof raw?.model === "string" && /^m[0-9a-f]{16}$/.test(raw.model))) return null;
  const base = makeProp(index, kind, index);
  return {
    ...base,
    id: typeof raw?.id === "string" && raw.id ? raw.id.slice(0, 40) : base.id,
    name: typeof raw?.name === "string" && raw.name.trim() ? raw.name.slice(0, 40) : base.name,
    color: typeof raw?.color === "string" && /^#[0-9a-fA-F]{6}$/.test(raw.color) ? raw.color : base.color,
    visible: raw?.visible !== false,
    position: {
      x: Number(raw?.position?.x) || 0,
      y: Number(raw?.position?.y) || 0,
      z: Number(raw?.position?.z) || 0,
    },
    rotation: {
      x: Number(raw?.rotation?.x) || 0,
      y: Number(raw?.rotation?.y) || 0,
      z: Number(raw?.rotation?.z) || 0,
    },
    size: {
      x: axis(raw?.size?.x, base.size.x),
      y: axis(raw?.size?.y, base.size.y),
      z: axis(raw?.size?.z, base.size.z),
    },
    uniform: raw?.uniform === true,
    ...(kind === "model" ? { model: raw!.model } : {}),
  };
}

/** What undo and redo store: the plain scene, props carry only an asset id. */
export function historySnapshot(state: SceneState) {
  return {
    figures: state.figures,
    props: state.props ?? [],
    selection: state.selection,
    jointLimits: state.jointLimits,
  };
}

export function defaultScene(): SceneState {
  return {
    figures: [makeFigure(1, "adult-f")],
    props: [],
    selection: { figureId: "f1", bone: null, propId: null },
    tool: "rotate",
    jointLimits: true,
    showJoints: true,
    showBody: true,
    showGrid: true,
    export: defaultExport(),
    warning: "",
  };
}

export function stamp(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

export function downloadBlob(blob: Blob, filename: string) {
  const a = document.createElement("a");
  const url = URL.createObjectURL(blob);
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

export function clone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

/**
 * Joint arrows are Euler: up and down change X, left and right change Y.
 * Moving or scaling an object uses those keys on the matching axis instead.
 */
export function objectNudgeAxis(tool: GizmoTool, axis: "x" | "y" | "z"): "x" | "y" | "z" {
  if (tool === "rotate" || axis === "z") return axis;
  if (axis === "x") return "y";
  if (axis === "y") return "x";
  return axis;
}

const PROP_MIN = 0.02;
const PROP_MAX = 6;

export function clampPropAxis(n: number): number {
  if (!Number.isFinite(n)) return PROP_MIN;
  return Math.min(PROP_MAX, Math.max(PROP_MIN, n));
}

/** One axis, or the same ratio on all three when the proportions are locked. */
export function scalePropSize(size: Vec3, axis: "x" | "y" | "z", value: number, uniform: boolean): Vec3 {
  const next = clampPropAxis(value);
  if (!uniform) return { ...size, [axis]: next };
  const prev = size[axis];
  if (!(prev > 0)) return { ...size, [axis]: next };
  let ratio = next / prev;
  for (const a of ["x", "y", "z"] as const) {
    const s = size[a];
    if (!(s > 0)) continue;
    if (ratio > 1) ratio = Math.min(ratio, PROP_MAX / s);
    else ratio = Math.max(ratio, PROP_MIN / s);
  }
  return {
    x: clampPropAxis(size.x * ratio),
    y: clampPropAxis(size.y * ratio),
    z: clampPropAxis(size.z * ratio),
  };
}
