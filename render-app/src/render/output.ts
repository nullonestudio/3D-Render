import { RenderSettings } from '../types/settings';

/** Single source of truth for output aspect / size, shared by viewport framing, safe frame and offline render. */

export const RESOLUTION_MAP: Record<string, number> = {
  '1k': 1024, '2k': 2048, '4k': 4096, '8k': 8192,
};

export const ASPECT_MAP: Record<string, [number, number]> = {
  '1:1': [1, 1], '16:9': [16, 9], '4:3': [4, 3], '3:2': [3, 2],
};

export const MIN_OUTPUT_DIM = 64;
/** Practical upper bound for a 2D canvas edge in Chromium/Firefox. */
export const MAX_OUTPUT_DIM = 16384;

function clampDim(v: number, fallback: number): number {
  if (!Number.isFinite(v) || v <= 0) return fallback;
  return Math.round(Math.min(MAX_OUTPUT_DIM, Math.max(MIN_OUTPUT_DIM, v)));
}

function customDims(settings: RenderSettings): [number, number] {
  const q = settings.quality;
  return [clampDim(q.customWidth, 1920), clampDim(q.customHeight, 1080)];
}

/** Width / height ratio of the final render. */
export function getRenderAspect(settings: RenderSettings): number {
  const q = settings.quality;
  if (q.resolution === 'custom' || q.aspectRatio === 'custom') {
    const [w, h] = customDims(settings);
    return w / h;
  }
  const [w, h] = ASPECT_MAP[q.aspectRatio] ?? [16, 9];
  return w / h;
}

/** Final output size in pixels. */
export function getOutputSize(settings: RenderSettings): { w: number; h: number } {
  const q = settings.quality;
  if (q.resolution === 'custom') {
    const [w, h] = customDims(settings);
    return { w, h };
  }
  const longEdge = RESOLUTION_MAP[q.resolution] ?? 2048;
  const aspect = getRenderAspect(settings);
  return aspect >= 1
    ? { w: longEdge, h: Math.max(1, Math.round(longEdge / aspect)) }
    : { w: Math.max(1, Math.round(longEdge * aspect)), h: longEdge };
}

/**
 * How much of the viewport's vertical extent the render frame covers (0..1].
 * The frame is the output aspect fitted inside the viewport: height-limited when the viewport
 * is wider than the output (whole height, scale 1), width-limited when it is narrower
 * (scale = viewAspect / outputAspect). The offline render camera narrows its vertical
 * extent by this factor so the image matches the frame drawn over the viewport.
 */
export function getFrameFitScale(viewAspect: number, outputAspect: number): number {
  if (!(viewAspect > 0) || !(outputAspect > 0)) return 1;
  return Math.min(1, viewAspect / outputAspect);
}
