import * as THREE from 'three';
import { TileStitcher } from './TileStitcher';
import { exportPNG } from './Exporter';
import { appState } from '../app/state';
import { syncAllMaterials } from '../textures/TextureSlots';
import { textureLibrary } from '../textures/TextureLibrary';
import { getFrameFitScale, getOutputSize, MAX_OUTPUT_DIM } from './output';
import { SampleAccumulator } from './SampleAccumulator';

export type RenderProgress = (tile: number, total: number, pct: number) => void;
export type RenderOutcome = 'done' | 'cancelled' | 'error';

const TONE_MAP: Record<string, THREE.ToneMapping> = {
  ACES: THREE.ACESFilmicToneMapping,
  AgX: THREE.AgXToneMapping,
  Neutral: THREE.NeutralToneMapping,
  None: THREE.NoToneMapping,
};

/** Low-discrepancy sequence: converges much faster than Math.random() for AA jitter. */
function halton(index: number, base: number): number {
  let f = 1, r = 0, i = index;
  while (i > 0) {
    f /= base;
    r += f * (i % base);
    i = Math.floor(i / base);
  }
  return r;
}

export class OfflineRenderer {
  private _cancelled = false;

  async render(
    renderer: THREE.WebGLRenderer,
    scene: THREE.Scene,
    camera: THREE.PerspectiveCamera | THREE.OrthographicCamera,
    onProgress?: RenderProgress,
    onDone?: () => void,
    onError?: (err: Error) => void,
  ): Promise<RenderOutcome> {
    this._cancelled = false;
    const settings = appState.settings;

    const { w: fullW, h: fullH } = getOutputSize(settings);
    const resLabel = settings.quality.resolution === 'custom' ? `${fullW}x${fullH}` : settings.quality.resolution;

    // Tiles are <= 1024px, so the GPU texture limit doesn't apply; the limit is the 2D stitch canvas.
    if (fullW > MAX_OUTPUT_DIM || fullH > MAX_OUTPUT_DIM) {
      onError?.(new Error(`Max output size is ${MAX_OUTPUT_DIM}px. Requested ${Math.max(fullW, fullH)}px.`));
      return 'error';
    }

    // Save previous renderer state
    const origSize = new THREE.Vector2();
    renderer.getSize(origSize);
    const origPixelRatio = renderer.getPixelRatio();
    const origToneMapping = renderer.toneMapping;
    const origExposure = renderer.toneMappingExposure;
    const origOutputColorSpace = renderer.outputColorSpace;
    const origClearColor = new THREE.Color();
    renderer.getClearColor(origClearColor);
    const origClearAlpha = renderer.getClearAlpha();
    const origBg = scene.background;
    const origShadowType = renderer.shadowMap.type;

    let dirLight: THREE.DirectionalLight | null = null;
    scene.traverse((obj) => {
      if (!dirLight && obj instanceof THREE.DirectionalLight && obj.castShadow) dirLight = obj;
    });
    const light = dirLight as THREE.DirectionalLight | null;
    const origLightPos = light ? light.position.clone() : null;

    let outcome: RenderOutcome = 'cancelled';
    let accumulator: SampleAccumulator | null = null;

    try {
      // Swap in full-resolution textures (now actually awaited, see syncAllMaterials)
      await syncAllMaterials(scene, 'original');

      const { toneMapping: tm, exposure } = settings.camera;
      renderer.toneMapping = TONE_MAP[tm] ?? THREE.ACESFilmicToneMapping;
      renderer.toneMappingExposure = exposure;
      renderer.outputColorSpace = THREE.SRGBColorSpace;
      renderer.shadowMap.type = THREE.VSMShadowMap;
      renderer.setPixelRatio(1);
      renderer.setRenderTarget(null);

      if (settings.quality.transparentBackground) {
        scene.background = null;
        renderer.setClearColor(0x000000, 0);
      }

      // Render camera matching the output aspect AND the viewport's render frame.
      // The frame is the output aspect fitted inside the viewport. When the viewport is
      // narrower than the output the frame is width-limited, so the render must show less
      // vertically than the viewport does; it used to keep the full viewport height and came
      // out wider than the framed shot.
      const aspect = fullW / fullH;
      const renderCam = camera.clone() as THREE.PerspectiveCamera | THREE.OrthographicCamera;
      const viewAspect = renderCam instanceof THREE.PerspectiveCamera
        ? renderCam.aspect
        : (renderCam.right - renderCam.left) / Math.max(1e-6, renderCam.top - renderCam.bottom);
      const frameFit = getFrameFitScale(viewAspect, aspect);
      if (renderCam instanceof THREE.PerspectiveCamera) {
        renderCam.aspect = aspect;
        renderCam.zoom = renderCam.zoom / frameFit;
      } else {
        const halfH = ((renderCam.top - renderCam.bottom) / 2) * frameFit;
        const cy = (renderCam.top + renderCam.bottom) / 2;
        const cx = (renderCam.left + renderCam.right) / 2;
        renderCam.top = cy + halfH;
        renderCam.bottom = cy - halfH;
        renderCam.left = cx - halfH * aspect;
        renderCam.right = cx + halfH * aspect;
      }
      renderCam.updateProjectionMatrix();

      const TILE = Math.min(1024, fullW, fullH);
      const tilesX = Math.ceil(fullW / TILE);
      const tilesY = Math.ceil(fullH / TILE);
      const totalTiles = tilesX * tilesY;
      const samples = Math.max(1, settings.quality.pixelQuality);

      const shadowSoftness = settings.light.shadowSoftness;
      const lightJitterRadius = (samples > 1 && shadowSoftness > 1) ? shadowSoftness * 0.25 : 0;

      const stitcher = new TileStitcher(fullW, fullH);
      // Linear HDR accumulation on the GPU; tone mapping is applied once to the average.
      accumulator = new SampleAccumulator(renderer, TILE, TILE);
      const gl = renderer.getContext();
      let tileIdx = 0;

      for (let ty = 0; ty < tilesY && !this._cancelled; ty++) {
        for (let tx = 0; tx < tilesX && !this._cancelled; tx++) {
          if (gl.isContextLost()) throw new Error('The GPU reset during rendering (WebGL context lost). Try a lower resolution or fewer samples.');

          const tileX = tx * TILE;
          const tileY = ty * TILE;
          const curW = Math.min(TILE, fullW - tileX);
          const curH = Math.min(TILE, fullH - tileY);

          renderer.setSize(curW, curH, false);
          accumulator.setSize(curW, curH);
          accumulator.reset();

          for (let s = 0; s < samples && !this._cancelled; s++) {
            const jx = samples > 1 ? halton(s + 1, 2) - 0.5 : 0;
            const jy = samples > 1 ? halton(s + 1, 3) - 0.5 : 0;

            // Works for both perspective and orthographic cameras
            renderCam.setViewOffset(fullW, fullH, tileX + jx, tileY + jy, curW, curH);

            if (lightJitterRadius > 0 && light && origLightPos) {
              if (s === 0) {
                light.position.copy(origLightPos);
              } else {
                const ang = halton(s, 5) * Math.PI * 2;
                const rad = Math.sqrt(halton(s, 7)) * lightJitterRadius;
                light.position.set(
                  origLightPos.x + rad * Math.cos(ang),
                  origLightPos.y + rad * Math.sin(ang) * 0.4,
                  origLightPos.z + rad * Math.sin(ang),
                );
              }
              light.updateMatrixWorld();
            }

            accumulator.addSample(scene, renderCam);
          }
          if (this._cancelled) break;

          accumulator.resolveToCanvas();
          stitcher.blitTile(renderer.domElement, tileX, tileY);

          tileIdx++;
          onProgress?.(tileIdx, totalTiles, tileIdx / totalTiles);

          // Yield to the browser so the UI (and the Cancel button) stay responsive
          await new Promise<void>(r => requestAnimationFrame(() => r()));
        }
      }

      if (!this._cancelled) {
        const blob = await stitcher.toBlob();
        exportPNG(blob, resLabel);
        outcome = 'done';
        onDone?.();
      }
    } catch (err) {
      outcome = 'error';
      onError?.(err as Error);
    } finally {
      accumulator?.dispose();
      if (light && origLightPos) {
        light.position.copy(origLightPos);
        light.updateMatrixWorld();
      }

      renderer.setPixelRatio(origPixelRatio);
      renderer.setSize(origSize.x, origSize.y, false);
      renderer.toneMapping = origToneMapping;
      renderer.toneMappingExposure = origExposure;
      renderer.outputColorSpace = origOutputColorSpace;
      renderer.shadowMap.type = origShadowType;
      renderer.setClearColor(origClearColor, origClearAlpha);
      scene.background = origBg;

      // Restore viewport textures, then free the full-res copies from VRAM
      try {
        const viewportCap = appState.settings.textures.viewportMaxSize;
        await syncAllMaterials(scene, viewportCap);
        if (viewportCap !== 'original') textureLibrary.purgeSize('original', scene);
      } catch { /* ignore */ }
    }

    return outcome;
  }

  cancel(): void {
    this._cancelled = true;
  }
}
