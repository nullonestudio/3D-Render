import * as THREE from 'three';
import { FullScreenQuad } from 'three/examples/jsm/postprocessing/Pass.js';
import { MaterialGraph, inputLink, findNode } from './types';
import {
  BAKE_GROUPS, BakeGroup, CompiledShader, compileConstants, compileGroup, compilePreview, hexToLinear, outputNode, pinVaries,
} from './compiler';
import { NODE_DEFS } from './nodes';
import { textureLibrary } from '../textures/TextureLibrary';

const VERT = /* glsl */ `
varying vec2 vUv;
void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`;

const COLOR_GROUPS = new Set<BakeGroup>(['color', 'emissive']);
const MAX_PROGRAMS = 48;

type PinValue = [number, number, number];
export type NativeTextures = Record<string, THREE.Texture | null | undefined>;

export interface BakeResult {
  maps: Partial<Record<BakeGroup, THREE.Texture>>;
  /** Pins that are one value over the whole surface. Scalars are stored in all three channels. */
  values: Record<string, PinValue>;
  varying: Set<string>;
}

interface CacheEntry {
  key: string;
  targets: Partial<Record<BakeGroup, THREE.WebGLRenderTarget>>;
  result: BakeResult;
}

/**
 * Renders material graphs into ordinary texture maps on the GPU. Baking (rather than injecting
 * the graph into three's shaders) is what lets the viewport and the path tracer, which can't run
 * custom shader code, show exactly the same material.
 */
export class GraphBaker {
  private _renderer: THREE.WebGLRenderer | null = null;
  private _quad = new FullScreenQuad();
  private _programs = new Map<string, THREE.ShaderMaterial>();
  private _cache = new Map<string, CacheEntry>();
  private _constTarget: THREE.WebGLRenderTarget | null = null;
  private _previewTarget: THREE.WebGLRenderTarget | null = null;
  private _white: THREE.DataTexture;

  constructor() {
    // Stand-in for "no image chosen": mid gray, so the rest of the graph stays readable
    this._white = new THREE.DataTexture(new Uint8Array([188, 188, 188, 255]), 1, 1);
    this._white.needsUpdate = true;
  }

  setRenderer(renderer: THREE.WebGLRenderer): void {
    this._renderer = renderer;
  }

  /**
   * @param id    cache slot (material name + purpose); re-baking the same id reuses its GPU memory
   * @param stale return true to abandon the bake after textures finished loading
   */
  async bake(id: string, graph: MaterialGraph, size: number, native: NativeTextures, maxTexture: number | 'original', stale?: () => boolean): Promise<BakeResult | null> {
    const renderer = this._renderer;
    if (!renderer) return null;

    const key = JSON.stringify([
      size, maxTexture,
      graph.nodes.map(n => [n.id, n.type, n.params]), graph.links,
      Object.values(native).map(t => t?.uuid ?? 0),
    ]);
    const cached = this._cache.get(id);
    if (cached?.key === key) return cached.result;

    const textures = await this._loadTextures(graph, native, maxTexture);
    if (stale?.()) return null;

    const out = outputNode(graph);
    const entry: CacheEntry = this._cache.get(id) ?? { key, targets: {}, result: { maps: {}, values: {}, varying: new Set() } };
    const result: BakeResult = { maps: {}, values: {}, varying: new Set() };

    const constPins: string[] = [];
    for (const pin of NODE_DEFS.get('output')!.inputs) {
      if (pinVaries(graph, out.id, pin.key)) {
        result.varying.add(pin.key);
      } else if (inputLink(graph, out.id, pin.key)) {
        constPins.push(pin.key);
      } else if (typeof pin.default === 'string') {
        result.values[pin.key] = hexToLinear(String(out.params[pin.key] ?? pin.default));
      } else if (pin.default !== undefined) {
        const v = Number(out.params[pin.key] ?? pin.default);
        result.values[pin.key] = [v, v, v];
      }
    }
    if (constPins.length) this._readConstants(graph, constPins, textures, result.values);

    const aniso = Math.min(8, renderer.capabilities.getMaxAnisotropy());
    for (const group of Object.keys(BAKE_GROUPS) as BakeGroup[]) {
      // A constant normal (e.g. an unplugged Normal Map node) needs no texture
      const needed = BAKE_GROUPS[group].some(p => result.varying.has(p));
      let rt = entry.targets[group];
      if (!needed) {
        rt?.dispose();
        delete entry.targets[group];
        continue;
      }
      if (rt && rt.width !== size) {
        rt.dispose();
        rt = undefined;
      }
      if (!rt) {
        rt = new THREE.WebGLRenderTarget(size, size, {
          type: THREE.UnsignedByteType,
          colorSpace: COLOR_GROUPS.has(group) ? THREE.SRGBColorSpace : THREE.NoColorSpace,
          wrapS: THREE.RepeatWrapping,
          wrapT: THREE.RepeatWrapping,
          minFilter: THREE.LinearMipmapLinearFilter,
          magFilter: THREE.LinearFilter,
          generateMipmaps: true,
          anisotropy: aniso,
          depthBuffer: false,
        });
        rt.texture.name = `graph:${id}:${group}`;
        entry.targets[group] = rt;
      }
      this._draw(compileGroup(graph, group), textures, rt);
      rt.texture.version++; // tells the path tracer its copy is out of date
      result.maps[group] = rt.texture;
    }

    entry.key = key;
    entry.result = result;
    this._cache.set(id, entry);
    return result;
  }

