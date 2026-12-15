import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { appState } from '../app/state';

export interface CameraBookmark {
  name: string;
  position: THREE.Vector3;
  target: THREE.Vector3;
  fov: number;
  mode: 'perspective' | 'orthographic';
}

export type ViewPreset = 'persp' | 'front' | 'right' | 'top' | 'back' | 'left';

const VIEW_DIRS: Record<ViewPreset, [number, number, number]> = {
  persp: [2, 1.5, 3],
  front: [0, 0, 1],
  back: [0, 0, -1],
  right: [1, 0, 0],
  left: [-1, 0, 0],
  top: [0, 1, 0.0001], // tiny Z keeps OrbitControls' up-vector stable
};

interface CameraAnim {
  fromPos: THREE.Vector3;
  toPos: THREE.Vector3;
  fromTarget: THREE.Vector3;
  toTarget: THREE.Vector3;
  start: number;
  duration: number;
}

export class CameraManager {
  public camera: THREE.PerspectiveCamera | THREE.OrthographicCamera;
  public controls: OrbitControls;
  private _perspCamera: THREE.PerspectiveCamera;
  private _orthoCamera: THREE.OrthographicCamera;
  private _bookmarks: CameraBookmark[] = [];
  private _aspect = 1;
  private _anim: CameraAnim | null = null;

  constructor(canvas: HTMLCanvasElement) {
    this._perspCamera = new THREE.PerspectiveCamera(45, 1, 0.01, 1000);
    this._perspCamera.position.set(3, 2, 5);
    this._perspCamera.lookAt(0, 0, 0);

    this._orthoCamera = new THREE.OrthographicCamera(-5, 5, 5, -5, 0.01, 1000);
    this._orthoCamera.position.set(3, 2, 5);
    this._orthoCamera.lookAt(0, 0, 0);

    this.camera = this._perspCamera;
    this.controls = new OrbitControls(this.camera, canvas);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.screenSpacePanning = true;
    // Any user orbit/pan/zoom cancels a running camera transition
    this.controls.addEventListener('start', () => { this._anim = null; });

    appState.subscribe(s => this._applySettings(s.camera));
  }

  private _applySettings(cam: typeof appState.settings.camera): void {
    if (cam.mode === 'perspective') {
      this._perspCamera.fov = cam.fov;
      this._perspCamera.near = cam.near;
      this._perspCamera.far = cam.far;
      this._perspCamera.updateProjectionMatrix();
      if (this.camera !== this._perspCamera) this._switchTo(this._perspCamera);
    } else {
      this._orthoCamera.near = cam.near;
      this._orthoCamera.far = cam.far;
      this._orthoCamera.updateProjectionMatrix();
      if (this.camera !== this._orthoCamera) this._switchTo(this._orthoCamera);
    }
  }

  private _switchTo(cam: THREE.PerspectiveCamera | THREE.OrthographicCamera): void {
    const pos = this.camera.position.clone();
    const target = this.controls.target.clone();
    cam.position.copy(pos);
    this.camera = cam;
    this.controls.object = cam;
    this.controls.target.copy(target);
    this.controls.update();
    if (cam === this._orthoCamera) this._updateOrthoFrustum();
  }

  updateAspect(width: number, height: number): void {
    if (width <= 0 || height <= 0) return; // collapsed panel: avoid NaN projection
    this._aspect = width / height;
    this._perspCamera.aspect = this._aspect;
    this._perspCamera.updateProjectionMatrix();
    this._updateOrthoFrustum();
  }

  /** Ortho frustum matches what the perspective camera sees at the target distance. */
  private _updateOrthoFrustum(): void {
    const frustum = Math.max(0.01, this.controls.getDistance()) *
      Math.tan(THREE.MathUtils.degToRad(this._perspCamera.fov / 2));
    this._orthoCamera.left = -frustum * this._aspect;
    this._orthoCamera.right = frustum * this._aspect;
    this._orthoCamera.top = frustum;
    this._orthoCamera.bottom = -frustum;
    this._orthoCamera.zoom = 1;
    this._orthoCamera.updateProjectionMatrix();
  }

