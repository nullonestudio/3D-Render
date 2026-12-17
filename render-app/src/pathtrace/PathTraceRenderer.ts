import * as THREE from 'three';
import { PathTraceEngine, PathTraceSource, ViewCamera } from './PathTraceEngine';
import { Denoiser } from './Denoiser';
import { TileStitcher } from '../render/TileStitcher';
import { exportPNG } from '../render/Exporter';
import { getOutputSize } from '../render/output';
import { createRenderCamera } from '../render/renderCamera';
import { syncAllMaterials } from '../textures/TextureSlots';
import { textureLibrary } from '../textures/TextureLibrary';
import { graphBaker } from '../graph/GraphBaker';
import type { RenderOutcome } from '../render/OfflineRenderer';

/** Largest region accumulated at once. Float buffers for a whole 8K frame would need over 1 GB. */
export const MAX_BLOCK = 2048;
/** Overlap between regions, so the denoiser sees past the seams. */
const PAD = 24;
/** One GPU draw never covers more than this; long draws make the driver reset. */
const TILE = 256;

export interface Block { x: number; y: number; w: number; h: number }

export function splitBlocks(w: number, h: number, max = MAX_BLOCK): Block[] {
  const nx = Math.ceil(w / max), ny = Math.ceil(h / max);
  const out: Block[] = [];
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    const x = Math.floor((i * w) / nx), y = Math.floor((j * h) / ny);
    out.push({ x, y, w: Math.floor(((i + 1) * w) / nx) - x, h: Math.floor(((j + 1) * h) / ny) - y });
  }
  return out;
}

export interface PathTraceProgress {
  pct: number;
  status: string;
  /** Present when there is a new picture on the canvas: where it belongs in the output. */
  image?: { source: CanvasImageSource; block: Block; outW: number; outH: number };
}

/** setTimeout is throttled to 1 Hz in background tabs; a message isn't, so renders keep going. */
function pause(): Promise<void> {
  return new Promise(resolve => {
    if (!document.hidden) { setTimeout(resolve, 1); return; }
    const ch = new MessageChannel();
    ch.port1.onmessage = () => { ch.port1.close(); resolve(); };
    ch.port2.postMessage(0);
  });
}

export class PathTraceRenderer {
  private _cancelled = false;
  private _finish = false;

  constructor(private _engine: PathTraceEngine) {}

  cancel(): void { this._cancelled = true; }
  /** Stop sampling and save what has been rendered so far. */
  finishNow(): void { this._finish = true; }

