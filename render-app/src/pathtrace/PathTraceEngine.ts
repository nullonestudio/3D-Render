import * as THREE from 'three';
import { FullScreenQuad } from 'three/examples/jsm/postprocessing/Pass.js';
import { WebGLPathTracer, PhysicalCamera } from 'three-gpu-pathtracer';
import { RenderSettings } from '../types/settings';

export type ViewCamera = THREE.PerspectiveCamera | THREE.OrthographicCamera;

/** Everything the engine reads from the app. */
export interface PathTraceSource {
  modelRoot: THREE.Object3D;
  light: THREE.Light;
  equirect: THREE.Texture | null;
  settings: RenderSettings;
  /** Point the camera orbits around; used by auto focus. */
  focusTarget: THREE.Vector3;
}

const TEXTURE_KEYS = [
  'map', 'normalMap', 'roughnessMap', 'metalnessMap', 'emissiveMap', 'alphaMap',
  'clearcoatMap', 'clearcoatRoughnessMap', 'transmissionMap',
] as const;

/** Angular radius of the sun for a "softness" value. Same cone the raster renderer jitters over. */
export function sunAngle(softness: number): number {
  return softness > 1 ? Math.atan((softness * 0.25) / 20) : 0;
}

/**
 * Wraps three-gpu-pathtracer. Keeps a private mirror of the scene made of things the tracer
 * understands: the model's meshes, a real floor (it has no shadow-catcher), the key light and the
 * unfiltered HDRI. The mirror shares geometry and textures with the viewport scene.
 */
export class PathTraceEngine {
  private _renderer: THREE.WebGLRenderer;
  private _tracer: WebGLPathTracer;
  private _scene = new THREE.Scene();
  private _light = new THREE.DirectionalLight();
  private _floor: THREE.Mesh<THREE.PlaneGeometry, THREE.MeshPhysicalMaterial>;
  private _physCam = new PhysicalCamera();
  private _orthoCam = new THREE.OrthographicCamera();
  private _activeCam: PhysicalCamera | THREE.OrthographicCamera = this._physCam;
  private _proxies = new Map<THREE.Mesh, THREE.Mesh>();
  private _materials = new Map<THREE.Material, THREE.MeshPhysicalMaterial>();
  private _bumpNormals = new Map<THREE.Texture, { version: number; strength: number; rt: THREE.WebGLRenderTarget }>();
  private _bumpQuad: FullScreenQuad | null = null;
  private _fallbackEnv: THREE.DataTexture | null = null;
  private _sunDir = new THREE.Vector3(0, 1, 0);
  private _sunIndex = 0;
  private _sigs = { geometry: '', materials: '', light: '', env: '', camera: '', options: '' };

  constructor(renderer: THREE.WebGLRenderer) {
    this._renderer = renderer;
    this._tracer = new WebGLPathTracer(renderer);
    this._compileOnce();
    // Half-float texture storage: the default is 8-bit *linear*, which bands in dark colors
    (this._internals.material.textures as THREE.Texture).type = THREE.HalfFloatType;

    this._floor = new THREE.Mesh(new THREE.PlaneGeometry(200, 200), new THREE.MeshPhysicalMaterial());
    this._floor.rotation.x = -Math.PI / 2;
    this._floor.position.y = -0.002;
    this._scene.add(this._light, this._light.target);
  }

  /**
   * The shader takes many seconds to compile, and the library would do it three times: with default
   * features, again with the scene's, and once more (blocking the page) because it precompiles for
   * the canvas but draws into a float texture. Later, switching to orthographic, depth of field or
   * a transparent background would each recompile too. So: one shader that covers all of those.
   */
  private _compileOnce(): void {
    const ortho = /#if CAMERA_TYPE == 1([\s\S]*?)#else([\s\S]*?)#endif/;
    const pt = this._internals;
    for (const tracer of [pt, (this._tracer as any)._lowResPathTracer]) {
      const m = tracer.material;
      if (!ortho.test(m.fragmentShader)) throw new Error('Unsupported three-gpu-pathtracer version');
      m.fragmentShader = m.fragmentShader.replace(ortho, 'if ( invProjectionMatrix[ 2 ][ 3 ] == 0.0 ) {$1} else {$2}');
      Object.assign(m.defines, { FEATURE_DOF: 1, FEATURE_BACKGROUND_MAP: 1, FEATURE_FOG: 0, CAMERA_TYPE: 0 });
      m.setDefine = () => false;
      m.onBeforeRender = () => {};
    }
    pt.compileMaterial = () => {
      const prev = this._renderer.getRenderTarget();
      this._renderer.setRenderTarget(pt._primaryTarget);
      const done = this._renderer.compileAsync(pt._fsQuad._mesh, this._physCam);
      this._renderer.setRenderTarget(prev);
      return done;
    };
    pt._compileFunction();
  }

