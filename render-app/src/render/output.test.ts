import { describe, it, expect } from 'vitest';
import { getFrameFitScale, getOutputSize, getRenderAspect, MAX_OUTPUT_DIM, MIN_OUTPUT_DIM } from './output';
import { DEFAULT_SETTINGS, RenderSettings } from '../types/settings';

function settings(quality: Partial<RenderSettings['quality']>): RenderSettings {
  const s: RenderSettings = JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
  Object.assign(s.quality, quality);
  return s;
}

describe('getOutputSize', () => {
  it.each([
    ['1k', '16:9', 1024, 576],
    ['2k', '16:9', 2048, 1152],
    ['4k', '1:1', 4096, 4096],
    ['8k', '3:2', 8192, 5461],
    ['2k', '4:3', 2048, 1536],
  ] as const)('%s at %s -> %ix%i', (resolution, aspectRatio, w, h) => {
    expect(getOutputSize(settings({ resolution, aspectRatio }))).toEqual({ w, h });
  });

  it('uses the custom size verbatim when resolution is custom', () => {
    expect(getOutputSize(settings({ resolution: 'custom', customWidth: 1920, customHeight: 1080 }))).toEqual({ w: 1920, h: 1080 });
  });

  it('applies a custom aspect to a preset resolution (portrait keeps the long edge vertical)', () => {
    const out = getOutputSize(settings({ resolution: '2k', aspectRatio: 'custom', customWidth: 1080, customHeight: 1920 }));
    expect(out).toEqual({ w: 1152, h: 2048 });
  });

  it('clamps out-of-range and invalid custom sizes', () => {
    expect(getOutputSize(settings({ resolution: 'custom', customWidth: 99999, customHeight: 10 })))
      .toEqual({ w: MAX_OUTPUT_DIM, h: MIN_OUTPUT_DIM });
    const nan = getOutputSize(settings({ resolution: 'custom', customWidth: NaN, customHeight: -5 }));
    expect(Number.isFinite(nan.w) && Number.isFinite(nan.h)).toBe(true);
    expect(nan.w).toBeGreaterThan(0);
  });
});

describe('getRenderAspect', () => {
  it('matches the output size so the safe frame and the render agree', () => {
    for (const q of [
      { resolution: '2k', aspectRatio: '16:9' },
      { resolution: '4k', aspectRatio: '1:1' },
      { resolution: 'custom', customWidth: 1000, customHeight: 3000 },
      { resolution: '2k', aspectRatio: 'custom', customWidth: 2100, customHeight: 900 },
    ] as Partial<RenderSettings['quality']>[]) {
      const s = settings(q);
      const { w, h } = getOutputSize(s);
      expect(getRenderAspect(s)).toBeCloseTo(w / h, 2);
    }
  });
});

describe('getFrameFitScale', () => {
  it('keeps the full height when the viewport is wider than the output', () => {
    expect(getFrameFitScale(2.0, 16 / 9)).toBe(1);
  });
  it('narrows the vertical extent when the viewport is narrower than the output', () => {
    // viewport 550x564 (aspect ~0.975) framing a 16:9 shot: frame covers ~55% of the height
    expect(getFrameFitScale(550 / 564, 16 / 9)).toBeCloseTo((550 / 564) / (16 / 9), 6);
  });
  it('is safe with degenerate input', () => {
    expect(getFrameFitScale(0, 16 / 9)).toBe(1);
    expect(getFrameFitScale(NaN, 1)).toBe(1);
  });
});
