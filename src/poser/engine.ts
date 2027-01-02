import {
  ACESFilmicToneMapping,
  Box3,
  CircleGeometry,
  Color,
  DirectionalLight,
  GridHelper,
  HemisphereLight,
  LinearSRGBColorSpace,
  Mesh,
  MeshStandardMaterial,
  PCFShadowMap,
  PerspectiveCamera,
  Raycaster,
  Scene,
  SRGBColorSpace,
  Vector2,
  Vector3,
  Matrix4,
  WebGLRenderer,
  WebGLRenderTarget,
  type Object3D,
} from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { TransformControls } from "three/addons/controls/TransformControls.js";
import { createDepthMaterial, fitDepthRange, FigureView } from "./figure.ts";
import { loadModelGeometry, PropView } from "./prop.ts";
import { loadSavedModels, ModelImportError, prepareModel, savedModels, type ModelAsset } from "./model.ts";
import { FACE_PRESETS, applyFaceOffset, clampFace, clampFaceOffsets } from "./face.ts";
import { bodyCoverage, drawOpenPose, openPoseJson, type PersonPose } from "./openpose.ts";
import { mirrorPose, POSE_PRESETS, writeHand, writeToes, composedEuler, clampEuler, jointNames, jointsToPose, poseToJoints, type Pose } from "./pose.ts";
import { canvasToRgb, embedPngText, linearRgbToSrgb, pngBlob, readPngText, rgbaToRgb, SCENE_PNG_KEY } from "./png.ts";
import { animaOutline } from "./outline.ts";
import { exportCameraFit, snapResolution } from "./resolution.ts";
import {
  clampReference,
  defaultReference,
  normalizeReference,
  referenceRect,
  type ReferenceOverlay,
  type ReferenceSettings,
} from "./reference.ts";
import { poseFromWorldLandmarks } from "./poseMatch.ts";
import { detectPose, poseLoadMessage } from "./mediapipeRun.ts";
import { clampParams, headLength } from "./proportions.ts";
import {
  BODY_PRESETS,
  clone,
  defaultScene,
  downloadBlob,
  FIGURE_CAP,
  FIGURE_COLORS,
  makeFigure,
  makeProp,
  makeModelProp,
  historySnapshot,
  normalizeProp,
  objectNudgeAxis,
  clampPropAxis,
  scalePropSize,
  stamp,
} from "./state.ts";
import { partChoice } from "./bodyParts.ts";
import type { BodyParams, CameraMode, FaceShape, FigureData, GizmoTool, HandPreset, PropData, PropKind, SceneState, ToePreset, Vec3 } from "./types.ts";
import { zipBlob, type ZipItem } from "./zip.ts";

/** Offscreen targets are linear, so keep the sRGB byte values we want in the PNG. */
function pngColor(hex: string): Color {
  const srgb = new Color();
  new Color(hex).getRGB(srgb, SRGBColorSpace);
  return new Color().setRGB(srgb.r, srgb.g, srgb.b, LinearSRGBColorSpace);
}

type ExportKind = "openpose" | "wire" | "depth" | "normal" | "mask" | "openpose-figure" | "mask-figure" | "model" | "model-outline";

const IK_BONE: Record<string, string> = {
  "hand.L": "handL",
  "hand.R": "handR",
  "foot.L": "footL",
  "foot.R": "footR",
  head: "head",
  hips: "pelvis",
};

const DRIVEN = new Set([
  "spine",
  "abdomen",
  "chest",
  "neck",
  "upperArm.L",
  "upperArm.R",
  "lowerArm.L",
  "lowerArm.R",
  "upperLeg.L",
  "upperLeg.R",
  "lowerLeg.L",
  "lowerLeg.R",
]);

function nudgeFromCode(code: string): { axis: "x" | "y" | "z"; sign: number } | null {
  switch (code) {
    case "ArrowUp":
    case "Numpad8":
      return { axis: "x", sign: 1 };
    case "ArrowDown":
    case "Numpad2":
      return { axis: "x", sign: -1 };
    case "ArrowRight":
    case "Numpad6":
      return { axis: "y", sign: 1 };
    case "ArrowLeft":
    case "Numpad4":
      return { axis: "y", sign: -1 };
    case "Comma":
    case "Numpad1":
      return { axis: "z", sign: -1 };
    case "Period":
    case "Numpad3":
      return { axis: "z", sign: 1 };
    default:
      return null;
  }
}

type Snap = { v: number; state: SceneState };

function poseFromFile(data: { pose?: Pose; joints?: { name: string; x: number; y: number; z: number }[] }): Pose | null {
  if (Array.isArray(data.joints) && data.joints.length) return jointsToPose(data.joints);
  if (data.pose && typeof data.pose === "object") return data.pose;
  return null;
}

export class PoserEngine {
  readonly state: SceneState;
  private snapshot: Snap;
  private listeners = new Set<() => void>();
  private views: FigureView[] = [];
  private props: PropView[] = [];
  private nextId: number;
  private scene = new Scene();
  private camera: PerspectiveCamera;
  private renderer: WebGLRenderer;
  private exporter: WebGLRenderer;
  private orbit: OrbitControls;
  private gizmo: TransformControls;
  private grid: GridHelper;
  private ground: Mesh;
  private helpers: Object3D[] = [];
  private raycaster = new Raycaster();
  private pointer = new Vector2();
  private keys = new Set<string>();
  private fly = { yaw: 0, pitch: -0.12, speed: 0 };
  private host: HTMLElement;
  private overlay: HTMLCanvasElement;
  private crop: HTMLDivElement;
  private hint: HTMLDivElement;
  /** Imported model assets by id. Kept out of SceneState so undo never copies them. */
  private models = new Map<string, ModelAsset>();
  private undoStack: string[] = [];
  private redoStack: string[] = [];
  private raf = 0;
  private last = performance.now();
  private skipBone: string | null = null;
  private suppressPick = false;
  private depthMat = createDepthMaterial();
  private preview: {
    pose?: HTMLCanvasElement;
    wire?: HTMLCanvasElement;
    depth?: HTMLCanvasElement;
    normal?: HTMLCanvasElement;
    mask?: HTMLCanvasElement;
    model?: HTMLCanvasElement;
    align?: HTMLCanvasElement;
  } = {};
  private previewTimer = 0;
  private previewRunning = false;
  private previewQueued = false;
  private disposed = false;
  private cameraDirty = false;
  private depthScratch = new Vector3();
  /** Close-up face editor. Shows landmarks even when the figure's head is simple. */
  private faceEdit = false;
  /** Reference photo. A DOM layer, kept out of SceneState so undo and exports never see it. */
  private reference: ReferenceOverlay = defaultReference();
  private refClip: HTMLDivElement;
  private refImg: HTMLImageElement;
  private refSize = { w: 0, h: 0 };
  private refToken = 0;
  private liveTransparent = false;