  get tracer(): WebGLPathTracer { return this._tracer; }
  get samples(): number { return Math.floor(this._tracer.samples); }
  /** True between samples, when every tile has the same sample count. */
  get sampleComplete(): boolean { return this._tracer.samples > 0 && Number.isInteger(this._tracer.samples); }
  get isCompiling(): boolean { return !!(this._tracer as any).isCompiling; }
  /** Scene and camera as the tracer sees them (the denoiser renders its guides from these). */
  get scene(): THREE.Scene { return this._scene; }
  get camera(): THREE.Camera { return this._activeCam; }
  get hasLensBlur(): boolean { return this._activeCam === this._physCam && this._physCam.bokehSize > 0; }
  get target(): THREE.WebGLRenderTarget { return this._tracer.target; }

  /** The library exposes no per-sample hooks; version is pinned in package.json for this reason. */
  private get _internals(): any { return (this._tracer as any)._pathTracer; }

  /**
   * Brings the mirror up to date and restarts accumulation only if something visible changed.
   * Returns true if it did.
   */
  sync(src: PathTraceSource, camera: ViewCamera): boolean {
    const s = src.settings;
    let changed = this._syncOptions(s);

    const geometryChanged = this._syncMeshes(src);
    this._floor.material.color.set(s.pathTracer.floorColor);
    this._floor.material.roughness = s.pathTracer.floorRoughness;
    const materialsChanged = this._syncMaterials();
    const cameraChanged = this._syncCamera(src, camera);
    const lightChanged = this._syncLight(src);
    const envChanged = this._syncEnvironment(src);

    if (geometryChanged) {
      // Rebuilds the BVH if meshes changed, refits it if they only moved. Also updates the rest.
      this._tracer.setScene(this._scene, this._activeCam);
      changed = true;
    } else {
      if (materialsChanged) { this._tracer.updateMaterials(); changed = true; }
      if (envChanged) { this._tracer.updateEnvironment(); changed = true; }
      if (lightChanged) { this._tracer.updateLights(); changed = true; }
      if (cameraChanged) { this._tracer.setCamera(this._activeCam); changed = true; }
    }
    if (s.quality.transparentBackground) {
      // Keep a background map bound (the shader expects one) but make it invisible. It is still
      // what glass shows behind it.
      const m = this._internals.material;
      m.backgroundMap = this._scene.environment;
      m.backgroundIntensity = s.environment.intensity;
      m.backgroundAlpha = 0;
    }
    return changed;
  }

  /** Traces one tile (or the whole frame, depending on `tiles`). */
  renderStep(softness: number): void {
    // A new sun direction for each full sample; averaged, that is a sun with a real size
    const angle = sunAngle(softness);
    if (angle > 0 && Number.isInteger(this._tracer.samples)) this._jitterSun(angle);
    this._tracer.renderSample();
  }

  reset(): void { this._tracer.reset(); }

  /** Forget GPU-side state so the next sync uploads everything again. */
  invalidate(): void {
    this._sigs = { geometry: '', materials: '', light: '', env: '', camera: '', options: '' };
    this._releaseBumps();
  }

  dispose(): void {
    // WebGLPathTracer.dispose() in this version throws (it references a field that doesn't exist)
    this._internals.dispose();
    (this._tracer as any)._lowResPathTracer.dispose();
    this._materials.forEach(m => m.dispose());
    this._releaseBumps();
    this._fallbackEnv?.dispose();
    this._floor.geometry.dispose();
    this._floor.material.dispose();
  }

  // ------------------------------------------------------------------ sync parts
  private _syncOptions(s: RenderSettings): boolean {
    const p = s.pathTracer;
    const sig = [p.bounces, p.transmissiveBounces, p.filterGlossy, p.textureSize].join('|');
    if (sig === this._sigs.options) return false;
    this._sigs.options = sig;
    this._tracer.bounces = p.bounces;
    this._tracer.transmissiveBounces = p.transmissiveBounces;
    this._tracer.filterGlossyFactor = p.filterGlossy;
    if (this._tracer.textureSize.x !== p.textureSize) {
      this._tracer.textureSize.set(p.textureSize, p.textureSize);
      this._sigs.materials = '';
    }
    this._tracer.reset();
    return true;
  }

