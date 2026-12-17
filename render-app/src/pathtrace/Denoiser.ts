import * as THREE from 'three';
import { FullScreenQuad } from 'three/examples/jsm/postprocessing/Pass.js';

const VERT = 'varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }';

/** Schedule for noise snapshots: 1, 3, 6, 12... never on a power of two, which renders usually end on. */
export function nextSnapshot(current: number): number {
  return current < 1 ? 1 : current < 3 ? 3 : current * 2;
}

const COPY = 'uniform sampler2D tColor; void main() { gl_FragColor = texelFetch(tColor, ivec2(gl_FragCoord.xy), 0); }';

/**
 * Measures the noise left in each pixel. The image so far (n samples) and a snapshot of its first
 * m samples give two independent averages; how far they disagree is how noisy the pixel still is.
 */
const VARIANCE = /* glsl */ `
uniform sampler2D tColor, tSnap, tAlbedo;
uniform float uN, uM;
vec3 squash(vec3 c) { return c / (1.0 + max(c.r, max(c.g, c.b))); }
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy), hi = textureSize(tColor, 0) - 1;
  float sum = 0.0, total = 0.0;
  for (int y = -3; y <= 3; y++) for (int x = -3; x <= 3; x++) {
    ivec2 q = clamp(p + ivec2(x, y), ivec2(0), hi);
    vec4 a = texelFetch(tAlbedo, q, 0);
    vec3 k = mix(vec3(1.0), max(a.rgb, 0.03), a.a);
    vec3 all = max(texelFetch(tColor, q, 0).rgb, 0.0), first = max(texelFetch(tSnap, q, 0).rgb, 0.0);
    vec3 rest = max((all * uN - first * uM) / (uN - uM), 0.0);
    vec3 d = squash(first / k) - squash(rest / k);
    float w = 1.0 / float(1 + x * x + y * y);
    sum += w * dot(d, d) * uM * (uN - uM) / (uN * uN);
    total += w;
  }
  gl_FragColor = vec4(sum / total, 0.0, 0.0, 1.0);
}`;

/** Removes fireflies and divides out surface color, so texture detail isn't blurred with the noise. */
const PREPARE = /* glsl */ `
uniform sampler2D tColor, tAlbedo, tVariance;
uniform bool uDespeckle;
varying vec2 vUv;
vec4 px(ivec2 p) {
  vec4 c = texelFetch(tColor, clamp(p, ivec2(0), textureSize(tColor, 0) - 1), 0);
  return vec4(max(c.rgb, 0.0) * c.a, c.a);
}
float lum(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  vec4 c = px(p);
  if (uDespeckle && texture2D(tVariance, vUv).r > 2e-4) {
    float m = 0.0;
    for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++)
      if (x != 0 || y != 0) m = max(m, lum(px(p + ivec2(x, y)).rgb));
    float l = lum(c.rgb);
    if (l > m && l > 1e-4) c.rgb *= m / l;
  }
  vec4 a = texture2D(tAlbedo, vUv);
  gl_FragColor = vec4(c.rgb / mix(vec3(1.0), max(a.rgb, 0.03), a.a), c.a);
}`;

/** Edge-avoiding a-trous wavelet filter (Dammertz et al. 2010), guided by normals and measured noise. */
const FILTER = /* glsl */ `
uniform sampler2D tColor, tNormal, tVariance;
uniform float uK;
uniform int uStep;
varying vec2 vUv;
vec3 squash(vec3 c) { return c / (1.0 + max(c.r, max(c.g, c.b))); }
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy), hi = textureSize(tColor, 0) - 1;
  vec4 c0 = texelFetch(tColor, p, 0), n0 = texelFetch(tNormal, p, 0);
  if (n0.a < 0.01) { gl_FragColor = c0; return; } // background carries no light-transport noise
  vec3 s0 = squash(c0.rgb);
  float tolerance = uK * texelFetch(tVariance, p, 0).r + 1e-6;
  float k[3]; k[0] = 0.375; k[1] = 0.25; k[2] = 0.0625;
  vec4 sum = vec4(0.0); float total = 0.0;
  for (int y = -2; y <= 2; y++) for (int x = -2; x <= 2; x++) {
    ivec2 q = clamp(p + ivec2(x, y) * uStep, ivec2(0), hi);
    vec4 c = texelFetch(tColor, q, 0), n = texelFetch(tNormal, q, 0);
    vec3 d = squash(c.rgb) - s0, dn = n.rgb - n0.rgb;
    float w = k[abs(x)] * k[abs(y)]
      * exp(-dot(d, d) / tolerance)
      * exp(-dot(dn, dn) * 60.0)
      * exp(-abs(n.a - n0.a) * 12.0);
    sum += c * w; total += w;
  }
  gl_FragColor = sum / max(total, 1e-6);
}`;