  async render(
    renderer: THREE.WebGLRenderer,
    viewScene: THREE.Scene,
    source: PathTraceSource,
    camera: ViewCamera,
    onProgress: (p: PathTraceProgress) => void,
  ): Promise<RenderOutcome> {
    const s = source.settings;
    const { w: outW, h: outH } = getOutputSize(s);
    const engine = this._engine;
    const tracer = engine.tracer;
    const internals = (tracer as any)._pathTracer;
    const gl = renderer.getContext() as WebGL2RenderingContext;

    const size = renderer.getSize(new THREE.Vector2());
    const pixelRatio = renderer.getPixelRatio();
    const saved = {
      toCanvas: tracer.renderToCanvas, delay: tracer.renderDelay, syncSize: tracer.synchronizeRenderSize,
      tiles: tracer.tiles.clone(), paused: (tracer as any).pausePathTracing,
      clear: renderer.getClearColor(new THREE.Color()), clearAlpha: renderer.getClearAlpha(),
    };
    let denoiser: Denoiser | null = null;

    try {
      onProgress({ pct: 0, status: 'Loading full-resolution textures…' });
      await syncAllMaterials(source.modelRoot, 'original');

      tracer.renderToCanvas = false;
      tracer.renderDelay = 0;
      tracer.synchronizeRenderSize = false;
      (tracer as any).pausePathTracing = false;
      renderer.setPixelRatio(1);
      renderer.setClearColor(0x000000, 0);

      const cam = createRenderCamera(camera, outW / outH);
      const blocks = splitBlocks(outW, outH);
      const pad = blocks.length > 1 ? PAD : 0;
      const stitcher = new TileStitcher(outW, outH);
      const samples = Math.max(1, Math.round(s.pathTracer.samples));
      let steps = 1;

      for (let b = 0; b < blocks.length && !this._cancelled; b++) {
        const block = blocks[b];
        const w = block.w + pad * 2, h = block.h + pad * 2;
        cam.setViewOffset(outW, outH, block.x - pad, block.y - pad, w, h);
        renderer.setSize(block.w, block.h, false);
        internals.setSize(w, h);
        tracer.tiles.set(Math.ceil(w / TILE), Math.ceil(h / TILE));

        onProgress({ pct: b / blocks.length, status: 'Building scene…' });
        await pause();
        engine.sync(source, cam);
        engine.reset();

        // The path tracing shader is large; the first compile can take a while
        engine.renderStep(s.light.shadowSoftness);
        while (engine.isCompiling && !this._cancelled) {
          onProgress({ pct: 0, status: 'Compiling the path tracer (first time only)…' });
          await new Promise(r => setTimeout(r, 100));
        }
        if (denoiser) denoiser.dispose();
        denoiser = new Denoiser(renderer, w, h);
        denoiser.renderGuides(engine.scene, engine.camera, engine.hasLensBlur);

        const crop = new THREE.Vector4(pad / w, pad / h, block.w / w, block.h / h);
        const present = () => denoiser!.present(engine.target.texture, s.pathTracer.denoise, engine.samples, crop);
        let lastPreview = performance.now();
        let previewEvery = 300;

        while (!this._cancelled && engine.samples < samples && !(this._finish && engine.samples >= 1)) {
          if (gl.isContextLost()) throw new Error('The GPU reset during rendering. Try a lower resolution or smaller texture size.');
          const t0 = performance.now();
          for (let i = 0; i < steps && engine.samples < samples; i++) {
            engine.renderStep(s.light.shadowSoftness);
            if (engine.sampleComplete && engine.samples < samples) denoiser.track(engine.target.texture, engine.samples);
          }
          await this._gpuDone(gl);
          // Keep each batch short enough that the page stays responsive
          const dt = performance.now() - t0;
          if (dt < 40) steps = Math.min(256, steps * 2);
          else if (dt > 120) steps = Math.max(1, steps >> 1);

          const n = engine.samples;
          const p: PathTraceProgress = {
            pct: (b + n / samples) / blocks.length,
            status: `Sample ${n} / ${samples}${blocks.length > 1 ? ` · region ${b + 1} / ${blocks.length}` : ''}`,
          };
          if (n >= 1 && performance.now() - lastPreview > previewEvery) {
            present();
            p.image = { source: renderer.domElement, block, outW, outH };
            lastPreview = performance.now();
            previewEvery = Math.min(2000, previewEvery * 1.4);
          }
          onProgress(p);
        }
        if (this._cancelled) break;

        present();
        stitcher.blitTile(renderer.domElement, block.x, block.y);
        onProgress({
          pct: (b + 1) / blocks.length, status: 'Saving…',
          image: { source: renderer.domElement, block, outW, outH },
        });
        await pause();
      }

      if (this._cancelled) {
        if (gl.isContextLost()) throw new Error('The GPU reset during rendering. Try a lower resolution or smaller texture size.');
        return 'cancelled';
      }
      exportPNG(await stitcher.toBlob(), s.quality.resolution === 'custom' ? `${outW}x${outH}` : s.quality.resolution);
      return 'done';
    } finally {
      denoiser?.dispose();
      tracer.renderToCanvas = saved.toCanvas;
      tracer.renderDelay = saved.delay;
      tracer.synchronizeRenderSize = saved.syncSize;
      tracer.tiles.copy(saved.tiles);
      (tracer as any).pausePathTracing = saved.paused;
      renderer.setRenderTarget(null);
      renderer.setPixelRatio(pixelRatio);
      renderer.setSize(size.x, size.y, false);
      renderer.setClearColor(saved.clear, saved.clearAlpha);

      const cap = s.textures.viewportMaxSize;
      await syncAllMaterials(source.modelRoot, cap).catch(() => undefined);
      if (cap !== 'original') {
        textureLibrary.purgeSize('original', viewScene);
        graphBaker.releaseMatching(id => id.endsWith('|final'));
      }
    }
  }

  /** Waits until the GPU has really finished, so timing (and cancelling) reflects actual work. */
  private async _gpuDone(gl: WebGL2RenderingContext): Promise<void> {
    const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    gl.flush();
    if (!sync) return pause();
    for (;;) {
      await pause();
      const st = gl.clientWaitSync(sync, 0, 0);
      if (st !== gl.TIMEOUT_EXPIRED) break;
    }
    gl.deleteSync(sync);
  }
}
