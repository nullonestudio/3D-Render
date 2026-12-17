import * as THREE from 'three';
import { PathTraceEngine, PathTraceSource, ViewCamera } from './PathTraceEngine';
import { Denoiser } from './Denoiser';

/** Ray count matters more than pixel count while looking around, so huge viewports are scaled down. */
const MAX_PIXELS = 1_600_000;
const TILE = 256;
const FULL = new THREE.Vector4(0, 0, 1, 1);

export interface LiveStatus { samples: number; compiling: boolean; waiting: boolean }

/**
 * Progressive path tracing in the viewport. Call `tick` every frame: it returns true when the
 * canvas shows the path-traced image, false when the caller should draw the raster view instead
 * (scene in motion, shader still compiling, or no complete sample yet).
 */
export class PathTraceViewport {
  readonly status: LiveStatus = { samples: 0, compiling: false, waiting: true };
  private _denoiser: Denoiser | null = null;
  private _w = 0;
  private _h = 0;
  private _canvasKey = '';
  private _holdUntil = 0;
  private _steps = 1;
  private _fence: { sync: WebGLSync; frames: number } | null = null;
  private _guidesStale = true;
  private _restarted = true;
  private _lastPresent = 0;
  private _shown = false;

  constructor(private _renderer: THREE.WebGLRenderer, private _engine: PathTraceEngine) {}

  /** Postpones tracing: while a slider is being dragged, every restart would be wasted work. */
  hold(ms = 160): void {
    this._holdUntil = Math.max(this._holdUntil, performance.now() + ms);
  }

  /** Forces a restart, e.g. after a final render used the shared engine. */
  restart(): void {
    this._shown = false;
    this._restarted = true;
    this._guidesStale = true;
    this._engine.reset();
  }

  tick(source: PathTraceSource, camera: ViewCamera, gizmo: THREE.Object3D | null): boolean {
    const r = this._renderer, engine = this._engine, tracer = engine.tracer;
    const now = performance.now();
    if (now < this._holdUntil) return this._raster();

    tracer.renderToCanvas = false;
    tracer.renderDelay = 0;
    tracer.synchronizeRenderSize = false;

    const buf = r.getDrawingBufferSize(new THREE.Vector2());
    if (buf.x < 2 || buf.y < 2) return this._raster();
    const k = Math.min(1, Math.sqrt(MAX_PIXELS / (buf.x * buf.y)));
    const w = Math.round(buf.x * k), h = Math.round(buf.y * k);
    if (w !== this._w || h !== this._h || !this._denoiser) {
      this._w = w;
      this._h = h;
      this._denoiser?.dispose();
      this._denoiser = new Denoiser(r, w, h);
      this._guidesStale = true;
      this._restarted = true;
    }
    (tracer as any)._pathTracer.setSize(w, h); // no-op unless a final render changed it
    tracer.tiles.set(Math.ceil(w / TILE), Math.ceil(h / TILE));

    if (engine.sync(source, camera)) {
      // Moving: show the raster view and start tracing once things settle
      this._guidesStale = true;
      this._restarted = true;
      this.hold(90);
      return this._raster();
    }

    const limit = source.settings.pathTracer.previewSamples;
    if (this._restarted) this._denoiser.restart();
    if (this._gpuIdle() && (this._restarted || engine.samples < limit)) {
      for (let i = 0; i < this._steps; i++) {
        engine.renderStep(source.settings.light.shadowSoftness);
        if (engine.isCompiling) break;
        this._restarted = false;
        if (engine.samples >= limit) break;
        if (engine.sampleComplete) this._denoiser.track(engine.target.texture, engine.samples);
      }
      this._placeFence();
    }
    this.status.compiling = engine.isCompiling;
    if (this._restarted || engine.isCompiling || engine.samples < 1) return this._raster();

    this.status.samples = engine.samples;
    this.status.waiting = false;
    const key = `${buf.x}x${buf.y}`;
    if (!this._shown || key !== this._canvasKey || now - this._lastPresent > 100) {
      if (this._guidesStale) {
        this._denoiser.renderGuides(engine.scene, engine.camera, engine.hasLensBlur);
        this._guidesStale = false;
      }
      this._denoiser.present(engine.target.texture, source.settings.pathTracer.denoise, engine.samples, FULL);
      if (gizmo?.visible) {
        r.autoClear = false;
        r.clearDepth();
        r.render(gizmo, camera);
        r.autoClear = true;
      }
      this._lastPresent = now;
      this._canvasKey = key;
      this._shown = true;
    }
    return true;
  }

  dispose(): void {
    this._denoiser?.dispose();
    this._denoiser = null;
    this._fence = null;
  }

  private _raster(): false {
    this._shown = false;
    this.status.waiting = true;
    this.status.samples = 0;
    return false;
  }

  /** Never queue more work than the GPU finishes; size batches to about one display frame. */
  private _gpuIdle(): boolean {
    if (!this._fence) return true;
    const gl = this._renderer.getContext() as WebGL2RenderingContext;
    this._fence.frames++;
    if (gl.clientWaitSync(this._fence.sync, 0, 0) === gl.TIMEOUT_EXPIRED) return false;
    gl.deleteSync(this._fence.sync);
    if (this._fence.frames <= 1) this._steps = Math.min(64, this._steps + 1);
    else if (this._fence.frames > 2) this._steps = Math.max(1, this._steps >> 1);
    this._fence = null;
    return true;
  }

  private _placeFence(): void {
    const gl = this._renderer.getContext() as WebGL2RenderingContext;
    const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    gl.flush();
    this._fence = sync ? { sync, frames: 0 } : null;
  }
}