  constructor(host: HTMLElement) {
    this.host = host;
    this.state = defaultScene();
    this.snapshot = { v: 1, state: this.state };

    this.scene.background = new Color("#14181d");
    this.camera = new PerspectiveCamera(50, 1, 0.05, 80);
    this.camera.position.set(1.55, 1.22, 3.15);

    // Alpha stays on so a reference photo behind the figures can show through. The clear alpha is 1 otherwise.
    this.renderer = new WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true });
    this.renderer.setClearColor(0x000000, 1);
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.outputColorSpace = SRGBColorSpace;
    this.renderer.toneMapping = ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.05;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = PCFShadowMap;
    this.renderer.domElement.className = "block h-full w-full";
    this.renderer.domElement.style.touchAction = "none";
    host.appendChild(this.renderer.domElement);

    this.exporter = new WebGLRenderer({ antialias: false, alpha: false, preserveDrawingBuffer: false });
    this.exporter.outputColorSpace = LinearSRGBColorSpace;
    this.exporter.setPixelRatio(1);
    this.exporter.toneMapping = 0;

    this.refClip = document.createElement("div");
    this.refClip.className = "pointer-events-none absolute overflow-hidden";
    this.refClip.style.display = "none";
    this.refClip.setAttribute("aria-hidden", "true");
    this.refImg = document.createElement("img");
    this.refImg.alt = "";
    this.refImg.draggable = false;
    this.refImg.className = "absolute max-w-none";
    this.refImg.addEventListener("load", () => {
      this.refSize = { w: this.refImg.naturalWidth, h: this.refImg.naturalHeight };
      this.layoutReference();
    });
    this.refClip.appendChild(this.refImg);
    host.appendChild(this.refClip);

    this.overlay = document.createElement("canvas");
    this.overlay.className = "pointer-events-none absolute inset-0 h-full w-full";
    host.appendChild(this.overlay);
    this.crop = document.createElement("div");
    this.crop.className = "pointer-events-none absolute border border-accent";
    this.crop.style.boxShadow = "0 0 0 9999px rgba(8, 10, 12, 0.45)";
    host.appendChild(this.crop);
    this.hint = document.createElement("div");
    this.hint.className =
      "pointer-events-none absolute left-3 top-3 rounded-sm bg-surface/80 px-2 py-1 text-xs text-muted";
    host.appendChild(this.hint);

    const hemi = new HemisphereLight("#d5e2ea", "#3a342c", 0.85);
    const sun = new DirectionalLight("#fff6ea", 1.35);
    sun.position.set(2.4, 4.2, 2.2);
    sun.castShadow = true;
    sun.shadow.mapSize.set(2048, 2048);
    sun.shadow.camera.near = 0.2;
    sun.shadow.camera.far = 18;
    sun.shadow.camera.left = -6;
    sun.shadow.camera.right = 6;
    sun.shadow.camera.top = 6;
    sun.shadow.camera.bottom = -6;
    this.scene.add(hemi, sun);

    this.ground = new Mesh(
      new CircleGeometry(16, 64),
      new MeshStandardMaterial({ color: "#1a1f24", roughness: 1 }),
    );
    this.ground.rotation.x = -Math.PI / 2;
    this.ground.receiveShadow = true;
    this.scene.add(this.ground);
    this.grid = new GridHelper(10, 20, 0x44515c, 0x2c343c);
    this.grid.position.y = 0.001;
    this.scene.add(this.grid);
    this.helpers.push(this.ground, this.grid);

    this.orbit = new OrbitControls(this.camera, this.renderer.domElement);
    this.orbit.target.set(0, 0.95, 0);
    this.orbit.enableDamping = true;
    this.orbit.dampingFactor = 0.08;
    this.orbit.minDistance = 0.3;
    this.orbit.maxDistance = 30;
    this.orbit.update();
    this.orbit.addEventListener("change", () => {
      this.cameraDirty = true;
    });

    this.gizmo = new TransformControls(this.camera, this.renderer.domElement);
    this.scene.add(this.gizmo.getHelper());
    this.helpers.push(this.gizmo.getHelper());
    this.gizmo.addEventListener("dragging-changed", (event) => {
      const dragging = (event as { value: boolean }).value;
      this.orbit.enabled = !dragging && this.mode === "orbit";
      if (dragging) this.pushHistory();
      else this.finishDrag();
    });
    this.gizmo.addEventListener("mouseDown", () => {
      this.suppressPick = true;
    });
    this.gizmo.addEventListener("objectChange", () => this.onGizmo());

    for (const fig of this.state.figures) this.attachView(fig, true);
    this.state.props = (this.state.props ?? []).map((p, i) => normalizeProp(p, i + 1)).filter((p): p is NonNullable<typeof p> => !!p);
    for (const prop of this.state.props) this.attachProp(prop);
    this.nextId = Math.max(0, ...this.ids()) + 1;

    const canvas = this.renderer.domElement;
    canvas.addEventListener("pointerdown", this.onPointerDown);
    canvas.addEventListener("pointerup", this.onPointerUp);
    canvas.addEventListener("pointermove", this.onPointerMove);
    canvas.addEventListener("contextmenu", (e) => e.preventDefault());
    host.addEventListener("dragover", this.onDragOver);
    host.addEventListener("drop", this.onDrop);
    canvas.addEventListener("click", () => {
      if (this.mode === "fly") canvas.requestPointerLock();
    });
    window.addEventListener("keydown", this.onKeyDown);
    window.addEventListener("keyup", this.onKeyUp);
    document.addEventListener("pointerlockchange", this.onLock);
    window.addEventListener("blur", this.clearKeys);
    const ro = new ResizeObserver(() => this.resize());
    ro.observe(host);
    this.resize();
    this.syncGizmo();
    this.tick = this.tick.bind(this);
    this.raf = requestAnimationFrame(this.tick);
    this.expose();
    this.emit();
  }

  private mode: CameraMode = "orbit";

  getSnapshot(): Snap {
    return this.snapshot;
  }

  getReference(): ReferenceOverlay {
    return this.reference;
  }

  /** Load a photo from the file picker or a drop. It is read in the browser and never uploaded. */
  async loadReference(file: File): Promise<boolean> {
    if (!file.type.startsWith("image/")) return false;
    const token = ++this.refToken;
    const src = await new Promise<string | null>((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : null);
      reader.onerror = () => resolve(null);
      reader.readAsDataURL(file);
    });
    if (!src || token !== this.refToken) return false;
    this.setReferenceImage(src, file.name);
    return true;
  }

  private setReferenceImage(src: string, name: string) {
    this.reference = { ...this.reference, src, name, visible: true };
    this.refSize = { w: 0, h: 0 };
    this.refImg.src = src;
    this.layoutReference();
    this.emit();
  }

  setReference(patch: Partial<ReferenceSettings>) {
    this.reference = clampReference({ ...this.reference, ...patch });
    this.layoutReference();
    this.emit();
  }

  /** Back to contain-fit, centred, not flipped. Opacity and the front/behind choice stay. */
  resetReferencePlacement() {
    this.reference = { ...this.reference, scale: 1, offsetX: 0, offsetY: 0, flipX: false };
    this.layoutReference();
    this.emit();
  }

  clearReference() {
    this.refToken++;
    this.reference = { ...this.reference, src: null, name: "" };
    this.refImg.removeAttribute("src");
    this.refSize = { w: 0, h: 0 };
    this.layoutReference();
    this.emit();
  }

  private onDragOver = (e: DragEvent) => {
    if (!e.dataTransfer || !Array.from(e.dataTransfer.types).includes("Files")) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
  };

  private onDrop = (e: DragEvent) => {
    const file = Array.from(e.dataTransfer?.files ?? []).find((f) => f.type.startsWith("image/"));
    if (!file) return;
    e.preventDefault();
    void this.loadReference(file);
  };

  /**
   * Place the photo on the export crop. Behind the figures it sits under the
   * WebGL canvas, in front it sits over the canvas and under the crop frame.
   */
  private layoutReference() {
    const ref = this.reference;
    const show = !!ref.src && ref.visible;
    const behind = show && !ref.inFront;
    if (behind !== this.liveTransparent) {
      this.liveTransparent = behind;
      this.renderer.setClearAlpha(behind ? 0 : 1);
    }
    if (!show) {
      this.refClip.style.display = "none";
      return;
    }
    const fit = exportCameraFit(
      Math.max(1, this.host.clientWidth),
      Math.max(1, this.host.clientHeight),
      this.state.export.width,
      this.state.export.height,
      this.camera.fov,
    );
    const clip = this.refClip.style;
    clip.display = "block";
    clip.left = `${fit.x}px`;
    clip.top = `${fit.y}px`;
    clip.width = `${fit.w}px`;
    clip.height = `${fit.h}px`;
    if (ref.inFront) this.host.insertBefore(this.refClip, this.overlay);
    else this.host.insertBefore(this.refClip, this.renderer.domElement);
    const r = referenceRect({ x: 0, y: 0, w: fit.w, h: fit.h }, this.refSize.w, this.refSize.h, ref);
    const img = this.refImg.style;
    img.left = `${r.x}px`;
    img.top = `${r.y}px`;
    img.width = `${r.w}px`;
    img.height = `${r.h}px`;
    img.opacity = String(ref.opacity);
    img.transform = ref.flipX ? "scaleX(-1)" : "";
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit() {
    this.snapshot = { v: this.snapshot.v + 1, state: this.state };
    for (const fn of this.listeners) fn();
    this.schedulePreview();
  }

  private touch() {
    this.syncGizmo();
    this.emit();
  }

  pushHistory() {
    this.undoStack.push(JSON.stringify(this.historyBlob()));
    if (this.undoStack.length > 50) this.undoStack.shift();
    this.redoStack = [];
  }

  undo() {
    const prev = this.undoStack.pop();
    if (!prev) return;
    this.redoStack.push(JSON.stringify(this.historyBlob()));
    this.restore(prev);
  }

  redo() {
    const next = this.redoStack.pop();
    if (!next) return;
    this.undoStack.push(JSON.stringify(this.historyBlob()));
    this.restore(next);
  }

  private historyBlob() {
    return historySnapshot(this.state);
  }

  private restore(json: string) {
    const data = JSON.parse(json) as ReturnType<PoserEngine["historyBlob"]>;
    this.state.figures = data.figures;
    this.state.props = data.props ?? [];
    this.state.selection = data.selection;
    this.state.jointLimits = data.jointLimits;
    for (const fig of this.state.figures) this.normalizeFigure(fig);
    const live = new Map(this.views.map((v) => [v.data.id, v]));
    const next: FigureView[] = [];
    for (const fig of this.state.figures) {
      let view = live.get(fig.id);
      if (!view) view = this.attachView(fig, false);
      else {
        view.data = fig;
        view.rebuild(true);
      }
      live.delete(fig.id);
      next.push(view);
    }
    for (const stale of live.values()) stale.dispose();
    this.views = next;
    const liveProps = new Map(this.props.map((v) => [v.data.id, v]));
    const nextProps: PropView[] = [];
    for (const prop of this.state.props) {
      let view = liveProps.get(prop.id);
      if (!view) view = this.attachProp(prop);
      else view.data = prop;
      liveProps.delete(prop.id);
      nextProps.push(view);
    }
    for (const stale of liveProps.values()) stale.dispose();
    this.props = nextProps;
    this.nextId = Math.max(this.nextId, ...this.ids()) + 1;
    this.touch();
  }

  private attachView(fig: FigureData, capture: boolean): FigureView {
    const view = new FigureView(fig);
    this.scene.add(view.group);
    this.views.push(view);
    view.updateSkeleton(this.state.jointLimits, null);
    if (capture) view.captureTargets();
    return view;
  }

  private ids(): number[] {
    return [...this.state.figures.map((f) => Number(f.id.slice(1)) || 0), ...(this.state.props ?? []).map((p) => Number(p.id.slice(1)) || 0)];
  }

  private attachProp(data: PropData): PropView {
    const view = new PropView(data);
    this.scene.add(view.group);
    this.props.push(view);
    return view;
  }

  private selectedProp(): PropView | undefined {
    const id = this.state.selection.propId;
    return id ? this.props.find((p) => p.data.id === id) : undefined;
  }

  private paintProps(kind: "beauty" | "normal" | "mask" | "depth" | "anima" | "wire" | "hide", wireColor?: Color) {
    for (const prop of this.props) {
      prop.mesh.visible = kind === "hide" ? false : prop.data.visible;
      if (kind === "beauty") prop.mesh.material = prop.beauty;
      else if (kind === "normal") prop.mesh.material = prop.normal;
      else if (kind === "mask") prop.mesh.material = prop.mask;
      else if (kind === "depth") prop.mesh.material = this.depthMat;
      else if (kind === "anima") prop.mesh.material = prop.anima;
      else if (kind === "wire") {
        if (wireColor) prop.wire.color.copy(wireColor);
        prop.mesh.material = prop.wire;
      }
    }
  }

  private selected(): FigureView | undefined {
    return this.views.find((v) => v.data.id === this.state.selection.figureId);
  }

  addProp(kind: PropKind) {
    const props = this.state.props ?? (this.state.props = []);
    if (props.length >= 16) return;
    this.pushHistory();
    const prop = makeProp(this.nextId++, kind, props.length);
    props.push(prop);
    this.state.selection = { figureId: this.state.selection.figureId, bone: null, facePoint: null, propId: prop.id };
    this.attachProp(prop);
    this.touch();
  }

  /**
   * Import a .glb or self-contained .gltf as one prop. Returns an error message for the
   * panel, or null when it worked. Everything stays in the browser.
   */
  async importModel(file: File): Promise<string | null> {
    const props = this.state.props ?? (this.state.props = []);
    if (props.length >= 16) return "Sixteen objects is the maximum.";
    try {
      const fresh = prepareModel(new Uint8Array(await file.arrayBuffer()), file.name);
      const asset = this.models.get(fresh.id) ?? fresh;
      const geo = await loadModelGeometry(asset);
      this.models.set(asset.id, asset);
      const list = this.state.props ?? (this.state.props = []);
      if (list.length >= 16) return "Sixteen objects is the maximum.";
      this.pushHistory();
      const prop = makeModelProp(this.nextId++, list.length, fresh.name, asset.id, geo.size);
      list.push(prop);
      this.state.selection = { figureId: this.state.selection.figureId, bone: null, facePoint: null, propId: prop.id };
      this.attachProp(prop);
      this.touch();
      return null;
    } catch (err) {
      if (err instanceof ModelImportError) return err.message;
      return "That model couldn't be imported (" + String((err as Error)?.message ?? err).slice(0, 120) + ").";
    }
  }

  selectProp(id: string) {
    this.state.selection = { figureId: this.state.selection.figureId, bone: null, facePoint: null, propId: id };
    this.touch();
  }

  private deleteProp(id: string) {
    this.pushHistory();
    this.state.props = (this.state.props ?? []).filter((p) => p.id !== id);
    const view = this.props.find((p) => p.data.id === id);
    view?.dispose();
    this.props = this.props.filter((p) => p.data.id !== id);
    const next = this.state.props[0]?.id ?? null;
    this.state.selection = { ...this.state.selection, bone: null, facePoint: null, propId: next };
    this.touch();
  }

  private duplicateProp(src: PropView) {
    const props = this.state.props ?? (this.state.props = []);
    if (props.length >= 16) return;
    this.pushHistory();
    const prop = clone(src.data);
    prop.id = `p${this.nextId++}`;
    prop.name = `${src.data.name} copy`;
    prop.position = { ...src.data.position, x: src.data.position.x + 0.4 };
    prop.color = ["#9a8f84", "#6e7c86", "#8d7358", "#5c6b62"][props.length % 4];
    props.push(prop);
    this.state.selection = { figureId: this.state.selection.figureId, bone: null, facePoint: null, propId: prop.id };
    this.attachProp(prop);
    this.touch();
  }

  setPropSize(id: string, axis: "x" | "y" | "z", value: number) {
    const prop = (this.state.props ?? []).find((p) => p.id === id);
    if (!prop || !Number.isFinite(value)) return;
    prop.size = scalePropSize(prop.size, axis, value, prop.uniform === true);
    this.emit();
  }

  setPropUniform(id: string, uniform: boolean) {
    const prop = (this.state.props ?? []).find((p) => p.id === id);
    if (!prop) return;
    prop.uniform = uniform;
    this.emit();
  }

  setPropColor(id: string, color: string) {
    const prop = (this.state.props ?? []).find((p) => p.id === id);
    if (!prop || !/^#[0-9a-fA-F]{6}$/.test(color)) return;
    prop.color = color;
    this.emit();
  }

  addFigure(presetId = "adult-f") {
    if (this.state.figures.length >= FIGURE_CAP) return;
    this.pushHistory();
    const fig = makeFigure(this.nextId++, presetId);
    fig.position.x = this.state.figures.length * 0.9;
    this.state.figures.push(fig);
    this.state.selection = { figureId: fig.id, bone: null, facePoint: null, propId: null };
    this.attachView(fig, true);
    this.touch();
  }

  deleteSelected() {
    const propId = this.state.selection.propId;
    if (propId) {
      this.deleteProp(propId);
      return;
    }
    const id = this.state.selection.figureId;
    if (!id) return;
    this.pushHistory();
    this.state.figures = this.state.figures.filter((f) => f.id !== id);
    const view = this.views.find((v) => v.data.id === id);
    view?.dispose();
    this.views = this.views.filter((v) => v.data.id !== id);
    this.state.selection = {
      figureId: this.state.figures[0]?.id ?? null,
      bone: null,
      propId: null,
    };
    this.touch();
  }

  duplicateSelected() {
    const prop = this.selectedProp();
    if (prop) {
      this.duplicateProp(prop);
      return;
    }
    const src = this.selected();
    if (!src || this.state.figures.length >= FIGURE_CAP) return;
    this.pushHistory();
    const fig = clone(src.data);
    fig.id = `f${this.nextId++}`;
    fig.name = `${src.data.name} copy`;
    fig.position = { ...src.data.position, x: src.data.position.x + 0.55 };
    fig.color = FIGURE_COLORS[this.state.figures.length % FIGURE_COLORS.length];
    this.state.figures.push(fig);
    this.state.selection = { figureId: fig.id, bone: null, facePoint: null, propId: null };
    this.attachView(fig, false);
    this.touch();
  }

  selectFigure(id: string) {
    this.state.selection = { figureId: id, bone: null, facePoint: null, propId: null };
    this.touch();
  }

  rename(id: string, name: string) {
    const prop = (this.state.props ?? []).find((p) => p.id === id);
    const fig = this.state.figures.find((f) => f.id === id);
    const item = prop ?? fig;
    if (!item) return;
    item.name = name.slice(0, 40);
    this.emit();
  }

  setVisible(id: string, visible: boolean) {
    const prop = (this.state.props ?? []).find((p) => p.id === id);
    const fig = this.state.figures.find((f) => f.id === id);
    const item = prop ?? fig;
    if (!item) return;
    this.pushHistory();
    item.visible = visible;
    this.emit();
  }

  setParams(id: string, patch: Partial<BodyParams>) {
    const fig = this.state.figures.find((f) => f.id === id);
    if (!fig) return;
    fig.params = clampParams({ ...fig.params, ...patch });
    const view = this.views.find((v) => v.data.id === id);
    view?.rebuild();
    this.emit();
  }

  setDetailedFeet(id: string, on: boolean) {
    const view = this.views.find((v) => v.data.id === id);
    if (!view || partChoice(view.data).feet === on) return;
    this.pushHistory();
    // Settle any old dropdown value first, so changing the feet leaves the hands as they were shown.
    view.data.detailedHands = partChoice(view.data).hands;
    delete view.data.bodyModel;
    view.data.detailedFeet = on;
    view.rebuild(true);
    if (this.state.selection.figureId === id && this.state.selection.bone && !view.bones.has(this.state.selection.bone)) {
      this.state.selection.bone = null;
    }
    view.updateSkeleton(this.state.jointLimits, null);
    this.touch();
  }

  /** Switches between the classic tube hands and the MakeHuman hands. Bones and pose are untouched. */
  setDetailedHands(id: string, on: boolean) {
    const view = this.views.find((v) => v.data.id === id);
    if (!view || partChoice(view.data).hands === on) return;
    this.pushHistory();
    // Settle any old dropdown value first, so changing the hands leaves the feet as they were shown.
    view.data.detailedFeet = partChoice(view.data).feet;
    delete view.data.bodyModel;
    view.data.detailedHands = on;
    view.rebuild(true);
    view.updateSkeleton(this.state.jointLimits, null);
    this.touch();
  }

  setFace(id: string, patch: Partial<FaceShape>) {
    const fig = this.state.figures.find((f) => f.id === id);
    if (!fig) return;
    fig.face = clampFace({ ...clampFace(fig.face), ...patch });
    this.emit();
  }

  applyFacePreset(id: string, presetId: string) {
    const preset = FACE_PRESETS.find((p) => p.id === presetId);
    const fig = this.state.figures.find((f) => f.id === id);
    if (!preset || !fig) return;
    this.pushHistory();
    fig.face = { ...preset.face };
    this.emit();
  }

  setDetailedHead(id: string, on: boolean) {
    const fig = this.state.figures.find((f) => f.id === id);
    if (!fig || fig.detailedHead === on) return;
    this.pushHistory();
    fig.detailedHead = on;
    this.emit();
  }

  selectFacePoint(figureId: string, index: number | null) {
    this.state.selection = { figureId, bone: null, facePoint: index };
    this.touch();
  }

  setFaceMirror(id: string, on: boolean) {
    const fig = this.state.figures.find((f) => f.id === id);
    if (!fig || fig.faceMirror === on) return;
    this.pushHistory();
    fig.faceMirror = on;
    this.emit();
  }

  resetFaceOffsets(id: string) {
    const fig = this.state.figures.find((f) => f.id === id);
    if (!fig) return;
    this.pushHistory();
    fig.faceOffsets = clampFaceOffsets(null);
    this.emit();
  }

  private normalizeFigure(fig: FigureData) {
    // Map older files (old dropdown value, detailedBody flag) onto the two checkboxes, then drop the old fields.
    const choice = partChoice(fig);
    fig.detailedHands = choice.hands;
    fig.detailedFeet = choice.feet;
    delete fig.bodyModel;
    delete (fig as FigureData & { detailedBody?: unknown }).detailedBody;
    fig.detailedHead = fig.detailedHead === true;
    const turn = fig.rotation;
    if (turn && Number.isFinite(turn.x) && Number.isFinite(turn.y) && Number.isFinite(turn.z)) {
      fig.rotation = { x: turn.x, y: turn.y, z: turn.z };
    } else {
      fig.rotation = { x: 0, y: Number(fig.rotationY) || 0, z: 0 };
    }
    fig.rotationY = fig.rotation.y;
    fig.face = clampFace(fig.face);
    fig.faceOffsets = clampFaceOffsets(fig.faceOffsets);
    if (typeof fig.faceMirror !== "boolean") fig.faceMirror = true;
  }

  /**
   * Face tab. Frames the selected head from the front when opening, or when
   * the selected figure changes while the tab is already open.
   */
  setFaceEdit(on: boolean, frame = false) {
    const changed = this.faceEdit !== on;
    this.faceEdit = on;
    if (!on) {
      this.faceDrag = null;
      this.hoverFace = null;
      if (this.mode === "orbit") this.orbit.enabled = true;
    }
    if (on && (changed || frame)) this.frameHead();
    if (!on && changed && this.mode === "orbit") {
      this.hint.textContent = "Orbit · left drag look · right drag pan · scroll zoom";
    }
    this.syncGizmo();
    if (changed) this.emit();
  }

  private frameHead() {
    const view = this.selected();
    const head = view?.bones.get("head");
    if (!view || !head) return;
    const center = new Vector3();
    head.getWorldPosition(center);
    const len = Math.max(0.12, headLength(view.segments) * view.data.scale);
    center.y += len * 0.42;
    const front = new Vector3(0, 0, 1).applyQuaternion(view.group.quaternion);
    const dist = Math.max(0.28, len * 2.6);
    this.mode = "orbit";
    this.orbit.enabled = true;
    this.orbit.target.copy(center);
    this.camera.position.copy(center).addScaledVector(front, dist);
    this.orbit.update();
    this.syncFlyFromCamera();
    this.hint.textContent = "Face · drag a point · arrows nudge · Alt one point · Shift in/out";
    this.cameraDirty = true;
  }

  /** Joints that exist on this figure. Simple feet omit the toe bones. */
  rigNames(id: string): string[] {
    const view = this.views.find((v) => v.data.id === id);
    if (!view) return [];
    return jointNames().filter((name) => view.bones.has(name));
  }

  /**
   * Pose the selected figure from the reference photo. MediaPipe runs in the
   * browser. IK is turned off so the angles stay where the match put them.
   * Returns a short note for the panel.
   */
  async matchPoseFromReference(): Promise<string> {
    if (!this.reference.src) return "Load a photo first.";
    const view = this.selected();
    if (!view) return "Select a figure first.";
    const image = await this.referenceImage();
    let landmarks;
    try {
      landmarks = await detectPose(image);
    } catch (err) {
      console.error("Posewright: pose model failed to load", err);
      return poseLoadMessage(err);
    }
    if (!landmarks) return "No person found. Photographs of real people work; drawings and anime usually do not.";
    console.info(`Posewright: pose from the ${landmarks.source}`, landmarks.quality);
    this.camera.updateMatrixWorld();
    const camRight = new Vector3();
    const camUp = new Vector3();
    const camBack = new Vector3();
    this.camera.matrixWorld.extractBasis(camRight, camUp, camBack);
    const solved = poseFromWorldLandmarks(landmarks.world, view.data.pose, {
      landmarks: landmarks.image,
      aspect: landmarks.aspect,
      flipX: this.reference.flipX === true,
      camera: {
        fov: this.camera.fov,
        right: { x: camRight.x, y: camRight.y, z: camRight.z },
        up: { x: camUp.x, y: camUp.y, z: camUp.z },
        // The camera looks down its own -Z, so the look direction is the negated basis Z.
        forward: { x: -camBack.x, y: -camBack.y, z: -camBack.z },
      },
      figureRotation: view.data.rotation ?? { x: 0, y: view.data.rotationY ?? 0, z: 0 },
      segments: view.segments,
    });
    if (!solved) return "The shoulders and hips are hidden, so there is nothing to match.";
    this.pushHistory();
    view.data.ik = false;
    for (const [name, euler] of Object.entries(solved)) {
      if (!euler || !view.bones.has(name)) continue;
      view.data.pose[name] = euler;
    }
    view.updateSkeleton(this.state.jointLimits, null);
    view.captureTargets();
    this.touch();
    const legs = solved["upperLeg.L"] || solved["upperLeg.R"];
    const arms = solved["upperArm.L"] || solved["upperArm.R"];
    if (!landmarks.quality.plausible) {
      return `Pose applied to ${view.data.name}, but the person was hard to find in this photo (it looked ${landmarks.quality.issues.join(" and ") || "unclear"}), so check it closely.`;
    }
    if (arms && !legs) return `Upper body applied to ${view.data.name}. The legs were not visible, so they were left as they were.`;
    if (legs && !arms) return `Legs applied to ${view.data.name}. The arms were not visible, so they were left as they were.`;
    return `Pose applied to ${view.data.name}. It is a starting point, so fix anything that looks wrong.`;
  }

  private referenceImage(): Promise<HTMLImageElement> {
    const current = this.refImg;
    if (current.complete && current.naturalWidth > 0 && current.src === this.reference.src) {
      return Promise.resolve(current);
    }
    const src = this.reference.src;
    return new Promise((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => reject(new Error("Could not read that photo."));
      if (src) image.src = src;
      else reject(new Error("Load a photo first."));
    });
  }

  applyBodyPreset(id: string, presetId: string) {
    const preset = BODY_PRESETS.find((p) => p.id === presetId);
    const fig = this.state.figures.find((f) => f.id === id);
    if (!preset || !fig) return;
    this.pushHistory();
    const view = this.views.find((v) => v.data.id === id);
    // With IK on, keep the pose that is on screen: bake it, rebuild with the
    // new proportions, then move the targets onto the new body. Otherwise the
    // solver would stretch the new limbs toward targets set for the old body.
    if (view?.data.ik) {
      view.updateSkeleton(this.state.jointLimits, null);
      view.bakePose(this.state.jointLimits);
    }
    fig.params = { ...preset.params };
    view?.rebuild(true);
    if (view?.data.ik) view.syncIkTargets(this.state.jointLimits);
    this.touch();
  }

  applyPosePreset(poseId: string) {
    const view = this.selected();
    const preset = POSE_PRESETS.find((p) => p.id === poseId);
    if (!view || !preset) return;
    this.pushHistory();
    // Place the preset with IK out of the way. If the solver ran here it would
    // pull the new pose back toward the old targets (and the floor placement
    // would measure that mangled pose). Targets are re-synced at the end.
    const ik = view.data.ik;
    view.data.ik = false;
    const prev = view.data.rotation ?? { x: 0, y: view.data.rotationY, z: 0 };
    const tipped = Math.abs(prev.x) > 1 || Math.abs(prev.z) > 1;
    view.data.rotation = { x: preset.rotation?.x ?? 0, y: prev.y, z: preset.rotation?.z ?? 0 };
    view.data.rotationY = prev.y;
    view.data.pose = clone(preset.pose) as Pose;
    view.data.pelvisOffset = { x: 0, y: 0, z: 0 };
    if (preset.plant || tipped || preset.rotation) {
      view.data.position.y = 0;
      view.updateSkeleton(false, null);
      const low = preset.plant ? view.surfaceMinY() : view.soleY();
      if (Number.isFinite(low)) view.data.position.y -= low;
    }
    view.data.ik = ik;
    view.syncIkTargets(this.state.jointLimits);
    this.touch();
  }

  applyHand(side: "L" | "R" | "both", preset: HandPreset) {
    const view = this.selected();
    if (!view) return;
    this.pushHistory();
    if (side !== "R") writeHand(view.data.pose, "L", preset);
    if (side !== "L") writeHand(view.data.pose, "R", preset);
    this.touch();
  }

  applyToes(side: "L" | "R" | "both", preset: ToePreset) {
    const view = this.selected();
    if (!view) return;
    this.pushHistory();
    if (side !== "R") writeToes(view.data.pose, "L", preset);
    if (side !== "L") writeToes(view.data.pose, "R", preset);
    this.touch();
  }

  mirror(direction: "L2R" | "R2L") {
    const view = this.selected();
    if (!view) return;
    this.pushHistory();
    // IK overwrites driven joints from the old targets every frame. Bake the
    // pose that is actually on screen, mirror that, then recapture targets
    // from the mirrored skeleton so the solver does not pull the limbs back.
    if (view.data.ik) {
      view.updateSkeleton(this.state.jointLimits, null);
      view.bakePose(this.state.jointLimits);
    }
    view.data.pose = mirrorPose(view.data.pose, direction);
    view.syncIkTargets(this.state.jointLimits);
    this.touch();
  }

  setIk(on: boolean) {
    const view = this.selected();
    if (!view) return;
    // Clicking IK while it is already on used to recapture targets from the
    // stale FK pose and snap the figure back to it. Nothing to do here.
    if (view.data.ik === on) return;
    this.pushHistory();
    if (on) {
      // Targets come from the pose on screen, so the first solve is a no-op.
      view.syncIkTargets(this.state.jointLimits);
    } else {
      view.updateSkeleton(this.state.jointLimits, null);
      view.bakePose(this.state.jointLimits);
    }
    view.data.ik = on;
    this.touch();
  }

  setJointLimits(on: boolean) {
    this.state.jointLimits = on;
    this.emit();
  }

  setShowJoints(on: boolean) {
    this.state.showJoints = on;
    this.emit();
  }

  setShowGrid(on: boolean) {
    this.state.showGrid = on;
    this.grid.visible = on;
    this.emit();
  }

  setShowBody(on: boolean) {
    this.state.showBody = on;
    this.emit();
  }

  selectBone(figureId: string, bone: string | null) {
    this.state.selection = { figureId, bone, facePoint: null };
    if (bone) this.state.tool = "rotate";
    this.touch();
  }

  /** Step through the selected figure's joints. Tab / Shift+Tab. */
  cycleJoint(dir: number) {
    const view = this.selected();
    if (!view) return;
    const names = jointNames().filter((name) => view.bones.has(name));
    if (!names.length) return;
    const cur = this.state.selection.bone;
    let i = cur ? names.indexOf(cur) : -1;
    if (i < 0) i = dir > 0 ? -1 : 0;
    const next = names[(i + dir + names.length) % names.length];
    this.selectBone(view.data.id, next);
  }

  cycleFigure(dir: number) {
    const ids = this.state.figures.map((f) => f.id);
    if (!ids.length) return;
    const i = Math.max(0, ids.indexOf(this.state.selection.figureId ?? ""));
    const next = ids[(i + dir + ids.length) % ids.length];
    this.state.selection = { figureId: next, bone: this.state.selection.bone };
    this.touch();
  }

  solverDrives(bone: string) {
    return DRIVEN.has(bone);
  }

  /**
   * Write one stored Euler axis in degrees. If IK is currently driving this
   * joint, bake the solved pose and turn IK off so the typed angle sticks.
   */
  setJointEuler(axis: "x" | "y" | "z", value: number) {
    const view = this.selected();
    const bone = this.state.selection.bone;
    if (!view || !bone || !Number.isFinite(value)) return;
    this.releaseIkIfDriven(view, bone);
    const cur = { ...(view.data.pose[bone] ?? { x: 0, y: 0, z: 0 }) };
    cur[axis] = value;
    view.data.pose[bone] = this.state.jointLimits ? clampEuler(bone, cur) : cur;
    this.emit();
  }

  /** Whole-figure XYZ degrees. Not clamped by joint limits. */
  setFigureEuler(axis: "x" | "y" | "z", value: number) {
    const view = this.selected();
    if (!view || !Number.isFinite(value)) return;
    const cur = { ...(view.data.rotation ?? { x: 0, y: view.data.rotationY, z: 0 }) };
    cur[axis] = value;
    view.data.rotation = cur;
    view.data.rotationY = cur.y;
    this.emit();
  }

  nudgeJoint(axis: "x" | "y" | "z", delta: number) {
    const prop = this.selectedProp();
    if (prop) {
      this.nudgeProp(prop, objectNudgeAxis(this.state.tool, axis), delta);
      this.emit();
      return;
    }
    const view = this.selected();
    const bone = this.state.selection.bone;
    if (!view || !Number.isFinite(delta)) return;
    if (!bone) {
      const cur = view.data.rotation?.[axis] ?? (axis === "y" ? view.data.rotationY : 0);
      this.setFigureEuler(axis, cur + delta);
      return;
    }
    this.releaseIkIfDriven(view, bone);
    const cur = view.data.pose[bone]?.[axis] ?? 0;
    this.setJointEuler(axis, cur + delta);
  }

  private nudgeProp(prop: PropView, axis: "x" | "y" | "z", delta: number) {
    if (!Number.isFinite(delta)) return;
    const sign = Math.sign(delta) || 1;
    const coarse = Math.abs(delta) >= 5;
    if (this.state.tool === "translate") {
      prop.data.position[axis] += sign * (coarse ? 0.1 : 0.02);
    } else if (this.state.tool === "scale") {
      const step = sign * (coarse ? 0.1 : 0.02);
      prop.data.size = scalePropSize(prop.data.size, axis, prop.data.size[axis] + step, prop.data.uniform === true);
    } else {
      prop.data.rotation[axis] += delta;
    }
  }

  private releaseIkIfDriven(view: FigureView, bone: string) {
    if (!view.data.ik || !DRIVEN.has(bone)) return;
    view.updateSkeleton(this.state.jointLimits, null);
    view.bakePose(this.state.jointLimits);
    view.data.ik = false;
  }

  setTool(tool: GizmoTool) {
    this.state.tool = tool;
    this.touch();
  }

  setExport(patch: Partial<SceneState["export"]>) {
    const next = { ...this.state.export, ...patch };
    if (patch.width !== undefined || patch.height !== undefined || patch.preset === "custom") {
      const snapped = snapResolution(next.width, next.height);
      next.width = snapped.width;
      next.height = snapped.height;
    }
    this.state.export = next;
    this.emit();
  }

  snapFeet() {
    const view = this.selected();
    if (!view) return;
    this.pushHistory();
    view.updateSkeleton(this.state.jointLimits, null);
    const y = view.soleY();
    if (Number.isFinite(y)) view.data.position.y -= y;
    this.touch();
  }

  getMode(): CameraMode {
    return this.mode;
  }

  getFov(): number {
    return this.camera.fov;
  }

  setScale(scale: number) {
    const view = this.selected();
    if (!view) return;
    view.data.scale = Math.min(1.8, Math.max(0.4, scale));
    this.emit();
  }

  setCameraMode(mode: CameraMode) {
    if (mode === "fly" && this.mode !== "fly") this.syncFlyFromCamera();
    if (mode === "orbit" && this.mode !== "orbit") {
      const dir = new Vector3();
      this.camera.getWorldDirection(dir);
      this.orbit.target.copy(this.camera.position).addScaledVector(dir, 2.2);
    }
    this.mode = mode;
    this.orbit.enabled = mode === "orbit";
    if (mode !== "fly" && document.pointerLockElement) document.exitPointerLock();
    this.hint.textContent =
      mode === "fly"
        ? "Fly · click to look · WASD move · A left D right · Q down E up · Shift faster · Esc release"
        : "Orbit · left drag look · right drag pan · scroll zoom";
    this.syncGizmo();
    this.emit();
  }

  setFov(fov: number) {
    this.camera.fov = Math.min(100, Math.max(20, fov));
    this.camera.updateProjectionMatrix();
    this.cameraDirty = true;
    this.emit();
  }

  frameAll() {
    this.frame(this.views.filter((v) => v.data.visible), this.props.filter((p) => p.data.visible));
  }

  frameSelected() {
    const prop = this.selectedProp();
    if (prop) {
      this.frame([], [prop]);
      return;
    }
    const v = this.selected();
    this.frame(v ? [v] : this.views, []);
  }

  private frame(list: FigureView[], props: PropView[] = []) {
    if (!list.length && !props.length) return;
    const boxMin = new Vector3(Infinity, Infinity, Infinity);
    const boxMax = new Vector3(-Infinity, -Infinity, -Infinity);
    const p = new Vector3();
    for (const view of list) {
      for (const bone of view.bones.values()) {
        bone.getWorldPosition(p);
        boxMin.min(p);
        boxMax.max(p);
      }
    }
    const box = new Box3();
    for (const prop of props) {
      prop.sync();
      box.setFromObject(prop.mesh);
      if (!box.isEmpty()) {
        boxMin.min(box.min);
        boxMax.max(box.max);
      }
    }
    const center = boxMin.clone().add(boxMax).multiplyScalar(0.5);
    const size = boxMax.clone().sub(boxMin);
    const radius = 0.5 * Math.max(size.x, size.y, size.z, 0.4);
    const fov = (this.camera.fov * Math.PI) / 180;
    const dist = Math.min(24, Math.max(0.8, radius / Math.sin(fov / 2)));
    if (this.mode === "orbit") {
      const dir = this.camera.position.clone().sub(this.orbit.target);
      if (dir.lengthSq() < 1e-4) dir.set(0.4, 0.25, 1);
      dir.normalize();
      this.orbit.target.copy(center);
      this.camera.position.copy(center).addScaledVector(dir, dist * 1.15);
      this.orbit.update();
    } else {
      const look = new Vector3();
      this.camera.getWorldDirection(look);
      this.camera.position.copy(center).addScaledVector(look, -dist);
      this.syncFlyFromCamera();
    }
    this.cameraDirty = true;
  }

  resetCamera() {
    this.mode = "orbit";
    this.orbit.enabled = true;
    this.camera.position.set(1.55, 1.22, 3.15);
    this.camera.fov = 50;
    this.camera.updateProjectionMatrix();
    this.orbit.target.set(0, 0.95, 0);
    this.orbit.update();
    this.syncFlyFromCamera();
    this.hint.textContent = "Orbit · left drag look · right drag pan · scroll zoom";
    this.emit();
  }

  private syncFlyFromCamera() {
    const dir = new Vector3();
    this.camera.getWorldDirection(dir);
    this.fly.pitch = Math.asin(Math.min(1, Math.max(-1, dir.y)));
    this.fly.yaw = Math.atan2(-dir.x, -dir.z);
  }

  private resize() {
    const w = Math.max(1, this.host.clientWidth);
    const h = Math.max(1, this.host.clientHeight);
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.overlay.width = w;
    this.overlay.height = h;
    this.updateCrop();
  }

  private updateCrop() {
    const w = this.host.clientWidth;
    const h = this.host.clientHeight;
    const fit = exportCameraFit(w, h, this.state.export.width, this.state.export.height, this.camera.fov);
    this.crop.style.left = `${fit.x}px`;
    this.crop.style.top = `${fit.y}px`;
    this.crop.style.width = `${fit.w}px`;
    this.crop.style.height = `${fit.h}px`;
    this.layoutReference();
  }

  private tick(now: number) {
    if (this.disposed) return;
    const dt = Math.min(0.05, (now - this.last) / 1000);
    this.last = now;
    if (this.mode === "fly") this.stepFly(dt);
    else this.fly.speed = 0;
    if (this.mode === "orbit") this.orbit.update();
    const skip = this.skipBone;
    for (const view of this.views) {
      view.rebuild();
      view.updateSkeleton(this.state.jointLimits, view.data.id === this.state.selection.figureId ? skip : null);
    }
    for (const prop of this.props) prop.sync();
    this.presentLiveView();
    this.updateCrop();
    this.drawViewportOverlay();
    if (this.liveTransparent) {
      // Let the photo behind show through the backdrop and the floor.
      this.scene.background = null;
      this.ground.visible = false;
      this.grid.visible = false;
    }
    this.renderer.render(this.scene, this.camera);
    if (this.cameraDirty && !this.previewRunning) {
      this.cameraDirty = false;
      this.schedulePreview();
    } else {
      this.cameraDirty = false;
    }
    this.raf = requestAnimationFrame(this.tick);
  }

  /** Put the shaded viewport back. Export passes borrow the same meshes. */
  private presentLiveView() {
    const bg = this.scene.background;
    if (bg instanceof Color) bg.set("#14181d");
    else this.scene.background = new Color("#14181d");
    for (const helper of this.helpers) helper.visible = true;
    this.grid.visible = this.state.showGrid;
    this.gizmo.getHelper().visible = true;
    for (const view of this.views) {
      const selected = !this.state.selection.propId && view.data.id === this.state.selection.figureId;
      view.mesh.material = view.beauty;
      view.setViewportBody(this.state.showBody);
      view.setMarkerStyle(
        selected ? this.state.selection.bone : null,
        this.hoverBone,
        this.state.showJoints || !this.state.showBody,
      );
      view.setFaceGuide(view.data.detailedHead === true || (this.faceEdit && selected));
      if (view.facePoints.visible) {
        view.syncFaceGuide();
        const point = selected ? (this.state.selection.facePoint ?? null) : null;
        view.tintFacePoints(point, selected ? this.hoverFace : null);
      }
    }
    this.paintProps("beauty");
  }

  private stepFly(dt: number) {
    const speed = (this.keys.has("ShiftLeft") || this.keys.has("ShiftRight") ? 4.8 : 1.9) * dt;
    const yaw = this.fly.yaw;
    const pitch = this.fly.pitch;
    const forward = new Vector3(-Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), -Math.cos(yaw) * Math.cos(pitch));
    const right = new Vector3(Math.cos(yaw), 0, -Math.sin(yaw));
    const before = this.camera.position.clone();
    if (this.keys.has("KeyW")) this.camera.position.addScaledVector(forward, speed);
    if (this.keys.has("KeyS")) this.camera.position.addScaledVector(forward, -speed);
    if (this.keys.has("KeyD")) this.camera.position.addScaledVector(right, speed);
    if (this.keys.has("KeyA")) this.camera.position.addScaledVector(right, -speed);
    if (this.keys.has("KeyE")) this.camera.position.y += speed;
    if (this.keys.has("KeyQ")) this.camera.position.y -= speed;
    const look = this.camera.position.clone().add(forward);
    this.camera.up.set(0, 1, 0);
    this.camera.lookAt(look);
    const moved = this.camera.position.distanceTo(before);
    this.fly.speed = dt > 0 ? moved / dt : 0;
    if (moved > 0) this.cameraDirty = true;
  }

  private hoverBone: string | null = null;
  private hoverFace: number | null = null;
  private faceDrag: { index: number; x: number; y: number; pushed: boolean; base: Vec3[] } | null = null;
  private faceA = new Vector3();
  private faceB = new Vector3();
  private faceC = new Vector3();
  private faceM = new Matrix4();
  private down = { x: 0, y: 0 };

  private onPointerDown = (e: PointerEvent) => {
    this.down.x = e.clientX;
    this.down.y = e.clientY;
    if (!this.faceEdit || e.button !== 0) return;
    const hit = this.pickFacePoint(e);
    const view = this.selected();
    if (hit == null || !view) return;
    this.faceDrag = { index: hit, x: e.clientX, y: e.clientY, pushed: false, base: clone(view.data.faceOffsets) };
    this.orbit.enabled = false;
    this.state.selection = { figureId: view.data.id, bone: null, facePoint: hit };
    this.renderer.domElement.setPointerCapture(e.pointerId);
    this.touch();
  };

  private onPointerMove = (e: PointerEvent) => {
    if (this.faceDrag) {
      this.updateFaceDrag(e);
      return;
    }
    if (document.pointerLockElement === this.renderer.domElement && this.mode === "fly") {
      this.fly.yaw -= e.movementX * 0.0022;
      this.fly.pitch -= e.movementY * 0.0022;
      this.fly.pitch = Math.min(1.35, Math.max(-1.35, this.fly.pitch));
      return;
    }
    this.pointerFrom(e);
    this.raycaster.setFromCamera(this.pointer, this.camera);
    const markers = this.views.flatMap((v) => (v.data.visible ? [...v.markers.values()] : []));
    const hit = this.raycaster.intersectObjects(markers, false)[0];
    this.hoverBone = hit ? (hit.object.userData.bone as string) : null;
    this.hoverFace = this.faceEdit ? this.pickFacePoint(e) : null;
    this.renderer.domElement.style.cursor = this.hoverFace != null ? "pointer" : "";
  };

  private onPointerUp = (e: PointerEvent) => {
    if (this.faceDrag) {
      const moved = this.faceDrag.pushed;
      this.faceDrag = null;
      if (this.mode === "orbit") this.orbit.enabled = true;
      this.renderer.domElement.style.cursor = "";
      if (moved) this.emit();
      return;
    }
    if (this.suppressPick) {
      this.suppressPick = false;
      return;
    }
    const dx = e.clientX - this.down.x;
    const dy = e.clientY - this.down.y;
    if (dx * dx + dy * dy > 16) return;
    if (this.faceEdit) {
      const hit = this.pickFacePoint(e);
      this.state.selection = { figureId: this.state.selection.figureId, bone: null, facePoint: hit };
      this.touch();
      return;
    }
    this.pointerFrom(e);
    this.raycaster.setFromCamera(this.pointer, this.camera);
    const pickable = this.state.showJoints || !this.state.showBody;
    const markers = this.views.flatMap((v) => (v.data.visible && pickable ? [...v.markers.values()] : []));
    const hit = this.raycaster.intersectObjects(markers, false)[0];
    if (hit) {
      this.state.selection = {
        figureId: hit.object.userData.figureId as string,
        bone: hit.object.userData.bone as string,
        facePoint: null,
        propId: null,
      };
      this.touch();
      return;
    }
    const meshes = [
      ...this.views.filter((v) => v.data.visible).map((v) => v.mesh),
      ...this.props.filter((p) => p.data.visible).map((p) => p.mesh),
    ];
    const body = this.raycaster.intersectObjects(meshes, false)[0];
    if (body) {
      const prop = this.props.find((p) => p.mesh === body.object);
      if (prop) {
        this.state.selection = { figureId: this.state.selection.figureId, bone: null, facePoint: null, propId: prop.data.id };
      } else {
        const view = this.views.find((v) => v.mesh === body.object);
        if (view) this.state.selection = { figureId: view.data.id, bone: null, facePoint: null, propId: null };
      }
      this.touch();
      return;
    }
    this.state.selection = { figureId: this.state.selection.figureId, bone: null, facePoint: null };
    this.touch();
  };

  private pointerFrom(e: PointerEvent) {
    const rect = this.renderer.domElement.getBoundingClientRect();
    this.pointer.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
    this.pointer.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
  }

  /** Nearest landmark under the cursor, in the selected figure only. */
  private pickFacePoint(e: PointerEvent): number | null {
    const view = this.selected();
    if (!view || !view.facePoints.visible) return null;
    const rect = this.renderer.domElement.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    let best = -1;
    let bestD = 16 * 16;
    for (let i = 0; i < 68; i++) {
      if (!view.faceWorld(i, this.faceA)) continue;
      this.faceA.project(this.camera);
      if (this.faceA.z < -1 || this.faceA.z > 1) continue;
      const sx = (this.faceA.x * 0.5 + 0.5) * rect.width;
      const sy = (-this.faceA.y * 0.5 + 0.5) * rect.height;
      const d = (sx - x) * (sx - x) + (sy - y) * (sy - y);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
    return best < 0 ? null : best;
  }

  /** Screen pixels to a head-local move. Shift keeps only the in/out axis. */
  private faceScreenDelta(view: FigureView, index: number, dxPx: number, dyPx: number, depth: boolean): Vec3 {
    const head = view.bones.get("head");
    if (!head || !view.faceWorld(index, this.faceA)) return { x: 0, y: 0, z: 0 };
    const dist = Math.max(0.05, this.camera.position.distanceTo(this.faceA));
    const rect = this.renderer.domElement.getBoundingClientRect();
    const worldPerPx = (2 * Math.tan((this.camera.fov * Math.PI) / 360) * dist) / Math.max(1, rect.height);
    const world = this.faceB;
    if (depth) {
      world.set(0, 0, 1).transformDirection(head.matrixWorld).multiplyScalar(-dyPx * worldPerPx);
    } else {
      const right = this.faceC.set(1, 0, 0).applyQuaternion(this.camera.quaternion);
      const up = this.faceA.set(0, 1, 0).applyQuaternion(this.camera.quaternion);
      world.copy(right).multiplyScalar(dxPx * worldPerPx).addScaledVector(up, -dyPx * worldPerPx);
    }
    const origin = this.faceC.setFromMatrixPosition(head.matrixWorld);
    const end = this.faceA.copy(origin).add(world);
    this.faceM.copy(head.matrixWorld).invert();
    origin.applyMatrix4(this.faceM);
    end.applyMatrix4(this.faceM);
    end.sub(origin);
    if (depth) return { x: 0, y: 0, z: end.z };
    return { x: end.x, y: end.y, z: 0 };
  }

  private updateFaceDrag(e: PointerEvent) {
    const drag = this.faceDrag;
    const view = this.selected();
    if (!drag || !view) return;
    const dx = e.clientX - drag.x;
    const dy = e.clientY - drag.y;
    if (!drag.pushed && dx * dx + dy * dy < 4) return;
    if (!drag.pushed) {
      this.pushHistory();
      drag.pushed = true;
    }
    const delta = this.faceScreenDelta(view, drag.index, dx, dy, e.shiftKey);
    view.data.faceOffsets = applyFaceOffset(drag.base, drag.index, delta, {
      isolate: e.altKey,
      mirror: view.data.faceMirror !== false,
    });
    this.renderer.domElement.style.cursor = "grabbing";
  }

  private nudgeFacePoint(index: number, code: string, shift: boolean, isolate: boolean) {
    const view = this.selected();
    if (!view) return;
    const px = shift ? 28 : 8;
    let dx = 0;
    let dy = 0;
    let depth = false;
    if (code === "ArrowRight" || code === "Numpad6") dx = px;
    else if (code === "ArrowLeft" || code === "Numpad4") dx = -px;
    else if (code === "ArrowUp" || code === "Numpad8") dy = -px;
    else if (code === "ArrowDown" || code === "Numpad2") dy = px;
    else if (code === "Period" || code === "Numpad3") {
      depth = true;
      dy = -px;
    } else if (code === "Comma" || code === "Numpad1") {
      depth = true;
      dy = px;
    } else return;
    const delta = this.faceScreenDelta(view, index, dx, dy, depth);
    view.data.faceOffsets = applyFaceOffset(view.data.faceOffsets, index, delta, {
      isolate,
      mirror: view.data.faceMirror !== false,
    });
    this.emit();
  }

  private cycleFacePoint(dir: number) {
    const view = this.selected();
    if (!view) return;
    const cur = this.state.selection.facePoint;
    const i = cur == null || cur < 0 || cur > 67 ? (dir > 0 ? -1 : 0) : cur;
    const next = (i + dir + 68) % 68;
    this.selectFacePoint(view.data.id, next);
  }

  private typingTarget(target: EventTarget | null): boolean {
    return target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement;
  }

  private onKeyDown = (e: KeyboardEvent) => {
    if (this.typingTarget(e.target)) return;
    this.keys.add(e.code);
    const key = e.key.toLowerCase();
    if (e.key === "?" || (e.shiftKey && e.key === "/")) {
      this.onHelp?.();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && key === "z") {
      e.preventDefault();
      if (e.shiftKey) this.redo();
      else this.undo();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && key === "y") {
      e.preventDefault();
      this.redo();
      return;
    }
    if (e.key === "Delete") {
      this.deleteSelected();
      return;
    }
    if (e.key === "Tab") {
      e.preventDefault();
      if (this.faceEdit) this.cycleFacePoint(e.shiftKey ? -1 : 1);
      else this.cycleJoint(e.shiftKey ? -1 : 1);
      return;
    }
    if (e.key === "[" || e.key === "]") {
      e.preventDefault();
      this.cycleFigure(e.key === "]" ? 1 : -1);
      return;
    }
    if (!e.ctrlKey && !e.metaKey) {
      const nudge = nudgeFromCode(e.code);
      if (nudge && this.faceEdit) {
        const point = this.state.selection.facePoint;
        if (point != null) {
          e.preventDefault();
          if (!e.repeat) this.pushHistory();
          this.nudgeFacePoint(point, e.code, e.shiftKey, e.altKey);
        } else {
          e.preventDefault();
        }
        return;
      }
      if (nudge && !e.altKey) {
        e.preventDefault();
        if (!e.repeat) this.pushHistory();
        const step = e.shiftKey ? 5 : 1;
        this.nudgeJoint(nudge.axis, nudge.sign * step);
        return;
      }
    }
    if (this.mode === "fly" && (key === "e" || key === "q")) return;
    if (key === "g") this.setTool("translate");
    else if (key === "r") this.setTool("rotate");
    else if (key === "f") this.frameSelected();
    else if (key === "c") this.setCameraMode(this.mode === "orbit" ? "fly" : "orbit");
    else if (key === "e") void this.exportAll();
  };

  private onKeyUp = (e: KeyboardEvent) => {
    this.keys.delete(e.code);
  };

  private clearKeys = () => {
    this.keys.clear();
  };

  private onLock = () => {
    if (document.pointerLockElement !== this.renderer.domElement) this.keys.clear();
  };

  onHelp: (() => void) | null = null;

  private syncGizmo() {
    if (this.faceEdit) {
      this.gizmo.detach();
      return;
    }
    const prop = this.selectedProp();
    this.gizmo.enabled = this.mode === "orbit";
    if (prop && this.mode === "orbit") {
      this.gizmo.attach(prop.group);
      const tool = this.state.tool;
      this.gizmo.setMode(tool === "rotate" ? "rotate" : tool === "scale" ? "scale" : "translate");
      this.gizmo.space = tool === "translate" ? "world" : "local";
      this.gizmo.showX = this.gizmo.showY = this.gizmo.showZ = true;
      return;
    }
    const view = this.selected();
    this.gizmo.enabled = this.mode === "orbit";
    if (!view || this.mode === "fly") {
      this.gizmo.detach();
      return;
    }
    const bone = this.state.selection.bone;
    const tool = this.state.tool;
    const ikKey = bone ? IK_BONE[bone] : undefined;
    const driven = !!view.data.ik && !!bone && DRIVEN.has(bone);
    if (!bone || tool === "scale") {
      this.gizmo.attach(view.group);
      this.gizmo.setMode(tool === "rotate" ? "rotate" : tool === "scale" ? "scale" : "translate");
      this.gizmo.space = tool === "rotate" ? "local" : "world";
      this.gizmo.showX = true;
      this.gizmo.showY = true;
      this.gizmo.showZ = true;
      return;
    }
    if (view.data.ik && ikKey && tool === "translate") {
      const helper = view.targets.get(ikKey);
      if (!helper) return;
      this.gizmo.attach(helper);
      this.gizmo.setMode("translate");
      this.gizmo.space = "local";
      this.gizmo.showX = this.gizmo.showY = this.gizmo.showZ = true;
      return;
    }
    if (driven || tool !== "rotate") {
      this.gizmo.detach();
      return;
    }
    const b = view.bones.get(bone);
    if (!b) return;
    this.gizmo.attach(b);
    this.gizmo.setMode("rotate");
    this.gizmo.space = "local";
    this.gizmo.showX = this.gizmo.showY = this.gizmo.showZ = true;
  }

  private onGizmo() {
    const obj = this.gizmo.object;
    const prop = this.selectedProp();
    if (prop && obj === prop.group) {
      const deg = 180 / Math.PI;
      prop.data.position = { x: obj.position.x, y: obj.position.y, z: obj.position.z };
      prop.data.rotation = { x: obj.rotation.x * deg, y: obj.rotation.y * deg, z: obj.rotation.z * deg };
      if (prop.data.uniform) {
        const prev = prop.data.size;
        let axis: "x" | "y" | "z" = "x";
        let best = -1;
        for (const a of ["x", "y", "z"] as const) {
          const d = Math.abs(obj.scale[a] - prev[a]);
          if (d > best) {
            best = d;
            axis = a;
          }
        }
        prop.data.size = scalePropSize(prev, axis, obj.scale[axis], true);
      } else {
        prop.data.size = {
          x: clampPropAxis(obj.scale.x),
          y: clampPropAxis(obj.scale.y),
          z: clampPropAxis(obj.scale.z),
        };
      }
      obj.scale.set(prop.data.size.x, prop.data.size.y, prop.data.size.z);
      this.emit();
      return;
    }
    const view = this.selected();
    if (!view || !obj) return;
    if (obj === view.group) {
      view.data.position = { x: obj.position.x, y: obj.position.y, z: obj.position.z };
      const deg = 180 / Math.PI;
      view.data.rotation = {
        x: obj.rotation.x * deg,
        y: obj.rotation.y * deg,
        z: obj.rotation.z * deg,
      };
      view.data.rotationY = view.data.rotation.y;
      const s = (obj.scale.x + obj.scale.y + obj.scale.z) / 3;
      obj.scale.setScalar(s);
      view.data.scale = s;
      this.skipBone = null;
      view.holdTarget = null;
      return;
    }
    if (obj instanceof Object && view.targets.has(obj.name)) {
      view.holdTarget = obj.name;
      if (obj.name === "pelvis") {
        const hips = view.segments.find((s) => s.name === "upperLeg.L") ?? view.segments.find((s) => s.name === "hips");
        if (hips) {
          view.data.pelvisOffset = {
            x: obj.position.x - hips.head.x,
            y: obj.position.y - hips.head.y,
            z: obj.position.z - hips.head.z,
          };
        }
      } else {
        const key = obj.name as keyof FigureData["ikTargets"];
        view.data.ikTargets[key] = { x: obj.position.x, y: obj.position.y, z: obj.position.z };
      }
      return;
    }
    const boneName = obj.name;
    if (view.bones.has(boneName)) {
      this.skipBone = boneName;
      const stoopOnly = composedEuler(boneName, {}, view.data.params, false);
      const prevUser = view.data.pose[boneName] ?? { x: 0, y: 0, z: 0 };
      const euler = view.readEuler(boneName, {
        x: prevUser.x + stoopOnly.x,
        y: prevUser.y + stoopOnly.y,
        z: prevUser.z + stoopOnly.z,
      });
      let user = {
        x: euler.x - stoopOnly.x,
        y: euler.y - stoopOnly.y,
        z: euler.z - stoopOnly.z,
      };
      if (this.state.jointLimits) user = clampEuler(boneName, user);
      view.data.pose[boneName] = user;
      if (this.state.jointLimits) {
        const applied = composedEuler(boneName, view.data.pose, view.data.params, true);
        const drifted =
          Math.abs(applied.x - euler.x) > 0.2 ||
          Math.abs(applied.y - euler.y) > 0.2 ||
          Math.abs(applied.z - euler.z) > 0.2;
        if (drifted) view.writeEuler(boneName, applied);
      }
    }
  }

  private finishDrag() {
    const view = this.selected();
    this.skipBone = null;
    if (view) view.holdTarget = null;
    this.suppressPick = true;
    this.touch();
  }

  private exportCamera(width: number, height: number) {
    const fit = exportCameraFit(
      Math.max(1, this.host.clientWidth),
      Math.max(1, this.host.clientHeight),
      width,
      height,
      this.camera.fov,
    );
    const cam = this.camera.clone() as PerspectiveCamera;
    cam.fov = fit.fov;
    cam.aspect = width / height;
    cam.updateProjectionMatrix();
    cam.updateMatrixWorld(true);
    return cam;
  }

  private people(cam: PerspectiveCamera, width: number, height: number, only?: string): PersonPose[] {
    const out: PersonPose[] = [];
    for (const view of this.views) {
      if (!view.data.visible) continue;
      if (only && view.data.id !== only) continue;
      out.push(view.samplePose(cam, width, height, this.state.export.hideOccluded, this.raycaster));
    }
    return out;
  }

  private poseCanvas(width: number, height: number, only?: string, clear = true): HTMLCanvasElement {
    const cam = this.exportCamera(width, height);
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return canvas;
    drawOpenPose(ctx, this.people(cam, width, height, only), width, height, {
      handsFace: this.state.export.includeHandsFace,
      clear,
    });
    return canvas;
  }

  private updateWarning(people: PersonPose[], height: number) {
    const cover = bodyCoverage(people, height);
    const text =
      people.length > 0 && cover < 0.18
        ? "A figure spans under 18% of the frame. ControlNet is more reliable when the full body is larger."
        : "";
    if (text !== this.state.warning) {
      this.state.warning = text;
      this.snapshot = { v: this.snapshot.v + 1, state: this.state };
      for (const fn of this.listeners) fn();
    }
  }

  private async renderGL(
    width: number,
    height: number,
    clear: string,
    draw: (cam: PerspectiveCamera) => void,
  ): Promise<Uint8Array> {
    const cam = this.exportCamera(width, height);
    const target = new WebGLRenderTarget(width, height, { depthBuffer: true });
    target.texture.colorSpace = LinearSRGBColorSpace;
    const prev = this.scene.background;
    this.scene.background = pngColor(clear);
    for (const h of this.helpers) h.visible = false;
    for (const v of this.views) {
      for (const m of v.markers.values()) m.visible = false;
      v.setFaceGuide(false);
      v.setViewportBody(true);
    }
    this.gizmo.getHelper().visible = false;
    this.exporter.setSize(width, height, false);
    this.exporter.setRenderTarget(target);
    this.exporter.setClearColor(pngColor(clear), 1);
    draw(cam);
    this.exporter.render(this.scene, cam);
    const buf = new Uint8Array(width * height * 4);
    await this.exporter.readRenderTargetPixelsAsync(target, 0, 0, width, height, buf);
    this.exporter.setRenderTarget(null);
    target.dispose();
    this.scene.background = prev;
    for (const h of this.helpers) h.visible = true;
    this.grid.visible = this.state.showGrid;
    this.gizmo.getHelper().visible = true;
    return rgbaToRgb(buf, width, height, true);
  }

  private async glPng(width: number, height: number, clear: string, prepare: () => void): Promise<Blob> {
    const rgb = await this.renderGL(width, height, clear, () => prepare());
    for (const v of this.views) v.mesh.material = v.beauty;
    this.paintProps("beauty");
    return pngBlob(width, height, rgb);
  }

  async exportPng(kind: ExportKind, figureIndex = 0): Promise<Blob> {
    const { width, height } = this.state.export;
    if (kind === "openpose" || kind === "openpose-figure") {
      const only = kind === "openpose-figure" ? this.state.figures[figureIndex]?.id : undefined;
      const canvas = this.poseCanvas(width, height, only, true);
      const people = this.people(this.exportCamera(width, height), width, height, only);
      this.updateWarning(people, height);
      return pngBlob(width, height, canvasToRgb(canvas));
    }
    if (kind === "wire") return this.wireBlobReal(width, height);
    if (kind === "depth") return this.depthBlob(width, height);
    if (kind === "normal") {
      return this.glPng(width, height, "#8080ff", () => {
        for (const v of this.views) {
          v.mesh.material = v.normal;
          v.mesh.visible = v.data.visible;
        }
        this.paintProps("normal");
      });
    }
    if (kind === "mask" || kind === "mask-figure") {
      const only = kind === "mask-figure" ? this.state.figures[figureIndex] : undefined;
      return this.glPng(width, height, "#000000", () => {
        for (const v of this.views) {
          const on = v.data.visible && (!only || v.data.id === only.id);
          v.mesh.visible = on;
          v.mask.color.copy(pngColor(only ? "#ffffff" : v.data.color));
          v.mesh.material = v.mask;
        }
        if (only) this.paintProps("hide");
        else this.paintProps("mask");
      });
    }
    if (kind === "model" || kind === "model-outline") return this.modelBlob(width, height, kind === "model-outline");
    throw new Error(`unknown export ${kind}`);
  }

  private async wireBlobReal(width: number, height: number): Promise<Blob> {
    const exp = this.state.export;
    const clear = exp.wireInvert ? "#ffffff" : "#000000";
    const cam = this.exportCamera(width, height);
    const target = new WebGLRenderTarget(width, height, { depthBuffer: true });
    target.texture.colorSpace = LinearSRGBColorSpace;
    const prev = this.scene.background;
    this.scene.background = pngColor(clear);
    for (const h of this.helpers) h.visible = false;
    for (const v of this.views) {
      for (const m of v.markers.values()) m.visible = false;
      v.setFaceGuide(false);
      v.setViewportBody(true);
    }
    this.gizmo.getHelper().visible = false;
    this.exporter.setSize(width, height, false);
    this.exporter.setRenderTarget(target);
    this.exporter.setClearColor(pngColor(clear), 1);
    this.exporter.autoClear = true;
    this.exporter.clear(true, true, true);

    if (!exp.wireXray) {
      const depthOnly = new MeshStandardMaterial({ colorWrite: false });
      for (const v of this.views) {
        v.mesh.visible = v.data.visible;
        v.mesh.material = depthOnly;
      }
      for (const prop of this.props) {
        prop.mesh.visible = prop.data.visible;
        prop.mesh.material = depthOnly;
      }
      this.exporter.render(this.scene, cam);
      depthOnly.dispose();
      this.exporter.autoClear = false;
    }
    for (const v of this.views) {
      v.mesh.visible = v.data.visible;
      const color = pngColor(exp.wireColored ? v.data.color : exp.wireInvert ? "#000000" : "#ffffff");
      v.wire.uniforms.uColor.value = color;
      v.wire.uniforms.uThickness.value = exp.wireThickness;
      v.wire.uniforms.uAA.value = exp.wireAA ? 1 : 0;
      v.wire.depthTest = !exp.wireXray;
      v.wire.depthWrite = false;
      v.mesh.material = v.wire;
    }
    for (const prop of this.props) {
      const color = pngColor(exp.wireColored ? prop.data.color : exp.wireInvert ? "#000000" : "#ffffff");
      prop.wire.color.copy(color);
      prop.mesh.visible = prop.data.visible;
      prop.mesh.material = prop.wire;
    }
    this.exporter.render(this.scene, cam);
    this.exporter.autoClear = true;
    const buf = new Uint8Array(width * height * 4);
    await this.exporter.readRenderTargetPixelsAsync(target, 0, 0, width, height, buf);
    this.exporter.setRenderTarget(null);
    target.dispose();
    this.scene.background = prev;
    for (const h of this.helpers) h.visible = true;
    this.grid.visible = this.state.showGrid;
    this.gizmo.getHelper().visible = true;
    for (const v of this.views) {
      v.mesh.material = v.beauty;
      v.mesh.visible = v.data.visible;
    }
    this.paintProps("beauty");
    return pngBlob(width, height, rgbaToRgb(buf, width, height, true));
  }

  private async depthBlob(width: number, height: number): Promise<Blob> {
    return pngBlob(width, height, await this.depthRgb(width, height));
  }

  private fitDepth(cam: PerspectiveCamera) {
    let near = cam.near;
    let far = Math.min(cam.far, 12);
    if (this.state.export.depthAuto) {
      const figureZs: number[] = [];
      const propZs: number[] = [];
      const viewZ = () => {
        this.depthScratch.applyMatrix4(cam.matrixWorldInverse);
        return -this.depthScratch.z;
      };
      for (const v of this.views) {
        if (!v.data.visible) continue;
        for (const bone of v.bones.values()) {
          bone.getWorldPosition(this.depthScratch);
          figureZs.push(viewZ());
        }
      }
      const span = new Box3();
      for (const prop of this.props) {
        if (!prop.data.visible) continue;
        prop.sync();
        span.setFromObject(prop.mesh);
        if (span.isEmpty()) continue;
        const xs = [span.min.x, span.max.x];
        const ys = [span.min.y, span.max.y];
        const zs = [span.min.z, span.max.z];
        for (const x of xs) {
          for (const y of ys) {
            for (const z of zs) {
              this.depthScratch.set(x, y, z);
              propZs.push(viewZ());
            }
          }
        }
      }
      const fitted = fitDepthRange(figureZs, propZs);
      if (fitted) {
        near = fitted.near;
        far = fitted.far;
      } else {
        near = 0.2;
        far = 8;
      }
    }
    this.depthMat.uniforms.uNear.value = near;
    this.depthMat.uniforms.uFar.value = far;
    this.depthMat.colorWrite = true;
  }

  private async depthRgb(width: number, height: number): Promise<Uint8Array> {
    const cam = this.exportCamera(width, height);
    this.fitDepth(cam);
    const rgb = await this.renderGL(width, height, "#000000", () => {
      for (const v of this.views) {
        v.mesh.material = this.depthMat;
        v.mesh.visible = v.data.visible;
      }
      this.paintProps("depth");
    });
    for (const v of this.views) v.mesh.material = v.beauty;
    this.paintProps("beauty");
    return rgb;
  }

  private async maskRgb(width: number, height: number): Promise<Uint8Array> {
    const rgb = await this.renderGL(width, height, "#000000", () => {
      for (const v of this.views) {
        v.mesh.visible = v.data.visible;
        v.mask.color.copy(pngColor(v.data.color));
        v.mesh.material = v.mask;
      }
      this.paintProps("mask");
    });
    for (const v of this.views) v.mesh.material = v.beauty;
    this.paintProps("beauty");
    return rgb;
  }

  /** Glossy shaded body on black. The bytes are sRGB, for Anima's 3D-pose ControlNet. */
  private async shadedRgb(width: number, height: number): Promise<Uint8Array> {
    const cam = this.exportCamera(width, height);
    const target = new WebGLRenderTarget(width, height, { depthBuffer: true });
    target.texture.colorSpace = LinearSRGBColorSpace;
    const prevBg = this.scene.background;
    const prevTone = this.exporter.toneMapping;
    const prevExposure = this.exporter.toneMappingExposure;
    const prevShadow = this.exporter.shadowMap.enabled;
    try {
      this.scene.background = new Color(0x000000);
      for (const h of this.helpers) h.visible = false;
      for (const v of this.views) {
        for (const m of v.markers.values()) m.visible = false;
        v.setFaceGuide(false);
        v.setViewportBody(true);
        v.mesh.material = v.anima;
        v.mesh.visible = v.data.visible;
      }
      this.paintProps("anima");
      this.gizmo.getHelper().visible = false;
      this.exporter.toneMapping = ACESFilmicToneMapping;
      this.exporter.toneMappingExposure = 1.05;
      this.exporter.shadowMap.enabled = true;
      this.exporter.shadowMap.type = PCFShadowMap;
      this.exporter.setSize(width, height, false);
      this.exporter.setRenderTarget(target);
      this.exporter.setClearColor(0x000000, 1);
      this.exporter.clear(true, true, true);
      this.exporter.render(this.scene, cam);
      const buf = new Uint8Array(width * height * 4);
      await this.exporter.readRenderTargetPixelsAsync(target, 0, 0, width, height, buf);
      return linearRgbToSrgb(rgbaToRgb(buf, width, height, true));
    } finally {
      this.exporter.setRenderTarget(null);
      target.dispose();
      this.exporter.toneMapping = prevTone;
      this.exporter.toneMappingExposure = prevExposure;
      this.exporter.shadowMap.enabled = prevShadow;
      this.scene.background = prevBg;
      for (const h of this.helpers) h.visible = true;
      this.grid.visible = this.state.showGrid;
      this.gizmo.getHelper().visible = true;
      for (const v of this.views) {
        v.mesh.material = v.beauty;
        v.setViewportBody(this.state.showBody);
      }
      this.paintProps("beauty");
    }
  }

  private async modelBlob(width: number, height: number, outline: boolean): Promise<Blob> {
    const color = await this.shadedRgb(width, height);
    if (!outline) return pngBlob(width, height, color);
    const depth = await this.depthRgb(width, height);
    const mask = await this.maskRgb(width, height);
    return pngBlob(width, height, animaOutline(color, depth, mask, width, height));
  }

  async exportJson(): Promise<Blob> {
    const { width, height } = this.state.export;
    const cam = this.exportCamera(width, height);
    const people = this.people(cam, width, height);
    this.updateWarning(people, height);
    const json = openPoseJson(people, width, height, this.state.export.includeHandsFace);
    return new Blob([json], { type: "application/json" });
  }

  async exportAll() {
    const { width, height } = this.state.export;
    const items: ZipItem[] = [];
    const scene = JSON.stringify(this.sceneRecord());
    const push = async (name: string, blob: Blob) => {
      let data = new Uint8Array(await blob.arrayBuffer());
      if (name.endsWith(".png")) data = this.withScene(data, scene);
      items.push({ name, data });
    };
    await push("openpose.png", await this.exportPng("openpose"));
    await push("wireframe.png", await this.wireBlobReal(width, height));
    await push("depth.png", await this.depthBlob(width, height));
    await push("normal.png", await this.exportPng("normal"));
    await push("mask_combined.png", await this.exportPng("mask"));
    await push("model.png", await this.exportPng("model"));
    await push("model_outline.png", await this.exportPng("model-outline"));
    await push("openpose.json", await this.exportJson());
    for (let i = 0; i < this.state.figures.length; i++) {
      if (!this.state.figures[i].visible) continue;
      const n = i + 1;
      await push(`mask_figure${n}.png`, await this.exportPng("mask-figure", i));
      await push(`openpose_figure${n}.png`, await this.exportPng("openpose-figure", i));
    }
    const settings = {
      version: 1,
      exportedAt: new Date().toISOString(),
      resolution: { width, height },
      export: this.state.export,
      camera: this.cameraBlob(),
      figures: this.state.figures,
      props: this.state.props ?? [],
    };
    items.push({ name: "settings.json", data: new TextEncoder().encode(JSON.stringify(settings, null, 2)) });
    downloadBlob(zipBlob(items), `posewright-${stamp()}.zip`);
  }

  async download(kind: ExportKind) {
    const blob = kind === "wire" ? await this.wireBlobReal(this.state.export.width, this.state.export.height) : await this.exportPng(kind);
    const png = this.withScene(new Uint8Array(await blob.arrayBuffer()));
    downloadBlob(new Blob([png as BlobPart], { type: "image/png" }), `${kind}-${stamp()}.png`);
  }

  async downloadJson() {
    downloadBlob(await this.exportJson(), `openpose-${stamp()}.json`);
  }

  /** Imported models are stored once each, as base64 GLB. Props only hold the id. The picture is unchanged. */
  private sceneRecord() {
    return {
      version: 1,
      state: this.state,
      camera: this.cameraBlob(),
      reference: this.savedReference(),
      models: savedModels(this.state.props ?? [], this.models),
    };
  }

  private withScene(png: Uint8Array, scene = JSON.stringify(this.sceneRecord())): Uint8Array {
    return embedPngText(png, SCENE_PNG_KEY, scene);
  }

  private savedReference(): (ReferenceSettings & { src: string; name: string }) | null {
    const { src, ...rest } = this.reference;
    return src ? { ...rest, src } : null;
  }

  async loadScene(file: File) {
    const buf = new Uint8Array(await file.arrayBuffer());
    const isPng = buf.length > 8 && buf[0] === 137 && buf[1] === 80 && buf[2] === 78 && buf[3] === 71;
    const embedded = isPng ? readPngText(buf, SCENE_PNG_KEY) : null;
    if (isPng && !embedded) throw new Error("That PNG has no Posewright scene.");
    let data: { version: number; state: SceneState; camera?: ReturnType<PoserEngine["cameraBlob"]>; reference?: unknown; models?: unknown };
    try {
      data = JSON.parse(embedded ?? new TextDecoder().decode(buf));
    } catch {
      throw new Error("That file is not a Posewright scene.");
    }
    if (!data?.state?.figures) throw new Error("That file is not a Posewright scene.");
    // Build imported model geometry before anything is replaced.
    const missingModels = new Set<string>();
    for (const asset of loadSavedModels(data.models)) {
      try {
        await loadModelGeometry(this.models.get(asset.id) ?? asset);
        if (!this.models.has(asset.id)) this.models.set(asset.id, asset);
      } catch {
        missingModels.add(asset.id);
      }
    }
    this.pushHistory();
    for (const v of this.views) v.dispose();
    this.views = [];
    for (const p of this.props) p.dispose();
    this.props = [];
    this.state.figures = data.state.figures.slice(0, FIGURE_CAP);
    this.state.props = (data.state.props ?? [])
      .slice(0, 16)
      .map((raw, i) => normalizeProp(raw, i + 1))
      .filter((p): p is PropData => p != null && (p.kind !== "model" || (this.models.has(p.model!) && !missingModels.has(p.model!))));
    this.state.selection = data.state.selection ?? { figureId: this.state.figures[0]?.id ?? null, bone: null };
    this.state.jointLimits = data.state.jointLimits ?? true;
    this.state.showJoints = data.state.showJoints ?? true;
    this.state.showBody = data.state.showBody ?? true;
    this.state.showGrid = data.state.showGrid ?? true;
    this.state.export = { ...this.state.export, ...data.state.export };
    this.state.tool = data.state.tool ?? "rotate";
    for (const fig of this.state.figures) {
      this.normalizeFigure(fig);
      this.attachView(fig, false);
    }
    for (const prop of this.state.props ?? []) this.attachProp(prop);
    this.nextId = Math.max(0, ...this.ids()) + 1;
    if (data.camera) this.applyCamera(data.camera);
    this.refToken++;
    const saved = normalizeReference(data.reference);
    if (saved?.src) {
      this.reference = saved;
      this.refSize = { w: 0, h: 0 };
      this.refImg.src = saved.src;
    } else {
      this.reference = { ...this.reference, src: null, name: "" };
      this.refImg.removeAttribute("src");
      this.refSize = { w: 0, h: 0 };
    }
    this.layoutReference();
    this.touch();
  }

  savePose() {
    const view = this.selected();
    if (!view) return;
    const payload = {
      version: 2,
      note: "Joint rotations are intrinsic XYZ degrees from the T-pose. X pitches, Y yaws, Z rolls.",
      name: view.data.name,
      joints: poseToJoints(view.data.pose),
      pose: view.data.pose,
      pelvisOffset: view.data.pelvisOffset,
    };
    downloadBlob(new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" }), `angles-${stamp()}.json`);
  }

  saveFigure() {
    const view = this.selected();
    if (!view) return;
    const fig = view.data;
    const payload = {
      version: 2,
      kind: "figure",
      note: "Posewright figure. joints[] are XYZ degrees from the T-pose.",
      name: fig.name,
      params: fig.params,
      position: fig.position,
      rotation: fig.rotation,
      rotationY: fig.rotation.y,
      scale: fig.scale,
      pose: fig.pose,
      joints: poseToJoints(fig.pose),
      ik: fig.ik,
      ikTargets: fig.ikTargets,
      pelvisOffset: fig.pelvisOffset,
      detailedFeet: partChoice(fig).feet,
      detailedHands: partChoice(fig).hands,
      detailedHead: fig.detailedHead === true,
      face: clampFace(fig.face),
      faceOffsets: clampFaceOffsets(fig.faceOffsets),
      faceMirror: fig.faceMirror !== false,
    };
    const slug = fig.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "figure";
    downloadBlob(new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" }), `${slug}-${stamp()}.json`);
  }

  async loadPose(file: File) {
    const view = this.selected();
    if (!view) return;
    const data = JSON.parse(await file.text()) as {
      pose?: Pose;
      joints?: { name: string; x: number; y: number; z: number }[];
      pelvisOffset?: FigureData["pelvisOffset"];
    };
    const pose = poseFromFile(data);
    if (!pose) throw new Error("That file has no joint angles.");
    this.pushHistory();
    view.data.pose = pose;
    if (data.pelvisOffset) view.data.pelvisOffset = data.pelvisOffset;
    view.updateSkeleton(this.state.jointLimits, null);
    view.captureTargets();
    this.touch();
  }

  async loadFigure(file: File) {
    const view = this.selected();
    if (!view) return;
    const data = JSON.parse(await file.text()) as {
      name?: string;
      params?: FigureData["params"];
      position?: FigureData["position"];
      rotation?: FigureData["rotation"];
      rotationY?: number;
      scale?: number;
      pose?: Pose;
      joints?: { name: string; x: number; y: number; z: number }[];
      ik?: boolean;
      ikTargets?: FigureData["ikTargets"];
      pelvisOffset?: FigureData["pelvisOffset"];
      detailedFeet?: boolean;
      detailedHands?: boolean;
      detailedHead?: boolean;
      bodyModel?: string;
      face?: FigureData["face"];
      faceOffsets?: FigureData["faceOffsets"];
      faceMirror?: boolean;
    };
    const pose = poseFromFile(data);
    if (!pose && !data.params) throw new Error("That file is not a Posewright figure.");
    this.pushHistory();
    if (data.params) view.data.params = clampParams({ ...view.data.params, ...data.params });
    if (pose) view.data.pose = pose;
    if (data.pelvisOffset) view.data.pelvisOffset = data.pelvisOffset;
    if (data.position) view.data.position = { ...data.position };
    if (data.rotation && Number.isFinite(data.rotation.x) && Number.isFinite(data.rotation.y) && Number.isFinite(data.rotation.z)) {
      view.data.rotation = { ...data.rotation };
      view.data.rotationY = data.rotation.y;
    } else if (typeof data.rotationY === "number") {
      view.data.rotation = { x: 0, y: data.rotationY, z: 0 };
      view.data.rotationY = data.rotationY;
    }
    if (typeof data.scale === "number") view.data.scale = data.scale;
    if (typeof data.name === "string" && data.name.trim()) view.data.name = data.name.slice(0, 40);
    if (typeof data.ik === "boolean") view.data.ik = data.ik;
    if (data.ikTargets) view.data.ikTargets = data.ikTargets;
    if (typeof data.detailedFeet === "boolean" || typeof data.detailedHands === "boolean" || typeof data.bodyModel === "string") {
      const choice = partChoice({
        detailedHands: data.detailedHands ?? (typeof data.bodyModel === "string" ? undefined : partChoice(view.data).hands),
        detailedFeet: typeof data.detailedFeet === "boolean" ? data.detailedFeet : partChoice(view.data).feet,
        bodyModel: data.bodyModel ?? (typeof data.detailedHands === "boolean" ? undefined : view.data.bodyModel),
      });
      view.data.detailedHands = choice.hands;
      view.data.detailedFeet = choice.feet;
      delete view.data.bodyModel;
    }
    if (typeof data.detailedHead === "boolean") view.data.detailedHead = data.detailedHead;
    if (data.face) view.data.face = clampFace(data.face);
    if (data.faceOffsets) view.data.faceOffsets = clampFaceOffsets(data.faceOffsets);
    if (typeof data.faceMirror === "boolean") view.data.faceMirror = data.faceMirror;
    view.rebuild(true);
    view.updateSkeleton(this.state.jointLimits, null);
    view.captureTargets();
    this.touch();
  }

  private cameraBlob() {
    return {
      mode: this.mode,
      fov: this.camera.fov,
      position: this.camera.position.toArray(),
      target: this.orbit.target.toArray(),
      yaw: this.fly.yaw,
      pitch: this.fly.pitch,
    };
  }

  private applyCamera(cam: ReturnType<PoserEngine["cameraBlob"]>) {
    this.camera.fov = cam.fov;
    this.camera.position.fromArray(cam.position);
    this.orbit.target.fromArray(cam.target);
    this.camera.updateProjectionMatrix();
    this.orbit.update();
    this.fly.yaw = cam.yaw;
    this.fly.pitch = cam.pitch;
    this.setCameraMode(cam.mode);
  }

  setPreviewCanvases(canvases: PoserEngine["preview"]) {
    this.preview = canvases;
    this.schedulePreview();
  }

  private schedulePreview() {
    if (this.disposed) return;
    this.previewQueued = true;
    if (this.previewRunning) return;
    window.clearTimeout(this.previewTimer);
    this.previewTimer = window.setTimeout(() => void this.flushPreview(), 180);
  }

  private async flushPreview() {
    if (this.previewRunning || this.disposed) return;
    this.previewRunning = true;
    this.previewQueued = false;
    try {
      await this.renderPreviewInner();
    } catch (err) {
      console.error("preview failed", err);
    } finally {
      this.previewRunning = false;
      // Orbit damping during a pass is not a new pose. Don't chain another full render off it.
      this.cameraDirty = false;
      if (this.previewQueued && !this.disposed) this.schedulePreview();
    }
  }

  private async renderPreviewInner() {
    const pose = this.preview.pose;
    if (!pose) return;
    const aspect = this.state.export.width / this.state.export.height;
    const w = 256;
    const h = Math.max(64, Math.round(w / aspect / 8) * 8);
    const ww = Math.round(w / 8) * 8;
    const drawInto = (el: HTMLCanvasElement | undefined, src: HTMLCanvasElement) => {
      if (!el) return;
      el.width = src.width;
      el.height = src.height;
      el.getContext("2d")?.drawImage(src, 0, 0);
    };
    const poseCanvas = this.poseCanvas(ww, h);
    drawInto(pose, poseCanvas);
    const people = this.people(this.exportCamera(ww, h), ww, h);
    this.updateWarning(people, h);
    const paint = async (el: HTMLCanvasElement | undefined, blob: Blob) => {
      if (!el) return;
      const bmp = await createImageBitmap(blob);
      el.width = bmp.width;
      el.height = bmp.height;
      el.getContext("2d")?.drawImage(bmp, 0, 0);
      bmp.close();
    };
    await paint(this.preview.wire, await this.wireBlobReal(ww, h));
    await paint(this.preview.depth, await this.depthBlob(ww, h));
    await paint(this.preview.normal, await this.smallNormal(ww, h));
    await paint(this.preview.mask, await this.smallMask(ww, h));
    await paint(this.preview.model, await this.modelBlob(ww, h, false));
    if (this.preview.align) {
      const align = document.createElement("canvas");
      align.width = ww;
      align.height = h;
      const ctx = align.getContext("2d");
      if (ctx && this.preview.wire) ctx.drawImage(this.preview.wire, 0, 0);
      const ctx2 = poseCanvas.getContext("2d");
      if (ctx && ctx2) {
        const img = ctx2.getImageData(0, 0, ww, h);
        const over = ctx.getImageData(0, 0, ww, h);
        for (let i = 0; i < img.data.length; i += 4) {
          if (img.data[i] + img.data[i + 1] + img.data[i + 2] > 12) {
            over.data[i] = img.data[i];
            over.data[i + 1] = img.data[i + 1];
            over.data[i + 2] = img.data[i + 2];
            over.data[i + 3] = 255;
          }
        }
        ctx.putImageData(over, 0, 0);
      }
      drawInto(this.preview.align, align);
    }
  }

  private async smallMask(w: number, h: number): Promise<Blob> {
    return this.glPng(w, h, "#000000", () => {
      for (const v of this.views) {
        v.mesh.visible = v.data.visible;
        v.mask.color.copy(pngColor(v.data.color));
        v.mesh.material = v.mask;
      }
      this.paintProps("mask");
    });
  }

  private async smallNormal(w: number, h: number): Promise<Blob> {
    return this.glPng(w, h, "#8080ff", () => {
      for (const v of this.views) {
        v.mesh.material = v.normal;
        v.mesh.visible = v.data.visible;
      }
      this.paintProps("normal");
    });
  }

  private drawViewportOverlay() {
    const ctx = this.overlay.getContext("2d");
    if (!ctx) return;
    const w = this.overlay.width;
    const h = this.overlay.height;
    ctx.clearRect(0, 0, w, h);
    if (this.state.export.overlay === "off") return;
    this.camera.updateMatrixWorld();
    const people = this.people(this.camera, w, h);
    drawOpenPose(ctx, people, w, h, { handsFace: this.state.export.includeHandsFace, clear: false });
  }

  private expose() {
    const engine = this;
    window.__poser = {
      ready: true,
      addFigure: (preset?: string) => engine.addFigure(preset),
      setCameraMode: (mode: CameraMode) => engine.setCameraMode(mode),
      frameAll: () => engine.frameAll(),
      figureCount: () => engine.state.figures.length,
    };
    window.__controlsTest = {
      getYaw: () => engine.fly.yaw,
      getSpeed: () => engine.fly.speed,
      getPos: () => ({ x: engine.camera.position.x, y: engine.camera.position.y, z: engine.camera.position.z }),
      setKeys: (codes: string[]) => {
        engine.keys = new Set(codes);
      },
    };
  }

  dispose() {
    this.disposed = true;
    cancelAnimationFrame(this.raf);
    window.clearTimeout(this.previewTimer);
    window.removeEventListener("keydown", this.onKeyDown);
    window.removeEventListener("keyup", this.onKeyUp);
    this.host.removeEventListener("dragover", this.onDragOver);
    this.host.removeEventListener("drop", this.onDrop);
    this.renderer.dispose();
    this.exporter.dispose();
    this.orbit.dispose();
    this.gizmo.dispose();
  }
}

declare global {
  interface Window {
    __poser?: {
      ready: boolean;
      addFigure: (preset?: string) => void;
      setCameraMode: (mode: CameraMode) => void;
      frameAll: () => void;
      figureCount: () => number;
    };
    __controlsTest?: {
      getYaw: () => number;
      getSpeed: () => number;
      getPos: () => { x: number; y: number; z: number };
      setKeys: (codes: string[]) => void;
    };
  }
}
