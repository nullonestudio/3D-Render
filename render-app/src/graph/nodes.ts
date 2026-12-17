import { PinType, ParamValue } from './types';

/**
 * Node library. Each node emits GLSL for a given UV context, so a node such as "Height to Normal"
 * can evaluate its whole upstream graph at neighbouring UVs.
 */

export interface PinDef {
  key: string;
  label: string;
  type: PinType;
  /** Value when nothing is connected: number, or '#rrggbb' for vec3. Omit for an optional normal. */
  default?: number | string;
  min?: number;
  max?: number;
  step?: number;
  /** Unconnected UV inputs read the mesh UVs. */
  uv?: boolean;
}

export interface ParamDef {
  key: string;
  label: string;
  kind: 'slider' | 'color' | 'select' | 'toggle' | 'texture';
  default: ParamValue;
  min?: number;
  max?: number;
  step?: number;
  options?: [string, string][];
  advanced?: boolean;
}

export interface EmitCtx {
  /** Expression of an input pin, converted to its declared type. */
  in(key: string): string;
  /** Uniform for a numeric / color parameter. */
  p(key: string): string;
  /** Literal value of a structural parameter (select, toggle); it becomes part of the shader source. */
  opt(key: string): ParamValue;
  /** Evaluates an input pin with different UVs. */
  inAt(key: string, uv: string): string;
  /** Stores an expression in a local variable and returns its name. */
  let(type: 'float' | 'vec2' | 'vec3' | 'vec4', expr: string): string;
  /** Sampler uniform for this node's texture. */
  sampler(): string;
  /** Widest type among connected "any" inputs. */
  any: Exclude<PinType, 'any'>;
  uv: string;
}

export interface NodeDef {
  type: string;
  label: string;
  category: string;
  hint?: string;
  inputs: PinDef[];
  params: ParamDef[];
  outputs: { key: string; label: string; type: PinType }[];
  /** True if the result changes across the surface even with no inputs connected. */
  varying?: boolean;
  /** Small image on the node. */
  preview?: boolean;
  emit(c: EmitCtx): Record<string, string>;
}

const outs = (type: PinType, label = '', key = 'out') => [{ key, label, type }];
const num = (key: string, label: string, def: number, min = 0, max = 1, step = 0.01): PinDef =>
  ({ key, label, type: 'float', default: def, min, max, step });
const anyPin = (key: string, label: string, def: number): PinDef =>
  ({ key, label, type: 'any', default: def, min: -10, max: 10, step: 0.01 });
const uvPin: PinDef = { key: 'uv', label: 'UV', type: 'vec2', uv: true };
const slider = (key: string, label: string, def: number, min: number, max: number, step = 0.01): ParamDef =>
  ({ key, label, kind: 'slider', default: def, min, max, step });
const colorParam = (key: string, label: string, def: string): ParamDef => ({ key, label, kind: 'color', default: def });
const adv = (p: ParamDef): ParamDef => ({ ...p, advanced: true });

function binary(type: string, label: string, b: number, expr: (a: string, b: string, t: string) => string): NodeDef {
  return {
    type, label, category: 'Math', params: [], outputs: outs('any'),
    inputs: [anyPin('a', 'A', 0), anyPin('b', 'B', b)],
    emit: c => ({ out: expr(c.in('a'), c.in('b'), c.any) }),
  };
}

export const MODEL_MAPS: [string, string][] = [
  ['map', 'Base color'], ['normalMap', 'Normal'], ['roughnessMap', 'Roughness'], ['metalnessMap', 'Metalness'],
  ['aoMap', 'Ambient occlusion'], ['emissiveMap', 'Emissive'], ['alphaMap', 'Opacity'], ['bumpMap', 'Bump'],
];

const sampleOutputs: NodeDef['outputs'] = [
  { key: 'rgb', label: 'RGB', type: 'vec3' }, { key: 'r', label: 'R', type: 'float' },
  { key: 'g', label: 'G', type: 'float' }, { key: 'b', label: 'B', type: 'float' }, { key: 'a', label: 'A', type: 'float' },
];
const emitSample = (c: EmitCtx): Record<string, string> => {
  const t = c.let('vec4', `texture2D(${c.sampler()}, ${c.in('uv')})`);
  return { rgb: `${t}.rgb`, r: `${t}.r`, g: `${t}.g`, b: `${t}.b`, a: `${t}.a` };
};

