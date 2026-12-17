import * as THREE from 'three';
import { appState } from '../app/state';

export class ViewportRenderer {
  public renderer: THREE.WebGLRenderer;
  private _canvas: HTMLCanvasElement;
  private _container: HTMLElement;
  private _resizeObserver: ResizeObserver;
  private _animFrameId: number | null = null;
  private _paused = false;
  private _contextLost = false;
  private _sizeLocked = false;
  private _lostListeners = new Set<() => void>();
  private _restoredListeners = new Set<() => void>();

  constructor(container: HTMLElement) {
    this._container = container;
    this._canvas = document.createElement('canvas');
    container.appendChild(this._canvas);

    this.renderer = new THREE.WebGLRenderer({
      canvas: this._canvas,
      antialias: true,
      powerPreference: 'high-performance',
      alpha: true,
      preserveDrawingBuffer: true,
    });
    this.renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.VSMShadowMap;

    this._applyToneMapping();
    this._resize();

    this._resizeObserver = new ResizeObserver(() => this._resize());
    this._resizeObserver.observe(container);

    // GPU driver resets (TDR, out of VRAM, sleep/resume) drop the WebGL context. Calling
    // preventDefault() tells the browser we can handle a restore; three.js then re-creates its
    // GL state, and listeners rebuild anything that only lived on the GPU.
    this._canvas.addEventListener('webglcontextlost', (e) => {
      e.preventDefault();
      this._contextLost = true;
      console.warn('WebGL context lost');
      this._lostListeners.forEach(fn => fn());
    });
    this._canvas.addEventListener('webglcontextrestored', () => {
      this._contextLost = false;
      console.info('WebGL context restored');
      this._restoredListeners.forEach(fn => fn());
    });

    document.addEventListener('visibilitychange', () => {
      this._paused = document.hidden;
    });

    appState.subscribe(() => this._applyToneMapping());
  }

  private _applyToneMapping(): void {
    const { toneMapping, exposure } = appState.settings.camera;
    const map: Record<string, THREE.ToneMapping> = {
      ACES: THREE.ACESFilmicToneMapping,
      AgX: THREE.AgXToneMapping,
      Neutral: THREE.NeutralToneMapping,
      None: THREE.NoToneMapping,
    };
    this.renderer.toneMapping = map[toneMapping] ?? THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = exposure;
  }

  private _resize(): void {
    if (this._sizeLocked) return; // a final render owns the canvas; catch up when it ends
    const w = this._container.clientWidth;
    const h = this._container.clientHeight;
    this.renderer.setSize(w, h, false);
    this._canvas.style.width = '100%';
    this._canvas.style.height = '100%';
  }

  startLoop(renderFn: () => void): void {
    this.stopLoop();
    this._sizeLocked = false;
    this._resize();
    const loop = () => {
      this._animFrameId = requestAnimationFrame(loop);
      if (!this._paused && !this._contextLost) renderFn();
    };
    loop();
  }

  stopLoop(): void {
    if (this._animFrameId !== null) {
      cancelAnimationFrame(this._animFrameId);
      this._animFrameId = null;
    }
  }

  /** Stops drawing and leaves the canvas to an offline render until startLoop(). */
  suspend(): void {
    this.stopLoop();
    this._sizeLocked = true;
  }

  get contextLost(): boolean {
    return this._contextLost;
  }

  onContextLost(fn: () => void): void { this._lostListeners.add(fn); }
  onContextRestored(fn: () => void): void { this._restoredListeners.add(fn); }

  get size(): { width: number; height: number } {
    return { width: this._canvas.clientWidth, height: this._canvas.clientHeight };
  }

  dispose(): void {
    this.stopLoop();
    this._resizeObserver.disconnect();
    this.renderer.dispose();
  }
}