  private _syncMeshes(src: PathTraceSource): boolean {
    const s = src.settings;
    const meshes: THREE.Mesh[] = [];
    src.modelRoot.updateWorldMatrix(true, true);
    src.modelRoot.traverseVisible(o => {
      const m = o as THREE.Mesh;
      if (m.isMesh && m.geometry?.attributes.position) meshes.push(m);
    });
    // With a transparent background there is nothing for a floor to belong to
    const floor = s.light.groundVisible && !s.quality.transparentBackground;

    let sig = floor ? 'floor' : '';
    for (const m of meshes) {
      const mats = Array.isArray(m.material) ? m.material : [m.material];
      sig += `|${m.uuid}:${m.geometry.uuid}:${mats.map(x => x.uuid).join(',')}:${m.matrixWorld.elements.map(e => e.toFixed(5)).join(',')}`;
    }
    if (sig === this._sigs.geometry) return false;
    this._sigs.geometry = sig;

    const live = new Set(meshes);
    for (const [source, proxy] of this._proxies) {
      if (!live.has(source)) {
        this._scene.remove(proxy);
        this._proxies.delete(source);
      }
    }
    const usedMaterials = new Set<THREE.Material>();
    for (const m of meshes) {
      let proxy = this._proxies.get(m);
      if (!proxy || proxy.geometry !== m.geometry) {
        if (proxy) this._scene.remove(proxy);
        proxy = m.clone(false);
        proxy.matrixAutoUpdate = false;
        proxy.visible = true;
        this._proxies.set(m, proxy);
        this._scene.add(proxy);
      }
      proxy.matrix.copy(m.matrixWorld);
      proxy.matrixWorldNeedsUpdate = true;
      const convert = (x: THREE.Material) => { usedMaterials.add(x); return this._material(x); };
      proxy.material = Array.isArray(m.material) ? m.material.map(convert) : convert(m.material);
    }
    for (const [source, mat] of this._materials) {
      if (!usedMaterials.has(source)) { mat.dispose(); this._materials.delete(source); }
    }
    if (floor) this._scene.add(this._floor); else this._scene.remove(this._floor);
    return true;
  }

  private _material(source: THREE.Material): THREE.MeshPhysicalMaterial {
    let m = this._materials.get(source);
    if (!m) {
      m = new THREE.MeshPhysicalMaterial({ name: source.name });
      this._materials.set(source, m);
      this._copyMaterial(source, m);
    }
    return m;
  }

  /** Only what the tracer supports: unsupported maps (AO, bump) would just waste texture memory. */
  private _copyMaterial(from: THREE.Material, to: THREE.MeshPhysicalMaterial): void {
    const f = from as Partial<THREE.MeshPhysicalMaterial> & THREE.Material;
    to.color.copy(f.color ?? new THREE.Color(0xcccccc));
    to.emissive.copy(f.emissive ?? new THREE.Color(0));
    to.emissiveIntensity = f.emissiveIntensity ?? 1;
    to.roughness = f.roughness ?? 0.5;
    to.metalness = f.metalness ?? 0;
    to.normalScale.copy(f.normalScale ?? new THREE.Vector2(1, 1));
    to.clearcoat = f.clearcoat ?? 0;
    to.clearcoatRoughness = f.clearcoatRoughness ?? 0;
    to.transmission = f.transmission ?? 0;
    to.thickness = f.thickness ?? 0;
    to.attenuationDistance = f.attenuationDistance ?? Infinity;
    if (f.attenuationColor) to.attenuationColor.copy(f.attenuationColor);
    to.ior = f.ior ?? 1.5;
    to.specularIntensity = f.specularIntensity ?? 1;
    to.sheen = f.sheen ?? 0;
    if (f.sheenColor) to.sheenColor.copy(f.sheenColor);
    to.sheenRoughness = f.sheenRoughness ?? 1;
    to.transparent = from.transparent;
    to.opacity = from.opacity;
    to.alphaTest = from.alphaTest;
    to.side = from.side;
    to.vertexColors = from.vertexColors;
    to.flatShading = !!f.flatShading;
    for (const k of TEXTURE_KEYS) (to as any)[k] = (f as any)[k] ?? null;

    if (!to.normalMap && f.bumpMap) {
      to.normalMap = this._bumpToNormal(f.bumpMap, f.bumpScale ?? 1);
      to.normalScale.set(1, 1);
    }
  }