const DEFS: NodeDef[] = [
  // ------------------------------------------------------------------ Output
  {
    type: 'output', label: 'Material Output', category: 'Output', outputs: [],
    inputs: [
      { key: 'baseColor', label: 'Base Color', type: 'vec3', default: '#b4b4b4' },
      num('metallic', 'Metallic', 0),
      num('roughness', 'Roughness', 0.5),
      { key: 'normal', label: 'Normal', type: 'vec3' },
      { key: 'emissive', label: 'Emissive', type: 'vec3', default: '#000000' },
      num('opacity', 'Opacity', 1),
      num('ao', 'Ambient Occlusion', 1),
      num('coat', 'Clear Coat', 0),
      num('coatRoughness', 'Coat Roughness', 0.05),
      num('transmission', 'Transmission', 0),
    ],
    params: [
      adv({ key: 'blendMode', label: 'Blend mode', kind: 'select', default: 'opaque', options: [['opaque', 'Opaque'], ['cutout', 'Masked'], ['blend', 'Translucent']] }),
      adv(slider('cutoff', 'Mask clip', 0.5, 0.01, 0.99)),
      adv(slider('emissiveStrength', 'Emissive strength', 1, 0, 50, 0.1)),
      adv(slider('ior', 'IOR', 1.5, 1, 2.33)),
      adv(slider('specular', 'Specular', 1, 0, 1)),
      adv(slider('sheen', 'Sheen', 0, 0, 1)),
      adv(colorParam('sheenColor', 'Sheen color', '#ffffff')),
      adv(slider('sheenRoughness', 'Sheen roughness', 0.5, 0, 1)),
      adv({ key: 'thinWalled', label: 'Thin-walled glass', kind: 'toggle', default: false }),
      adv(colorParam('glassColor', 'Glass tint', '#ffffff')),
      adv(slider('glassDepth', 'Tint depth (0 = off)', 0, 0, 5)),
    ],
    emit: () => ({}),
  },

  // ------------------------------------------------------------------ Inputs
  {
    type: 'value', label: 'Value', category: 'Input', inputs: [], outputs: outs('float'),
    params: [slider('value', 'Value', 0.5, 0, 1)], emit: c => ({ out: c.p('value') }),
  },
  {
    type: 'color', label: 'Color', category: 'Input', inputs: [], outputs: outs('vec3'),
    params: [colorParam('color', 'Color', '#c0392b')], emit: c => ({ out: c.p('color') }),
  },
  {
    type: 'uv', label: 'UV Transform', category: 'Input', varying: true, hint: 'Tile, move or rotate the UVs fed to other nodes',
    inputs: [uvPin],
    params: [slider('tileX', 'Tile X', 1, 1, 20, 1), slider('tileY', 'Tile Y', 1, 1, 20, 1), slider('offX', 'Offset X', 0, -1, 1), slider('offY', 'Offset Y', 0, -1, 1), slider('rot', 'Rotation °', 0, 0, 360, 1)],
    outputs: outs('vec2', 'UV'),
    emit: c => ({ out: `uvXform(${c.in('uv')}, vec2(${c.p('tileX')}, ${c.p('tileY')}), vec2(${c.p('offX')}, ${c.p('offY')}), ${c.p('rot')})` }),
  },
  {
    type: 'texture', label: 'Texture Sample', category: 'Input', varying: true, preview: true, inputs: [uvPin],
    params: [
      { key: 'file', label: 'Image', kind: 'texture', default: '' },
      { key: 'space', label: 'Type', kind: 'select', default: 'srgb', options: [['srgb', 'Color (sRGB)'], ['linear', 'Data (linear)']] },
    ],
    outputs: sampleOutputs, emit: emitSample,
  },
  {
    type: 'modelTexture', label: 'Model Texture', category: 'Input', varying: true, preview: true,
    hint: 'A texture that came with the imported FBX material', inputs: [uvPin],
    params: [{ key: 'slot', label: 'Map', kind: 'select', default: 'map', options: MODEL_MAPS }],
    outputs: sampleOutputs, emit: emitSample,
  },

  // ------------------------------------------------------------------ Procedural textures
  {
    type: 'noise', label: 'Noise', category: 'Procedural', varying: true, preview: true, hint: 'Seamless fractal noise',
    inputs: [uvPin, num('distortion', 'Distortion', 0, 0, 2)],
    params: [slider('scale', 'Scale', 6, 1, 64, 1), slider('detail', 'Detail', 5, 1, 8, 1), slider('rough', 'Roughness', 0.5, 0, 1), slider('seed', 'Seed', 0, 0, 100, 1)],
    outputs: outs('float'),
    emit: c => ({ out: `fbm(${c.in('uv')}, ${c.p('scale')}, ${c.p('detail')}, ${c.p('rough')}, ${c.in('distortion')}, ${c.p('seed')})` }),
  },
  {
    type: 'voronoi', label: 'Voronoi', category: 'Procedural', varying: true, preview: true, hint: 'Cells: scales, cracks, flakes',
    inputs: [uvPin],
    params: [slider('scale', 'Scale', 8, 1, 200, 1), slider('random', 'Randomness', 1, 0, 1), slider('seed', 'Seed', 0, 0, 100, 1)],
    outputs: [{ key: 'dist', label: 'Distance', type: 'float' }, { key: 'edge', label: 'Edge', type: 'float' }, { key: 'cell', label: 'Cell value', type: 'float' }],
    emit: c => {
      const v = c.let('vec3', `voronoi(${c.in('uv')}, ${c.p('scale')}, ${c.p('random')}, ${c.p('seed')})`);
      return { dist: `${v}.x`, edge: `${v}.y`, cell: `${v}.z` };
    },
  },
  {
    type: 'checker', label: 'Checker', category: 'Procedural', varying: true, preview: true, inputs: [uvPin],
    params: [slider('scale', 'Scale', 8, 2, 64, 2)], outputs: outs('float'),
    emit: c => ({ out: `checker(${c.in('uv')}, ${c.p('scale')})` }),
  },
  {
    type: 'brick', label: 'Brick / Tile', category: 'Procedural', varying: true, preview: true, inputs: [uvPin],
    params: [slider('cols', 'Columns', 4, 1, 32, 1), slider('rows', 'Rows', 8, 2, 64, 2), slider('mortar', 'Mortar', 0.05, 0, 0.3, 0.005), slider('bevel', 'Bevel', 0.05, 0.001, 0.3, 0.001), slider('offset', 'Row offset', 0.5, 0, 1)],
    outputs: [{ key: 'mask', label: 'Brick mask', type: 'float' }, { key: 'id', label: 'Brick value', type: 'float' }],
    emit: c => {
      const v = c.let('vec2', `brick(${c.in('uv')}, vec2(${c.p('cols')}, ${c.p('rows')}), ${c.p('mortar')}, ${c.p('bevel')}, ${c.p('offset')})`);
      return { mask: `${v}.x`, id: `${v}.y` };
    },
  },
  {
    type: 'stripes', label: 'Stripes / Wood', category: 'Procedural', varying: true, preview: true, hint: 'Bands bent by noise: wood grain, marble veins',
    inputs: [uvPin, num('distortion', 'Distortion', 0.3, 0, 3)],
    params: [slider('scale', 'Bands', 8, 1, 64, 1), slider('noise', 'Noise scale', 3, 1, 32, 1), slider('seed', 'Seed', 0, 0, 100, 1)], outputs: outs('float'),
    emit: c => ({ out: `stripes(${c.in('uv')}, ${c.p('scale')}, ${c.p('noise')}, ${c.in('distortion')}, ${c.p('seed')})` }),
  },
  {
    type: 'scratches', label: 'Brushed / Scratches', category: 'Procedural', varying: true, preview: true, inputs: [uvPin],
    params: [slider('scale', 'Density', 64, 4, 256, 1), slider('stretch', 'Stretch', 40, 1, 100, 1), slider('seed', 'Seed', 0, 0, 100, 1)], outputs: outs('float'),
    emit: c => ({ out: `brushed(${c.in('uv')}, ${c.p('scale')}, ${c.p('stretch')}, ${c.p('seed')})` }),
  },
  {
    type: 'gradient', label: 'Gradient', category: 'Procedural', varying: true, preview: true, inputs: [uvPin],
    params: [{ key: 'mode', label: 'Shape', kind: 'select', default: 'v', options: [['v', 'Vertical'], ['u', 'Horizontal'], ['r', 'Radial']] }], outputs: outs('float'),
    emit: c => {
      const u = c.let('vec2', c.in('uv'));
      const m = c.opt('mode');
      return { out: m === 'u' ? `fract(${u}.x)` : m === 'r' ? `clamp(1.0 - 2.0 * length(fract(${u}) - 0.5), 0.0, 1.0)` : `fract(${u}.y)` };
    },
  },

  // ------------------------------------------------------------------ Math
  binary('add', 'Add', 0, (a, b) => `(${a} + ${b})`),
  binary('subtract', 'Subtract', 0, (a, b) => `(${a} - ${b})`),
  binary('multiply', 'Multiply', 1, (a, b) => `(${a} * ${b})`),
  binary('divide', 'Divide', 1, (a, b) => `(${a} / (${b} + 1e-5))`),
  binary('power', 'Power', 2, (a, b, t) => `pow(max(${a}, ${t}(0.0)), ${b})`),
  binary('min', 'Minimum', 1, (a, b) => `min(${a}, ${b})`),
  binary('max', 'Maximum', 0, (a, b) => `max(${a}, ${b})`),
  {
    type: 'lerp', label: 'Lerp (Mix)', category: 'Math', params: [], outputs: outs('any'), hint: 'Blend A to B by Alpha',
    inputs: [anyPin('a', 'A', 0), anyPin('b', 'B', 1), num('t', 'Alpha', 0.5)],
    emit: c => ({ out: `mix(${c.in('a')}, ${c.in('b')}, clamp(${c.in('t')}, 0.0, 1.0))` }),
  },
  {
    type: 'oneMinus', label: 'One Minus (Invert)', category: 'Math', params: [], outputs: outs('any'), inputs: [anyPin('a', 'In', 0)],
    emit: c => ({ out: `(1.0 - ${c.in('a')})` }),
  },
  {
    type: 'clamp', label: 'Clamp', category: 'Math', outputs: outs('any'), inputs: [anyPin('a', 'In', 0)],
    params: [slider('min', 'Min', 0, -1, 1), slider('max', 'Max', 1, 0, 2)],
    emit: c => ({ out: `clamp(${c.in('a')}, ${c.p('min')}, ${c.p('max')})` }),
  },
  {
    type: 'remap', label: 'Remap Range', category: 'Math', outputs: outs('float'), inputs: [num('a', 'In', 0.5)],
    params: [slider('inMin', 'From min', 0, 0, 1), slider('inMax', 'From max', 1, 0, 1), slider('outMin', 'To min', 0, 0, 1), slider('outMax', 'To max', 1, 0, 1)],
    emit: c => ({ out: `remap(${c.in('a')}, ${c.p('inMin')}, ${c.p('inMax')}, ${c.p('outMin')}, ${c.p('outMax')})` }),
  },
  {
    type: 'smoothstep', label: 'Threshold (Smooth)', category: 'Math', outputs: outs('float'), inputs: [num('a', 'In', 0.5)],
    params: [slider('edge', 'Threshold', 0.5, 0, 1), slider('soft', 'Softness', 0.1, 0.001, 1, 0.001)],
    emit: c => ({ out: `smoothstep(${c.p('edge')} - ${c.p('soft')}, ${c.p('edge')} + ${c.p('soft')}, ${c.in('a')})` }),
  },

  // ------------------------------------------------------------------ Color
  {
    type: 'ramp', label: 'Color Ramp', category: 'Color', outputs: outs('vec3'), preview: true, hint: 'Maps 0–1 to three colors',
    inputs: [num('a', 'In', 0.5)],
    params: [colorParam('c0', 'Start', '#1b1b1b'), colorParam('c1', 'Middle', '#8a5a33'), colorParam('c2', 'End', '#e8d3ae'), slider('mid', 'Middle at', 0.5, 0.01, 0.99)],
    emit: c => ({ out: `ramp3(${c.in('a')}, ${c.p('c0')}, ${c.p('c1')}, ${c.p('c2')}, ${c.p('mid')})` }),
  },
  {
    type: 'hsv', label: 'Hue / Saturation', category: 'Color', outputs: outs('vec3'), preview: true,
    inputs: [{ key: 'color', label: 'Color', type: 'vec3', default: '#808080' }],
    params: [slider('hue', 'Hue shift', 0, -0.5, 0.5), slider('sat', 'Saturation', 1, 0, 2), slider('val', 'Brightness', 1, 0, 3)],
    emit: c => ({ out: `hsvAdjust(${c.in('color')}, ${c.p('hue')}, ${c.p('sat')}, ${c.p('val')})` }),
  },
  {
    type: 'contrast', label: 'Contrast', category: 'Color', outputs: outs('any'), inputs: [anyPin('a', 'In', 0.5)],
    params: [slider('contrast', 'Contrast', 1.5, 0, 5), slider('pivot', 'Pivot', 0.5, 0, 1)],
    emit: c => ({ out: `clamp((${c.in('a')} - ${c.p('pivot')}) * ${c.p('contrast')} + ${c.p('pivot')}, 0.0, 1.0)` }),
  },
  {
    type: 'separate', label: 'Separate RGB', category: 'Color', params: [],
    inputs: [{ key: 'color', label: 'Color', type: 'vec3', default: '#808080' }],
    outputs: [{ key: 'r', label: 'R', type: 'float' }, { key: 'g', label: 'G', type: 'float' }, { key: 'b', label: 'B', type: 'float' }],
    emit: c => { const v = c.let('vec3', c.in('color')); return { r: `${v}.r`, g: `${v}.g`, b: `${v}.b` }; },
  },
  {
    type: 'combine', label: 'Combine RGB', category: 'Color', params: [], outputs: outs('vec3'),
    inputs: [num('r', 'R', 0), num('g', 'G', 0), num('b', 'B', 0)],
    emit: c => ({ out: `vec3(${c.in('r')}, ${c.in('g')}, ${c.in('b')})` }),
  },

  // ------------------------------------------------------------------ Normal
  {
    type: 'bump', label: 'Height to Normal', category: 'Normal', preview: true, varying: true, hint: 'Turns any grayscale pattern into surface relief',
    inputs: [num('height', 'Height', 0)], params: [slider('strength', 'Strength', 1, 0, 10, 0.05)],
    outputs: outs('vec3', 'Normal'),
    emit: c => {
      const e = '0.0009765625'; // 1/1024
      const l = c.inAt('height', `${c.uv} - vec2(${e}, 0.0)`), r = c.inAt('height', `${c.uv} + vec2(${e}, 0.0)`);
      const d = c.inAt('height', `${c.uv} - vec2(0.0, ${e})`), u = c.inAt('height', `${c.uv} + vec2(0.0, ${e})`);
      const s = c.p('strength');
      return { out: `normalize(vec3((${l} - ${r}) * ${s} * 10.0, (${d} - ${u}) * ${s} * 10.0, 1.0))` };
    },
  },
  {
    type: 'normalMap', label: 'Normal Map', category: 'Normal', preview: true, hint: 'Decodes a normal map texture (set the texture to Data)',
    inputs: [{ key: 'color', label: 'Map', type: 'vec3', default: '#bcbcff' }],
    params: [slider('strength', 'Strength', 1, 0, 3), { key: 'flip', label: 'DirectX (flip green)', kind: 'toggle', default: false }],
    outputs: outs('vec3', 'Normal'),
    emit: c => ({ out: `decodeNormal(${c.in('color')}, ${c.p('strength')}, ${c.opt('flip') ? '-1.0' : '1.0'})` }),
  },
  {
    type: 'blendNormals', label: 'Blend Normals', category: 'Normal', preview: true, params: [],
    inputs: [{ key: 'a', label: 'Base', type: 'vec3' }, { key: 'b', label: 'Detail', type: 'vec3' }],
    outputs: outs('vec3', 'Normal'),
    emit: c => ({ out: `blendNormals(${c.in('a')}, ${c.in('b')})` }),
  },
];

export const NODE_DEFS: ReadonlyMap<string, NodeDef> = new Map(DEFS.map(d => [d.type, d]));
export const NODE_LIST: readonly NodeDef[] = DEFS;

/** Nodes whose output is a tangent-space normal in -1..1. */
export const NORMAL_TYPES = new Set(['bump', 'normalMap', 'blendNormals']);

export function defaultParams(def: NodeDef): Record<string, ParamValue> {
  const out: Record<string, ParamValue> = {};
  for (const p of def.params) out[p.key] = p.default;
  for (const i of def.inputs) if (i.default !== undefined) out[i.key] = i.default;
  return out;
}
