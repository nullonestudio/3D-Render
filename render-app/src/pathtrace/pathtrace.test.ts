import { describe, it, expect, vi } from 'vitest';

vi.mock('../ui/toast', () => ({ showToast: vi.fn() }));

import * as THREE from 'three';
import { splitBlocks, MAX_BLOCK } from './PathTraceRenderer';
import { nextSnapshot } from './Denoiser';
import { sunAngle } from './PathTraceEngine';
import { createRenderCamera } from '../render/renderCamera';

describe('splitBlocks', () => {
  it.each([[1920, 1080], [2048, 2048], [4096, 2304], [8192, 5461], [2049, 64]])('covers %ix%i exactly once', (w, h) => {
    const blocks = splitBlocks(w, h);
    expect(blocks.reduce((a, b) => a + b.w * b.h, 0)).toBe(w * h);
    for (const b of blocks) {
      expect(b.w).toBeLessThanOrEqual(MAX_BLOCK);
      expect(b.h).toBeLessThanOrEqual(MAX_BLOCK);
      expect(b.x + b.w).toBeLessThanOrEqual(w);
      expect(b.y + b.h).toBeLessThanOrEqual(h);
    }
  });
});

describe('nextSnapshot', () => {
  it.each([64, 256, 1024, 4096])('leaves later samples to compare against when a render ends at %i', end => {
    let s = 0;
    while (nextSnapshot(s) < end) s = nextSnapshot(s);
    expect(s).toBeGreaterThan(end / 2);
    expect(s).toBeLessThanOrEqual(end * 0.76);
  });
});

describe('sunAngle', () => {
  it('is a point at softness 1 and grows with softness', () => {
    expect(sunAngle(1)).toBe(0);
    expect(sunAngle(8)).toBeGreaterThan(sunAngle(3));
    expect(THREE.MathUtils.radToDeg(sunAngle(8))).toBeLessThan(10);
  });
});

describe('createRenderCamera', () => {
  it('matches the width-limited frame in a narrow viewport', () => {
    const cam = createRenderCamera(new THREE.PerspectiveCamera(40, 1, 0.1, 10), 2) as THREE.PerspectiveCamera;
    expect(cam.zoom).toBeCloseTo(2);
    expect(cam.aspect).toBe(2);
  });

  it('keeps the orthographic width in a narrow viewport', () => {
    const cam = createRenderCamera(new THREE.OrthographicCamera(-1, 1, 1, -1), 2) as THREE.OrthographicCamera;
    expect([cam.left, cam.right, cam.top, cam.bottom]).toEqual([-1, 1, 0.5, -0.5]);
  });
});
