import { MaterialGraph, GraphNode, PinType, ParamValue, findNode, inputLink, OUTPUT_TYPE } from './types';
import { NODE_DEFS, EmitCtx, NORMAL_TYPES } from './nodes';
import { GLSL_LIB } from './glslLib';

/** Turns a material graph into GLSL fragment shaders. Pure string generation, so it is unit-testable. */

type Concrete = Exclude<PinType, 'any'>;

export interface CompiledShader {
  fragment: string;
  /** Numbers, or linear RGB triples. Changing one never changes `fragment`, so sliders don't recompile. */
  uniforms: Record<string, number | [number, number, number]>;
  textures: { uniform: string; nodeId: string }[];
}

/** Baked maps. Each group is one texture; members are packed into its channels. */
export const BAKE_GROUPS = {
  color: ['baseColor', 'opacity'],
  orm: ['ao', 'roughness', 'metallic'], // R, G, B: the layout glTF / three.js expect
  normal: ['normal'],
  emissive: ['emissive'],
  coat: ['coat', 'coatRoughness'],      // R, G
  transmission: ['transmission'],
} as const;
export type BakeGroup = keyof typeof BAKE_GROUPS;

const WIDTH: Record<Concrete, number> = { float: 1, vec2: 2, vec3: 3 };

export function convert(expr: string, from: Concrete, to: Concrete): string {
  if (from === to) return expr;
  if (from === 'float') return `${to}(${expr})`;
  if (from === 'vec2') return to === 'float' ? `(${expr}).x` : `vec3(${expr}, 0.0)`;
  return to === 'float' ? `dot(${expr}, vec3(0.2126, 0.7152, 0.0722))` : `(${expr}).xy`;
}

export function hexToLinear(hex: string): [number, number, number] {
  const v = /^#?([0-9a-f]{6})$/i.exec(hex);
  const n = v ? parseInt(v[1], 16) : 0x808080;
  const f = (c: number) => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return [f((n >> 16) & 255), f((n >> 8) & 255), f(n & 255)];
}

interface NodeResult { outs: Record<string, string>; any: Concrete }

class Emitter {
  lines: string[] = [];
  uniforms: CompiledShader['uniforms'] = {};
  textures: CompiledShader['textures'] = [];
  private _memo = new Map<string, NodeResult>();
  private _uvs = new Map<string, string>([['vUv', 'vUv']]);
  private _tmp = 0;

  constructor(private _g: MaterialGraph) {}

  /** Value of an input pin (or of whatever is linked to it) in the given UV context. */
  pin(node: GraphNode, key: string, uv: string, want?: Concrete): { expr: string; type: Concrete } {
    const pin = NODE_DEFS.get(node.type)!.inputs.find(i => i.key === key);
    if (!pin) throw new Error(`Node "${node.type}" has no input "${key}"`);
    const link = inputLink(this._g, node.id, key);
    const src = link && findNode(this._g, link.from);
    const srcOut = src && NODE_DEFS.get(src.type)?.outputs.find(o => o.key === link!.out);
    let expr: string, type: Concrete;

    if (src && srcOut) {
      const r = this.node(src, uv);
      expr = r.outs[srcOut.key];
      type = srcOut.type === 'any' ? r.any : srcOut.type;
    } else if (pin.uv) {
      expr = uv; type = 'vec2';
    } else if (pin.default === undefined) {
      expr = 'vec3(0.0, 0.0, 1.0)'; type = 'vec3'; // unconnected normal
    } else {
      expr = this._uniform(node, key, pin.default);
      type = typeof pin.default === 'string' ? 'vec3' : 'float';
    }
    const to = want ?? (pin.type === 'any' ? type : pin.type);
    return { expr: convert(expr, type, to), type: to };
  }

  private _uniform(node: GraphNode, key: string, fallback: ParamValue): string {
    const name = `u_${node.id}_${key}`;
    const v = node.params[key] ?? fallback;
    this.uniforms[name] = typeof fallback === 'string' ? hexToLinear(String(v)) : Number(v);
    return name;
  }

  private _context(expr: string): string {
    const known = this._uvs.get(expr);
    if (known) return known;
    const name = `uv${this._uvs.size}`;
    this.lines.push(`vec2 ${name} = ${expr};`);
    this._uvs.set(expr, name);
    return name;
  }