  private _syncMaterials(): boolean {
    for (const [source, mat] of this._materials) this._copyMaterial(source, mat);
    let sig = '';
    const rgb = (c: THREE.Color) => `${c.r},${c.g},${c.b}`;
    const add = (m: THREE.MeshPhysicalMaterial) => {
      sig += [
        rgb(m.color), rgb(m.emissive),
        m.emissiveIntensity, m.roughness, m.metalness, m.normalScale.x, m.normalScale.y, m.clearcoat, m.clearcoatRoughness,
        m.transmission, m.thickness, m.attenuationDistance, rgb(m.attenuationColor), m.ior, m.specularIntensity,
        m.sheen, rgb(m.sheenColor), m.sheenRoughness, m.transparent, m.opacity, m.alphaTest, m.side,
      ].join(',');
      for (const k of TEXTURE_KEYS) {
        const t = m[k];
        if (t) sig += `;${t.uuid}:${t.version}:${t.repeat.x},${t.repeat.y},${t.offset.x},${t.offset.y},${t.rotation}`;
      }
      sig += '|';
    };
    this._materials.forEach(add);
    add(this._floor.material);
    if (sig === this._sigs.materials) return false;
    this._sigs.materials = sig;
    return true;
  }

  private _syncLight(src: PathTraceSource): boolean {
    const l = src.light;
    const sig = [l.color.getHexString(), l.intensity, l.position.toArray().map(v => v.toFixed(4)), src.settings.light.shadowSoftness].join('|');
    if (sig === this._sigs.light) return false;
    this._sigs.light = sig;
    this._light.color.copy(l.color);
    this._light.intensity = l.intensity;
    this._sunDir.copy(l.position).normalize();
    this._light.position.copy(this._sunDir).multiplyScalar(20);
    this._light.updateMatrixWorld();
    return true;
  }

  private _jitterSun(angle: number): void {
    // R2 sequence: spreads the directions evenly, so penumbras converge quickly
    const i = ++this._sunIndex;
    const r = Math.sqrt((0.5 + i * 0.7548776662466927) % 1) * Math.tan(angle);
    const a = ((0.5 + i * 0.5698402909980532) % 1) * Math.PI * 2;
    const d = this._sunDir;
    const u = new THREE.Vector3(Math.abs(d.y) > 0.99 ? 1 : 0, Math.abs(d.y) > 0.99 ? 0 : 1, 0).cross(d).normalize();
    const v = new THREE.Vector3().crossVectors(d, u);
    this._light.position.copy(d).addScaledVector(u, r * Math.cos(a)).addScaledVector(v, r * Math.sin(a)).multiplyScalar(20);
    this._light.updateMatrixWorld();
    this._internals.material.lights.updateFrom([this._light]);
  }

  private _syncEnvironment(src: PathTraceSource): boolean {
    const e = src.settings.environment;
    const env = src.equirect ?? this._studioEnv();
    const transparent = src.settings.quality.transparentBackground;
    const sig = [env.uuid, env.version, e.intensity, e.rotation, e.showBackground, transparent].join('|');
    if (sig === this._sigs.env) return false;
    this._sigs.env = sig;
    const rot = THREE.MathUtils.degToRad(e.rotation);
    this._scene.environment = env;
    this._scene.environmentIntensity = e.intensity;
    this._scene.environmentRotation.set(0, rot, 0);
    this._scene.backgroundRotation.set(0, rot, 0);
    this._scene.background = transparent ? null
      : e.showBackground && src.equirect ? env : new THREE.Color(0x1e1e1e);
    return true;
  }

  /** Soft overhead light, used when no HDRI could be loaded. */
  private _studioEnv(): THREE.DataTexture {
    if (this._fallbackEnv) return this._fallbackEnv;
    const w = 64, h = 32;
    const data = new Float32Array(w * h * 4);
    for (let y = 0; y < h; y++) {
      const up = y / (h - 1); // row 0 = bottom
      const v = 0.15 + 1.4 * THREE.MathUtils.smoothstep(up, 0.45, 0.95);
      for (let x = 0; x < w; x++) data.set([v, v, v, 1], (y * w + x) * 4);
    }
    const t = new THREE.DataTexture(data, w, h, THREE.RGBAFormat, THREE.FloatType);
    t.mapping = THREE.EquirectangularReflectionMapping;
    t.minFilter = t.magFilter = THREE.LinearFilter;
    t.wrapS = THREE.RepeatWrapping;
    t.needsUpdate = true;
    this._fallbackEnv = t;
    return t;
  }

