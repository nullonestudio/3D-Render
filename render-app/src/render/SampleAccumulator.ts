import * as THREE from 'three';

/**
 * Physically correct multi-sample accumulation for offline renders.
 *
 * Each sample is rendered into a linear HDR float target (three.js applies no tone mapping
 * or sRGB encoding when rendering into a render target), summed on the GPU, and only the
 * final average is tone mapped + sRGB encoded, once.
 *
 * The previous approach averaged samples AFTER tone mapping and 8-bit sRGB encoding.
 * Tone mapping is non-linear, so that darkened bright anti-aliased edges and made soft
 * shadow penumbras harsher than they physically are.
 */

const VERT = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}`;

// Adds one premultiplied linear sample into the accumulation buffer (additive blending).
const COPY_FRAG = /* glsl */ `
uniform sampler2D tSample;
varying vec2 vUv;
void main() {
  gl_FragColor = texture2D(tSample, vUv);
}`;

// Average -> un-premultiply -> tone map -> sRGB -> premultiply for the (premultiplied) canvas.
const RESOLVE_FRAG = /* glsl */ `
uniform sampler2D tAccum;
uniform float uCount;
varying vec2 vUv;
void main() {
  vec4 sum = texture2D(tAccum, vUv);
  float alpha = clamp(sum.a / uCount, 0.0, 1.0);
  vec3 color = sum.a > 1e-6 ? sum.rgb / sum.a : vec3(0.0);
  gl_FragColor = vec4(color, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  gl_FragColor = vec4(gl_FragColor.rgb * alpha, alpha);
}`;

export class SampleAccumulator {
  private _renderer: THREE.WebGLRenderer;
  private _sampleRT: THREE.WebGLRenderTarget;
  private _accumRT: THREE.WebGLRenderTarget;
  private _quadScene = new THREE.Scene();
  private _quadCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private _quad: THREE.Mesh;
  private _copyMat: THREE.ShaderMaterial;
  private _resolveMat: THREE.ShaderMaterial;
  private _count = 0;

  constructor(renderer: THREE.WebGLRenderer, width: number, height: number) {
    this._renderer = renderer;

    // Full float accumulation when the GPU can blend float targets; half float otherwise
    // (half float tops out at 65504, enough for typical scenes but not for summing hot HDRI suns).
    const canBlendFloat = renderer.extensions.has('EXT_float_blend');
    const rtOpts = {
      minFilter: THREE.NearestFilter,
      magFilter: THREE.NearestFilter,
      depthBuffer: true,
      colorSpace: THREE.LinearSRGBColorSpace,
    };
    this._sampleRT = new THREE.WebGLRenderTarget(width, height, { ...rtOpts, type: THREE.HalfFloatType });
    this._accumRT = new THREE.WebGLRenderTarget(width, height, {
      ...rtOpts,
      depthBuffer: false,
      type: canBlendFloat ? THREE.FloatType : THREE.HalfFloatType,
    });

    this._copyMat = new THREE.ShaderMaterial({
      vertexShader: VERT,
      fragmentShader: COPY_FRAG,
      uniforms: { tSample: { value: this._sampleRT.texture } },
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneFactor,
      blendSrcAlpha: THREE.OneFactor,
      blendDstAlpha: THREE.OneFactor,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
    });

    this._resolveMat = new THREE.ShaderMaterial({
      vertexShader: VERT,
      fragmentShader: RESOLVE_FRAG,
      uniforms: { tAccum: { value: this._accumRT.texture }, uCount: { value: 1 } },
      blending: THREE.NoBlending,
      depthTest: false,
      depthWrite: false,
      toneMapped: true, // uses renderer.toneMapping / toneMappingExposure in the resolve pass
    });

    this._quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this._copyMat);
    this._quad.frustumCulled = false;
    this._quadScene.add(this._quad);
  }

  get count(): number {
    return this._count;
  }

  setSize(width: number, height: number): void {
    this._sampleRT.setSize(width, height);
    this._accumRT.setSize(width, height);
  }

  /** Clears the accumulation buffer for a new tile. */
  reset(): void {
    const r = this._renderer;
    const prevColor = new THREE.Color();
    r.getClearColor(prevColor);
    const prevAlpha = r.getClearAlpha();
    r.setRenderTarget(this._accumRT);
    r.setClearColor(0x000000, 0);
    r.clear(true, false, false);
    r.setClearColor(prevColor, prevAlpha);
    r.setRenderTarget(null);
    this._count = 0;
  }

  /** Renders one (jittered) sample of the scene in linear HDR and adds it to the sum. */
  addSample(scene: THREE.Scene, camera: THREE.Camera): void {
    const r = this._renderer;
    const prevAutoClear = r.autoClear;

    r.setRenderTarget(this._sampleRT);
    r.autoClear = true;
    r.clear();
    r.render(scene, camera);

    r.setRenderTarget(this._accumRT);
    r.autoClear = false;
    this._quad.material = this._copyMat;
    r.render(this._quadScene, this._quadCam);

    r.autoClear = prevAutoClear;
    r.setRenderTarget(null);
    this._count++;
  }

  /** Writes the tone-mapped average to the renderer's canvas (default framebuffer). */
  resolveToCanvas(): void {
    const r = this._renderer;
    this._resolveMat.uniforms.uCount.value = Math.max(1, this._count);
    this._quad.material = this._resolveMat;
    r.setRenderTarget(null);
    r.render(this._quadScene, this._quadCam);
  }

  dispose(): void {
    this._sampleRT.dispose();
    this._accumRT.dispose();
    this._copyMat.dispose();
    this._resolveMat.dispose();
    this._quad.geometry.dispose();
  }
}