  node(node: GraphNode, uv: string): NodeResult {
    const memoKey = `${uv}|${node.id}`;
    const hit = this._memo.get(memoKey);
    if (hit) return hit;

    const def = NODE_DEFS.get(node.type);
    if (!def) throw new Error(`Unknown node type "${node.type}"`);

    // "any" pins take the widest connected type: color * float = color
    let anyType: Concrete = 'float';
    for (const p of def.inputs) {
      if (p.type !== 'any') continue;
      const t = this.pin(node, p.key, uv).type;
      if (WIDTH[t] > WIDTH[anyType]) anyType = t;
    }

    const param = (key: string) => {
      const d = def.params.find(x => x.key === key);
      if (!d) throw new Error(`Node "${node.type}" has no parameter "${key}"`);
      return d;
    };
    const want = (key: string): Concrete => {
      const t = def.inputs.find(i => i.key === key)!.type;
      return t === 'any' ? anyType : t;
    };
    const ctx: EmitCtx = {
      uv,
      any: anyType,
      in: key => this.pin(node, key, uv, want(key)).expr,
      inAt: (key, at) => this.pin(node, key, this._context(at), want(key)).expr,
      p: key => this._uniform(node, key, param(key).default),
      opt: key => node.params[key] ?? param(key).default,
      let: (type, expr) => {
        const v = `t${this._tmp++}`;
        this.lines.push(`${type} ${v} = ${expr};`);
        return v;
      },
      sampler: () => {
        const name = `s_${node.id}`;
        if (!this.textures.some(t => t.uniform === name)) this.textures.push({ uniform: name, nodeId: node.id });
        return name;
      },
    };
    const raw = def.emit(ctx);

    // One local per output, so nodes that share this one don't repeat its work
    const outs: Record<string, string> = {};
    for (const o of def.outputs) outs[o.key] = ctx.let(o.type === 'any' ? anyType : o.type, raw[o.key]);
    const result = { outs, any: anyType };
    this._memo.set(memoKey, result);
    return result;
  }

  finish(color: string): CompiledShader {
    const decl = Object.entries(this.uniforms).sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([n, v]) => `uniform ${Array.isArray(v) ? 'vec3' : 'float'} ${n};`)
      .concat(this.textures.map(t => `uniform sampler2D ${t.uniform};`));
    return {
      uniforms: this.uniforms,
      textures: this.textures,
      fragment: `precision highp int;\nvarying vec2 vUv;\n${decl.join('\n')}\n${GLSL_LIB}\nvoid main() {\n  ${this.lines.join('\n  ')}\n  gl_FragColor = ${color};\n}\n`,
    };
  }
}

export function outputNode(g: MaterialGraph): GraphNode {
  const n = g.nodes.find(x => x.type === OUTPUT_TYPE);
  if (!n) throw new Error('The graph has no Material Output node');
  return n;
}

/** Does this pin change across the surface (needs a texture), or is it a single value? */
export function pinVaries(g: MaterialGraph, nodeId: string, pin: string): boolean {
  const seen = new Set<string>();
  const visit = (id: string): boolean => {
    if (seen.has(id)) return false;
    seen.add(id);
    const n = findNode(g, id);
    const def = n && NODE_DEFS.get(n.type);
    if (!def) return false;
    return !!def.varying || g.links.some(l => l.to === id && visit(l.from));
  };
  const link = inputLink(g, nodeId, pin);
  return !!link && visit(link.from);
}

export function compileGroup(g: MaterialGraph, group: BakeGroup): CompiledShader {
  const e = new Emitter(g);
  const out = outputNode(g);
  const f = (k: string) => `clamp(${e.pin(out, k, 'vUv', 'float').expr}, 0.0, 1.0)`;
  const v = (k: string) => e.pin(out, k, 'vUv', 'vec3').expr;
  switch (group) {
    case 'color': return e.finish(`vec4(clamp(${v('baseColor')}, 0.0, 1.0), ${f('opacity')})`);
    case 'orm': return e.finish(`vec4(${f('ao')}, ${f('roughness')}, ${f('metallic')}, 1.0)`);
    case 'normal': return e.finish(`vec4(normalize(${v('normal')}) * 0.5 + 0.5, 1.0)`);
    case 'emissive': return e.finish(`vec4(clamp(${v('emissive')}, 0.0, 1.0), 1.0)`);
    case 'coat': return e.finish(`vec4(${f('coat')}, ${f('coatRoughness')}, 0.0, 1.0)`);
    case 'transmission': return e.finish(`vec4(vec3(${f('transmission')}), 1.0)`);
  }
}

/** One pixel per pin, for linked pins that are uniform over the surface (e.g. Color -> Multiply). */
export function compileConstants(g: MaterialGraph, pins: string[]): CompiledShader {
  const e = new Emitter(g);
  const out = outputNode(g);
  const exprs = pins.map(p => e.pin(out, p, 'vUv', 'vec3').expr);
  const pick = exprs.reduceRight((rest, x, i) => `(int(gl_FragCoord.x) == ${i} ? ${x} : ${rest})`, 'vec3(0.0)');
  return e.finish(`vec4(${pick}, 1.0)`);
}

/** Shader for a node thumbnail: colors display-encoded, values as gray, normals as normal maps. */
export function compilePreview(g: MaterialGraph, nodeId: string): CompiledShader {
  const e = new Emitter(g);
  const n = findNode(g, nodeId);
  const o = n && NODE_DEFS.get(n.type)?.outputs[0];
  if (!n || !o) throw new Error('Node has no preview');
  const r = e.node(n, 'vUv');
  const type = o.type === 'any' ? r.any : o.type;
  const x = convert(r.outs[o.key], type, 'vec3');
  if (NORMAL_TYPES.has(n.type)) return e.finish(`vec4(${x} * 0.5 + 0.5, 1.0)`);
  return e.finish(type === 'vec3' ? `vec4(pow(clamp(${x}, 0.0, 1.0), vec3(1.0 / 2.2)), 1.0)` : `vec4(clamp(${x}, 0.0, 1.0), 1.0)`);
}