  private _syncCamera(src: PathTraceSource, camera: ViewCamera): boolean {
    camera.updateMatrixWorld();
    const c = src.settings.camera;
    const focus = c.autoFocus ? this._focusDepth(camera, src.focusTarget) : c.focusDistance;
    const sig = [
      camera.type, camera.matrixWorld.elements.map(v => v.toFixed(6)).join(','),
      camera.projectionMatrix.elements.map(v => v.toFixed(6)).join(','),
      c.depthOfField ? `${c.fStop},${focus.toFixed(4)}` : '',
    ].join('|');
    if (sig === this._sigs.camera) return false;
    this._sigs.camera = sig;

    if (camera instanceof THREE.PerspectiveCamera) {
      const p = this._physCam;
      THREE.PerspectiveCamera.prototype.copy.call(p, camera, false);
      // Aperture from the full-frame focal length. Not the camera's own getFocalLength(): that
      // depends on aspect, so the viewport and the final image would blur differently.
      const focal = 18 / Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
      p.bokehSize = c.depthOfField ? focal / c.fStop : 0;
      p.focusDistance = focus;
      this._activeCam = p;
    } else {
      this._orthoCam.copy(camera, false);
      this._activeCam = this._orthoCam;
    }
    const cam = this._activeCam;
    cam.matrixAutoUpdate = false;
    cam.matrix.copy(camera.matrixWorld);
    cam.matrixWorld.copy(camera.matrixWorld);
    cam.matrixWorldInverse.copy(camera.matrixWorldInverse);
    cam.projectionMatrix.copy(camera.projectionMatrix);
    cam.projectionMatrixInverse.copy(camera.projectionMatrixInverse);
    return true;
  }

  private _focusDepth(camera: ViewCamera, target: THREE.Vector3): number {
    return Math.max(0.01, camera.getWorldPosition(new THREE.Vector3()).distanceTo(target));
  }

  // ------------------------------------------------------------------ bump -> normal
  /** The tracer has no bump mapping, so height maps are converted to normal maps once. */
  private _bumpToNormal(bump: THREE.Texture, scale: number): THREE.Texture {
    const strength = scale * 20;
    const hit = this._bumpNormals.get(bump);
    if (hit && hit.version === bump.version && hit.strength === strength) return this._withTransform(hit.rt.texture, bump);

    const img = bump.image as { width?: number; height?: number } | undefined;
    const w = Math.min(4096, img?.width || 1024), h = Math.min(4096, img?.height || 1024);
    const rt = hit && hit.rt.width === w && hit.rt.height === h ? hit.rt
      : new THREE.WebGLRenderTarget(w, h, { depthBuffer: false, wrapS: bump.wrapS, wrapT: bump.wrapT, generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter });
    if (hit && hit.rt !== rt) hit.rt.dispose();

    this._bumpQuad ??= new FullScreenQuad(new THREE.ShaderMaterial({
      uniforms: { t: { value: null }, px: { value: new THREE.Vector2() }, s: { value: 1 } },
      vertexShader: 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
      fragmentShader: `uniform sampler2D t; uniform vec2 px; uniform float s; varying vec2 vUv;
        float h(vec2 o){ return texture2D(t, vUv + o * px).r; }
        void main(){
          vec2 d = vec2(h(vec2(-1.,0.)) - h(vec2(1.,0.)), h(vec2(0.,-1.)) - h(vec2(0.,1.))) * s;
          gl_FragColor = vec4(normalize(vec3(d, 1.0)) * 0.5 + 0.5, 1.0);
        }`,
      depthTest: false, depthWrite: false,
    }));
    const mat = this._bumpQuad.material as THREE.ShaderMaterial;
    mat.uniforms.t.value = bump;
    mat.uniforms.px.value.set(1 / w, 1 / h);
    mat.uniforms.s.value = strength;
    const prev = this._renderer.getRenderTarget();
    this._renderer.setRenderTarget(rt);
    this._bumpQuad.render(this._renderer);
    this._renderer.setRenderTarget(prev);
    rt.texture.version++;
    this._bumpNormals.set(bump, { version: bump.version, strength, rt });
    return this._withTransform(rt.texture, bump);
  }

  private _withTransform(t: THREE.Texture, like: THREE.Texture): THREE.Texture {
    t.repeat.copy(like.repeat);
    t.offset.copy(like.offset);
    t.rotation = like.rotation;
    return t;
  }

  private _releaseBumps(): void {
    this._bumpNormals.forEach(b => b.rt.dispose());
    this._bumpNormals.clear();
  }
}