const RESTORE = /* glsl */ `
uniform sampler2D tColor, tAlbedo;
uniform vec4 uCrop;
varying vec2 vUv;
void main() {
  vec2 uv = uCrop.xy + vUv * uCrop.zw;
  vec4 c = texture2D(tColor, uv), a = texture2D(tAlbedo, uv);
  vec3 rgb = c.rgb * mix(vec3(1.0), max(a.rgb, 0.03), a.a);
  gl_FragColor = vec4(c.a > 1e-5 ? rgb / c.a : vec3(0.0), 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  gl_FragColor = vec4(gl_FragColor.rgb * c.a, c.a);
}`;

function material(fragmentShader: string, uniforms: Record<string, unknown>, toneMapped = false): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    vertexShader: VERT, fragmentShader, toneMapped,
    uniforms: Object.fromEntries(Object.entries(uniforms).map(([k, value]) => [k, { value }])),
    depthTest: false, depthWrite: false, blending: THREE.NoBlending,
  });
}

/** Turns an accumulated HDR path-traced image into display pixels, optionally denoising it first. */
export class Denoiser {
  private _quad = new FullScreenQuad();
  private _prepare = material(PREPARE, { tColor: null, tAlbedo: null, tVariance: null, uDespeckle: false });
  private _fill = material('uniform vec4 uColor; void main() { gl_FragColor = uColor; }', { uColor: new THREE.Vector4() });
  private _copy = material(COPY, { tColor: null });
  private _variance = material(VARIANCE, { tColor: null, tSnap: null, tAlbedo: null, uN: 2, uM: 1 });
  private _filter = material(FILTER, { tColor: null, tNormal: null, tVariance: null, uK: 1, uStep: 1 });
  private _restore = material(RESTORE, { tColor: null, tAlbedo: null, uCrop: new THREE.Vector4(0, 0, 1, 1) }, true);
  private _a: THREE.WebGLRenderTarget;
  private _b: THREE.WebGLRenderTarget;
  private _snap: THREE.WebGLRenderTarget;
  private _var: THREE.WebGLRenderTarget;
  private _snapAt = 0;
  private _normal: THREE.WebGLRenderTarget;
  private _albedo: THREE.WebGLRenderTarget;

  constructor(private _renderer: THREE.WebGLRenderer, width: number, height: number) {
    const hdr = { type: THREE.HalfFloatType, depthBuffer: false } as const;
    this._a = new THREE.WebGLRenderTarget(width, height, { ...hdr });
    this._b = new THREE.WebGLRenderTarget(width, height, { ...hdr });
    this._snap = new THREE.WebGLRenderTarget(width, height, { type: THREE.FloatType, depthBuffer: false, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter });
    this._var = new THREE.WebGLRenderTarget(width, height, { ...hdr });
    // Multisampled, so guide edges are as smooth as the image's
    this._normal = new THREE.WebGLRenderTarget(width, height, { samples: 4 });
    this._albedo = new THREE.WebGLRenderTarget(width, height, { samples: 4, type: THREE.HalfFloatType });
  }

  /** Call when accumulation starts over. */
  restart(): void { this._snapAt = 0; }

  /** Call as samples accumulate, before present(): keeps the snapshot used to measure noise. */
  track(source: THREE.Texture, samples: number): void {
    if (samples < nextSnapshot(this._snapAt)) return;
    this._copy.uniforms.tColor.value = source;
    this._pass(this._copy, this._snap);
    this._snapAt = samples;
  }