  /** Small RGBA image of one node's first output, rows bottom-up. */
  async preview(graph: MaterialGraph, nodeId: string, size: number, native: NativeTextures): Promise<Uint8Array | null> {
    const renderer = this._renderer;
    if (!renderer) return null;
    const shader = compilePreview(graph, nodeId);
    const textures = await this._loadTextures(graph, native, 1024, new Set(shader.textures.map(t => t.nodeId)));
    if (!this._previewTarget || this._previewTarget.width !== size) {
      this._previewTarget?.dispose();
      this._previewTarget = new THREE.WebGLRenderTarget(size, size, { depthBuffer: false });
    }
    this._draw(shader, textures, this._previewTarget);
    const px = new Uint8Array(size * size * 4);
    renderer.readRenderTargetPixels(this._previewTarget, 0, 0, size, size, px);
    return px;
  }

  /** Frees one cache slot, e.g. the full-resolution set made for a final render. */
  release(id: string): void {
    const e = this._cache.get(id);
    if (!e) return;
    Object.values(e.targets).forEach(t => t?.dispose());
    this._cache.delete(id);
  }

  releaseMatching(test: (id: string) => boolean): void {
    for (const id of [...this._cache.keys()]) if (test(id)) this.release(id);
  }

  /** Baked maps only exist on the GPU: after a context loss they must be drawn again. */
  invalidate(): void {
    this._cache.forEach(e => { e.key = ''; });
  }

  private _readConstants(graph: MaterialGraph, pins: string[], textures: Map<string, THREE.Texture>, into: Record<string, PinValue>): void {
    const renderer = this._renderer!;
    this._constTarget ??= new THREE.WebGLRenderTarget(16, 1, {
      type: THREE.FloatType, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, depthBuffer: false,
    });
    this._draw(compileConstants(graph, pins), textures, this._constTarget);
    const px = new Float32Array(16 * 4);
    renderer.readRenderTargetPixels(this._constTarget, 0, 0, 16, 1, px);
    pins.forEach((p, i) => { into[p] = [px[i * 4], px[i * 4 + 1], px[i * 4 + 2]]; });
  }

  private async _loadTextures(graph: MaterialGraph, native: NativeTextures, maxSize: number | 'original', only?: Set<string>): Promise<Map<string, THREE.Texture>> {
    const map = new Map<string, THREE.Texture>();
    await Promise.all(graph.nodes.map(async n => {
      if (only && !only.has(n.id)) return;
      if (n.type === 'modelTexture') {
        const t = native[String(n.params.slot ?? 'map')];
        if (t) map.set(n.id, t);
      } else if (n.type === 'texture' && n.params.file) {
        const space = n.params.space === 'linear' ? THREE.NoColorSpace : THREE.SRGBColorSpace;
        try {
          map.set(n.id, (await textureLibrary.getTexture(String(n.params.file), space, false, maxSize)).texture);
        } catch (err) {
          console.warn(`Graph texture for node ${n.id} (${findNode(graph, n.id)?.params.file}) could not be loaded:`, err);
        }
      }
    }));
    return map;
  }

  private _draw(shader: CompiledShader, textures: Map<string, THREE.Texture>, target: THREE.WebGLRenderTarget): void {
    const renderer = this._renderer!;
    let mat = this._programs.get(shader.fragment);
    if (mat) {
      this._programs.delete(shader.fragment); // re-insert below: keeps recently used programs last
    } else {
      mat = new THREE.ShaderMaterial({
        vertexShader: VERT, fragmentShader: shader.fragment, uniforms: {},
        depthTest: false, depthWrite: false, blending: THREE.NoBlending, toneMapped: false,
      });
      for (const name of Object.keys(shader.uniforms)) mat.uniforms[name] = { value: 0 };
      for (const t of shader.textures) mat.uniforms[t.uniform] = { value: null };
    }
    this._programs.set(shader.fragment, mat);
    if (this._programs.size > MAX_PROGRAMS) {
      const [oldKey, old] = this._programs.entries().next().value!;
      old.dispose();
      this._programs.delete(oldKey);
    }

    for (const [name, v] of Object.entries(shader.uniforms)) {
      mat.uniforms[name].value = Array.isArray(v) ? new THREE.Vector3(...v) : v;
    }
    for (const t of shader.textures) mat.uniforms[t.uniform].value = textures.get(t.nodeId) ?? this._white;

    const prevTarget = renderer.getRenderTarget();
    const prevAutoClear = renderer.autoClear;
    renderer.autoClear = false;
    renderer.setRenderTarget(target);
    this._quad.material = mat;
    this._quad.render(renderer);
    renderer.setRenderTarget(prevTarget);
    renderer.autoClear = prevAutoClear;
  }
}

export const graphBaker = new GraphBaker();
