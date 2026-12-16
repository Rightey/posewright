/**
 * Reference photo overlay. A picture shown in the viewport, fitted to the export
 * crop, so a pose can be matched by eye. It is a DOM layer over or under the
 * WebGL canvas and is never part of the three.js scene, so no export sees it.
 */

export type ReferenceSettings = {
  opacity: number;
  scale: number;
  /** Shift from the centre of the crop, as a share of the crop width. */
  offsetX: number;
  /** Shift from the centre of the crop, as a share of the crop height. */
  offsetY: number;
  flipX: boolean;
  visible: boolean;
  /** Draw the photo over the figures instead of behind them. */
  inFront: boolean;
};

export type ReferenceOverlay = ReferenceSettings & {
  /** The photo as a data URL, so it can be kept with a saved scene. */
  src: string | null;
  name: string;
};

/** What a saved scene stores. */
export type ReferenceSaved = ReferenceSettings & { src: string; name?: string };

export const REFERENCE_SCALE_MIN = 0.1;
export const REFERENCE_SCALE_MAX = 5;
export const REFERENCE_OFFSET_MAX = 1;

export function defaultReference(): ReferenceOverlay {
  return {
    src: null,
    name: "",
    opacity: 0.5,
    scale: 1,
    offsetX: 0,
    offsetY: 0,
    flipX: false,
    visible: true,
    inFront: false,
  };
}

function num(v: unknown, fallback: number, min: number, max: number): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export function clampReference<T extends ReferenceSettings>(s: T): T {
  return {
    ...s,
    opacity: num(s.opacity, 0.5, 0, 1),
    scale: num(s.scale, 1, REFERENCE_SCALE_MIN, REFERENCE_SCALE_MAX),
    offsetX: num(s.offsetX, 0, -REFERENCE_OFFSET_MAX, REFERENCE_OFFSET_MAX),
    offsetY: num(s.offsetY, 0, -REFERENCE_OFFSET_MAX, REFERENCE_OFFSET_MAX),
    flipX: s.flipX === true,
    visible: s.visible !== false,
    inFront: s.inFront === true,
  };
}

/** Only embedded images are accepted, so a saved scene never points at the network. */
export function isImageDataUrl(src: unknown): src is string {
  return typeof src === "string" && /^data:image\/[a-z0-9.+-]+[;,]/i.test(src);
}

/** Read the reference stored in a scene file. Anything malformed is dropped. */
export function normalizeReference(raw: unknown): ReferenceOverlay | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Partial<ReferenceSaved>;
  if (!isImageDataUrl(r.src)) return null;
  const base = defaultReference();
  const s = clampReference({ ...base, ...r });
  return {
    src: r.src,
    name: typeof r.name === "string" ? r.name.slice(0, 120) : "",
    opacity: s.opacity,
    scale: s.scale,
    offsetX: s.offsetX,
    offsetY: s.offsetY,
    flipX: s.flipX,
    visible: s.visible,
    inFront: s.inFront,
  };
}

export type Rect = { x: number; y: number; w: number; h: number };

/**
 * Where the photo sits on the view, in CSS pixels. At scale 1 and no offset it
 * is contained in the crop (the export frame) and centred in it.
 */
export function referenceRect(
  crop: Rect,
  imageW: number,
  imageH: number,
  s: Pick<ReferenceSettings, "scale" | "offsetX" | "offsetY">,
): Rect {
  if (!(imageW > 0) || !(imageH > 0)) return { x: crop.x, y: crop.y, w: 0, h: 0 };
  const fit = Math.min(crop.w / imageW, crop.h / imageH) * s.scale;
  const w = imageW * fit;
  const h = imageH * fit;
  return {
    x: crop.x + (crop.w - w) / 2 + s.offsetX * crop.w,
    y: crop.y + (crop.h - h) / 2 + s.offsetY * crop.h,
    w,
    h,
  };
}