  /**
   * Rasterizes surface normals and colors from the same camera. Not possible with lens blur: the
   * guides would be sharp and put crisp detail back into out-of-focus areas, so they are left
   * neutral and filtering relies on measured noise alone.
   */
  renderGuides(scene: THREE.Scene, camera: THREE.Camera, lensBlur: boolean): void {
    const r = this._renderer;
    if (lensBlur) {
      // Drawn, not cleared: three only resolves multisampled targets after a render
      this._fill.uniforms.uColor.value.set(0, 0, 0, 1);
      this._pass(this._fill, this._normal);
      this._fill.uniforms.uColor.value.set(0, 0, 0, 0);
      this._pass(this._fill, this._albedo);
      return;
    }
    const saved = { bg: scene.background, env: scene.environment, target: r.getRenderTarget(), alpha: r.getClearAlpha(), color: r.getClearColor(new THREE.Color()) };
    const lights: THREE.Object3D[] = [];
    const meshes: [THREE.Mesh, THREE.Material | THREE.Material[]][] = [];
    const temp = new Map<THREE.Material, THREE.MeshBasicMaterial>();
    scene.traverse(o => {
      if ((o as THREE.Light).isLight && o.visible) lights.push(o);
      if ((o as THREE.Mesh).isMesh) meshes.push([o as THREE.Mesh, (o as THREE.Mesh).material]);
    });
    const normalMat = new THREE.MeshNormalMaterial({ side: THREE.DoubleSide });
    const flat = (m: THREE.Material) => {
      let b = temp.get(m);
      if (!b) {
        const p = m as THREE.MeshPhysicalMaterial;
        // Glass shows what's behind it, not its own color
        const glass = p.transmission > 0;
        b = new THREE.MeshBasicMaterial({
          color: glass ? 0xffffff : p.color, map: glass ? null : p.map, alphaTest: p.alphaTest, side: p.side, toneMapped: false,
        });
        temp.set(m, b);
      }
      return b;
    };
    try {
      scene.background = null;
      scene.environment = null;
      lights.forEach(l => { l.visible = false; });
      r.setClearColor(0x000000, 0);

      scene.overrideMaterial = normalMat;
      r.setRenderTarget(this._normal);
      r.clear();
      r.render(scene, camera);
      scene.overrideMaterial = null;

      meshes.forEach(([mesh, m]) => { mesh.material = Array.isArray(m) ? m.map(flat) : flat(m); });
      r.setRenderTarget(this._albedo);
      r.clear();
      r.render(scene, camera);
    } finally {
      scene.overrideMaterial = null;
      meshes.forEach(([mesh, m]) => { mesh.material = m; });
      lights.forEach(l => { l.visible = true; });
      scene.background = saved.bg;
      scene.environment = saved.env;
      r.setRenderTarget(saved.target);
      r.setClearColor(saved.color, saved.alpha);
      normalMat.dispose();
      temp.forEach(m => m.dispose());
    }
  }

  /**
   * Draws the image to the canvas with the renderer's tone mapping.
   * @param strength 0 = off. Filtering also fades by itself as the measured noise drops.
   * @param crop     region of the source to show, in 0–1
   */
  present(source: THREE.Texture, strength: number, samples: number, crop: THREE.Vector4): void {
    const r = this._renderer;
    const prevAutoClear = r.autoClear;
    r.autoClear = false;

    const denoise = strength > 0 && this._snapAt > 0 && samples > this._snapAt;
    if (denoise) {
      const v = this._variance.uniforms;
      v.tColor.value = source;
      v.tSnap.value = this._snap.texture;
      v.tAlbedo.value = this._albedo.texture;
      v.uN.value = samples;
      v.uM.value = this._snapAt;
      this._pass(this._variance, this._var);
    }

    this._prepare.uniforms.tVariance.value = this._var.texture;
    this._prepare.uniforms.tColor.value = source;
    this._prepare.uniforms.tAlbedo.value = this._albedo.texture;
    this._prepare.uniforms.uDespeckle.value = denoise;
    this._pass(this._prepare, this._a);

    let read = this._a, write = this._b;
    if (denoise) {
      let k = strength * 40;
      for (let i = 0; i < 4; i++) {
        this._filter.uniforms.tColor.value = read.texture;
        this._filter.uniforms.tNormal.value = this._normal.texture;
        this._filter.uniforms.tVariance.value = this._var.texture;
        this._filter.uniforms.uK.value = k;
        this._filter.uniforms.uStep.value = 1 << i;
        this._pass(this._filter, write);
        [read, write] = [write, read];
        k *= 0.5; // each pass leaves less noise for the next
      }
    }

    this._restore.uniforms.tColor.value = read.texture;
    this._restore.uniforms.tAlbedo.value = this._albedo.texture;
    this._restore.uniforms.uCrop.value.copy(crop);
    this._pass(this._restore, null);
    r.autoClear = prevAutoClear;
  }

  dispose(): void {
    [this._a, this._b, this._snap, this._var, this._normal, this._albedo].forEach(t => t.dispose());
    [this._fill, this._copy, this._variance, this._prepare, this._filter, this._restore].forEach(m => m.dispose());
    this._quad.dispose();
  }

  private _pass(mat: THREE.ShaderMaterial, target: THREE.WebGLRenderTarget | null): void {
    this._renderer.setRenderTarget(target);
    this._quad.material = mat;
    this._quad.render(this._renderer);
    this._renderer.setRenderTarget(null);
  }
}
