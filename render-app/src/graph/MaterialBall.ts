import * as THREE from 'three';
import { FullScreenQuad } from 'three/examples/jsm/postprocessing/Pass.js';

/** Renders a material on a sphere, lit by the current environment, into an ImageData. */
export class MaterialBall {
  private _scene = new THREE.Scene();
  private _camera = new THREE.PerspectiveCamera(28, 1, 0.1, 20);
  private _mesh: THREE.Mesh;
  private _hdr: THREE.WebGLRenderTarget;
  private _ldr: THREE.WebGLRenderTarget;
  private _resolve: FullScreenQuad;

  constructor(private _renderer: THREE.WebGLRenderer, readonly size = 168) {
    const geo = new THREE.SphereGeometry(1, 64, 48);
    const uv = geo.attributes.uv as THREE.BufferAttribute;
    for (let i = 0; i < uv.count; i++) uv.setX(i, uv.getX(i) * 2); // square texels on the visible side
    this._mesh = new THREE.Mesh(geo);
    const key = new THREE.DirectionalLight(0xffffff, 1.5);
    key.position.set(2, 3, 3);
    this._scene.add(this._mesh, key);
    this._scene.background = new THREE.Color(0x15181e);
    this._camera.position.set(0, 0.6, 4.4);
    this._camera.lookAt(0, 0, 0);

    this._hdr = new THREE.WebGLRenderTarget(size, size, { type: THREE.HalfFloatType, samples: 4 });
    this._ldr = new THREE.WebGLRenderTarget(size, size, { depthBuffer: false });
    // three.js skips tone mapping when drawing into a texture, so apply a filmic curve here
    this._resolve = new FullScreenQuad(new THREE.ShaderMaterial({
      uniforms: { t: { value: this._hdr.texture } },
      vertexShader: 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
      fragmentShader: `uniform sampler2D t; varying vec2 vUv;
        void main(){
          vec3 x = texture2D(t, vUv).rgb * 0.8;
          x = clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0);
          gl_FragColor = vec4(pow(x, vec3(1.0 / 2.2)), 1.0);
        }`,
      depthTest: false, depthWrite: false,
    }));
  }

  render(material: THREE.Material, environment: THREE.Texture | null, intensity: number): ImageData {
    const r = this._renderer, n = this.size;
    const prevTarget = r.getRenderTarget(), prevAutoClear = r.autoClear;
    this._mesh.material = material;
    this._scene.environment = environment;
    this._scene.environmentIntensity = intensity;
    r.autoClear = true;
    r.setRenderTarget(this._hdr);
    r.render(this._scene, this._camera);
    r.setRenderTarget(this._ldr);
    this._resolve.render(r);
    const px = new Uint8Array(n * n * 4);
    r.readRenderTargetPixels(this._ldr, 0, 0, n, n, px);
    r.setRenderTarget(prevTarget);
    r.autoClear = prevAutoClear;
    return flipRows(px, n);
  }
}

/** WebGL returns rows bottom-up, canvases expect top-down. */
export function flipRows(px: Uint8Array, size: number): ImageData {
  const out = new ImageData(size, size);
  const row = size * 4;
  for (let y = 0; y < size; y++) out.data.set(px.subarray((size - 1 - y) * row, (size - y) * row), y * row);
  return out;
}