  frameModel(box: THREE.Box3, aspect?: number, animate = true): void {
    const center = new THREE.Vector3();
    const size = new THREE.Vector3();
    box.getCenter(center);
    box.getSize(size);

    const dir = this.camera.position.clone().sub(this.controls.target).normalize();
    if (dir.lengthSq() < 0.001) dir.set(2, 1.5, 3).normalize();

    // Effective aspect ratio: use render safe-frame aspect if available
    const a = (aspect && aspect > 0) ? aspect : this._aspect;

    const vFov = THREE.MathUtils.degToRad(this._perspCamera.fov);
    const hFov = 2 * Math.atan(Math.tan(vFov / 2) * a);

    // Calculate distance needed so model tightly fills ~85% of frame (no wasted pixels)
    const distY = (size.y / 2) / Math.tan(vFov / 2);
    const distX = (Math.max(size.x, size.z) / 2) / Math.tan(hFov / 2);
    const distDiag = (size.length() / 2) / Math.tan(vFov / 2);

    const distance = Math.max(distY, distX, distDiag * 0.75) * 1.15;

    const toPos = center.clone().addScaledVector(dir, Math.max(distance, 0.5));
    this.moveTo(toPos, center, animate);
  }

  /** Smoothly moves the camera to a position/target (ease-out, ~350 ms). */
  moveTo(position: THREE.Vector3, target: THREE.Vector3, animate = true): void {
    if (!animate) {
      this._anim = null;
      this.camera.position.copy(position);
      this.controls.target.copy(target);
      this.controls.update();
      this._updateOrthoFrustum();
      return;
    }
    this._anim = {
      fromPos: this.camera.position.clone(),
      toPos: position.clone(),
      fromTarget: this.controls.target.clone(),
      toTarget: target.clone(),
      start: performance.now(),
      duration: 350,
    };
  }

  /** Looks at the current target from a canonical direction, keeping the distance. */
  setView(preset: ViewPreset): void {
    const target = (this._anim?.toTarget ?? this.controls.target).clone();
    const dist = (this._anim ? this._anim.toPos.distanceTo(this._anim.toTarget) : this.controls.getDistance()) || 5;
    const dir = new THREE.Vector3(...VIEW_DIRS[preset]).normalize();
    this.moveTo(target.clone().addScaledVector(dir, dist), target);
  }

  saveBookmark(name: string): void {
    const bookmark: CameraBookmark = {
      name,
      position: this.camera.position.clone(),
      target: this.controls.target.clone(),
      fov: this._perspCamera.fov,
      mode: appState.settings.camera.mode,
    };
    const idx = this._bookmarks.findIndex(b => b.name === name);
    if (idx >= 0) this._bookmarks[idx] = bookmark;
    else this._bookmarks.push(bookmark);
  }

  recallBookmark(name: string): boolean {
    const b = this._bookmarks.find(bm => bm.name === name);
    if (!b) return false;
    if (b.mode !== appState.settings.camera.mode || b.fov !== appState.settings.camera.fov) {
      appState.update(s => { s.camera.mode = b.mode; s.camera.fov = b.fov; });
    }
    this.moveTo(b.position, b.target);
    return true;
  }

  deleteBookmark(name: string): void {
    this._bookmarks = this._bookmarks.filter(b => b.name !== name);
  }

  get bookmarks(): CameraBookmark[] { return [...this._bookmarks]; }

  reset(): void {
    this.moveTo(new THREE.Vector3(3, 2, 5), new THREE.Vector3(0, 0, 0));
  }

  update(): void {
    if (this._anim) {
      const a = this._anim;
      const t = Math.min(1, (performance.now() - a.start) / a.duration);
      const k = 1 - Math.pow(1 - t, 3); // easeOutCubic
      this.camera.position.lerpVectors(a.fromPos, a.toPos, k);
      this.controls.target.lerpVectors(a.fromTarget, a.toTarget, k);
      if (t >= 1) this._anim = null;
      this._updateOrthoFrustum();
    }
    this.controls.update();
  }

  get activeCamera(): THREE.PerspectiveCamera | THREE.OrthographicCamera {
    return this.camera;
  }
}
