import { MaterialGraph, GraphLink, GraphNode, ParamValue } from './types';
import { NODE_DEFS, defaultParams } from './nodes';
import type { MaterialTextureState } from '../types/settings';

type NodeSpec = [id: string, type: string, x: number, y: number, params?: Record<string, ParamValue>];
/** "n2.out > n1.baseColor" */
type LinkSpec = string;

/** Height of a node in the editor, matching the row sizes in styles.css. */
export function nodeHeight(type: string): number {
  const d = NODE_DEFS.get(type)!;
  const rows = d.outputs.length + d.inputs.length + d.params.filter(p => !p.advanced).length;
  return 42 + rows * 24 + (d.preview ? 104 : 0) + (d.params.some(p => p.advanced) ? 29 : 0);
}

/** Moves nodes down until none overlap. */
function tidy(nodes: GraphNode[]): void {
  const placed: GraphNode[] = [];
  for (const n of [...nodes].sort((a, b) => a.y - b.y)) {
    for (const p of [...placed].sort((a, b) => a.y - b.y)) {
      if (Math.abs(p.x - n.x) < 240 && n.y < p.y + nodeHeight(p.type) + 20 && n.y + nodeHeight(n.type) > p.y) {
        n.y = p.y + nodeHeight(p.type) + 20;
      }
    }
    placed.push(n);
  }
}

export function buildGraph(nodes: NodeSpec[], links: LinkSpec[], resolution = 1024): MaterialGraph {
  const graph: MaterialGraph = {
    version: 1,
    resolution,
    nodes: nodes.map(([id, type, x, y, params]): GraphNode => {
      const def = NODE_DEFS.get(type);
      if (!def) throw new Error(`Unknown node type "${type}"`);
      return { id, type, x, y, params: { ...defaultParams(def), ...params } };
    }),
    links: links.map((s): GraphLink => {
      const [a, b] = s.split('>').map(v => v.trim().split('.'));
      return { from: a[0], out: a[1], to: b[0], in: b[1] };
    }),
  };
  tidy(graph.nodes);
  return graph;
}

const OUT_X = 780;

export const PRESETS: { id: string; label: string; make: () => MaterialGraph }[] = [
  { id: 'plastic', label: 'Plastic', make: () => buildGraph([['n1', 'output', OUT_X, 60, { baseColor: '#c8352b', roughness: 0.3 }]], []) },
  {
    id: 'gold', label: 'Polished Gold', make: () => buildGraph([
      ['n1', 'output', OUT_X, 60, { baseColor: '#ffd073', metallic: 1 }],
      ['n2', 'noise', 220, 120, { scale: 5, detail: 6 }],
      ['n3', 'remap', 480, 140, { outMin: 0.08, outMax: 0.28 }],
    ], ['n2.out > n3.a', 'n3.out > n1.roughness']),
  },
  {
    id: 'brushed', label: 'Brushed Metal', make: () => buildGraph([
      ['n1', 'output', OUT_X, 60, { baseColor: '#c9ccd1', metallic: 1 }],
      ['n2', 'scratches', 180, 120, { scale: 256, stretch: 60 }],
      ['n3', 'remap', 480, 60, { outMin: 0.22, outMax: 0.48 }],
      ['n4', 'bump', 480, 300, { strength: 0.05 }],
    ], ['n2.out > n3.a', 'n3.out > n1.roughness', 'n2.out > n4.height', 'n4.out > n1.normal'], 2048),
  },
  {
    id: 'carpaint', label: 'Car Paint', make: () => buildGraph([
      ['n1', 'output', OUT_X, 60, { metallic: 0.6, roughness: 0.38, coat: 1, coatRoughness: 0.02 }],
      ['n2', 'voronoi', 160, 80, { scale: 160 }],
      ['n3', 'ramp', 460, 60, { c0: '#0b2a6b', c1: '#1246a8', c2: '#3f8cff', mid: 0.7 }],
    ], ['n2.cell > n3.a', 'n3.out > n1.baseColor'], 2048),
  },
  {
    id: 'rust', label: 'Rusty Painted Metal', make: () => buildGraph([
      ['n1', 'output', OUT_X + 160, 60],
      ['n2', 'noise', 60, 60, { scale: 4, detail: 8, rough: 0.6 }],
      ['n3', 'smoothstep', 320, 60, { edge: 0.54, soft: 0.04 }],
      ['n4', 'color', 320, 260, { color: '#2f6f73' }],
      ['n5', 'noise', 60, 360, { scale: 16, detail: 6, seed: 7 }],
      ['n6', 'ramp', 320, 400, { c0: '#3a1608', c1: '#8a3d14', c2: '#c4702c' }],
      ['n7', 'lerp', 620, 60],
      ['n8', 'lerp', 620, 240, { a: 0.35, b: 0.92 }],
      ['n9', 'bump', 620, 420, { strength: 0.8 }],
    ], ['n2.out > n3.a', 'n4.out > n7.a', 'n5.out > n6.a', 'n6.out > n7.b', 'n3.out > n7.t', 'n7.out > n1.baseColor',
      'n3.out > n8.t', 'n8.out > n1.roughness', 'n3.out > n9.height', 'n9.out > n1.normal'], 2048),
  },
  { id: 'glass', label: 'Clear Glass', make: () => buildGraph([['n1', 'output', OUT_X, 60, { baseColor: '#ffffff', roughness: 0, transmission: 1, ior: 1.5 }]], []) },
  {
    id: 'frosted', label: 'Frosted Tinted Glass', make: () => buildGraph([
      ['n1', 'output', OUT_X, 60, { baseColor: '#ffffff', transmission: 1, ior: 1.45, glassColor: '#4fc3a1', glassDepth: 0.8 }],
      ['n2', 'noise', 220, 120, { scale: 12, detail: 6 }],
      ['n3', 'remap', 480, 120, { outMin: 0.15, outMax: 0.45 }],
    ], ['n2.out > n3.a', 'n3.out > n1.roughness']),
  },
  {
    id: 'marble', label: 'Marble', make: () => buildGraph([
      ['n1', 'output', OUT_X, 60, { roughness: 0.15, coat: 0.5 }],
      ['n2', 'stripes', 120, 80, { scale: 3, noise: 3, distortion: 1.1 }],
      ['n3', 'power', 360, 80, { b: 0.35 }],
      ['n4', 'ramp', 540, 60, { c0: '#3f454d', c1: '#d5d4d0', c2: '#f5f3ef', mid: 0.55 }],
    ], ['n2.out > n3.a', 'n3.out > n4.a', 'n4.out > n1.baseColor'], 2048),
  },
  {
    id: 'wood', label: 'Varnished Wood', make: () => buildGraph([
      ['n1', 'output', OUT_X, 60, { roughness: 0.5, coat: 0.6, coatRoughness: 0.15 }],
      ['n2', 'stripes', 80, 60, { scale: 9, noise: 2, distortion: 0.55 }],
      ['n3', 'scratches', 80, 300, { scale: 96, stretch: 30 }],
      ['n5', 'lerp', 320, 160, { t: 0.35 }],
      ['n4', 'ramp', 520, 60, { c0: '#3b1f0e', c1: '#7a4522', c2: '#b87a45' }],
      ['n6', 'bump', 520, 340, { strength: 0.12 }],
    ], ['n2.out > n5.a', 'n3.out > n5.b', 'n5.out > n4.a', 'n4.out > n1.baseColor', 'n5.out > n6.height', 'n6.out > n1.normal'], 2048),
  },
  {
    id: 'brick', label: 'Brick Wall', make: () => buildGraph([
      ['n1', 'output', OUT_X + 160, 60, { roughness: 0.9 }],
      ['n2', 'brick', 60, 60, { cols: 4, rows: 8, mortar: 0.06, bevel: 0.05 }],
      ['n3', 'ramp', 340, 60, { c0: '#6e2c1d', c1: '#93432d', c2: '#b4674b' }],
      ['n4', 'lerp', 640, 60, { a: 0.5 }],
      ['n5', 'color', 340, 320, { color: '#9a958c' }],
      ['n6', 'noise', 60, 400, { scale: 24, detail: 5 }],
      ['n7', 'multiply', 340, 460],
      ['n8', 'bump', 640, 400, { strength: 1.2 }],
    ], ['n2.id > n3.a', 'n5.out > n4.a', 'n3.out > n4.b', 'n2.mask > n4.t', 'n4.out > n1.baseColor',
      'n2.mask > n7.a', 'n6.out > n7.b', 'n7.out > n8.height', 'n8.out > n1.normal'], 2048),
  },
  {
    id: 'fabric', label: 'Velvet Fabric', make: () => buildGraph([
      ['n1', 'output', OUT_X, 60, { baseColor: '#3d1230', roughness: 0.95, sheen: 1, sheenColor: '#d86fa8', sheenRoughness: 0.35 }],
      ['n2', 'noise', 220, 140, { scale: 48, detail: 4 }],
      ['n3', 'bump', 480, 160, { strength: 0.2 }],
    ], ['n2.out > n3.height', 'n3.out > n1.normal']),
  },
  { id: 'neon', label: 'Glowing Neon', make: () => buildGraph([['n1', 'output', OUT_X, 60, { baseColor: '#101010', emissive: '#22d3ff', emissiveStrength: 8 }]], []) },
];

/** Starting graph for a material: its assigned and imported textures, already wired to the output. */
export function graphFromState(
  state: MaterialTextureState,
  nativeSlots: string[],
  base: { color: string; roughness: number; metalness: number },
): MaterialGraph {
  const nodes: NodeSpec[] = [['n1', 'output', OUT_X, 40, {
    baseColor: base.color, roughness: base.roughness, metallic: base.metalness,
    blendMode: state.alphaMode, cutoff: state.alphaCutoff, emissiveStrength: state.emissiveIntensity,
  }]];
  const links: LinkSpec[] = [];
  let next = 2, y = 40;
  const id = () => `n${next++}`;

  let uvId = '';
  if (state.repeat.some(v => v !== 1) || state.offset.some(v => v !== 0) || state.rotation) {
    uvId = id();
    nodes.push([uvId, 'uv', -160, 40, {
      tileX: state.repeat[0], tileY: state.repeat[1], offX: state.offset[0], offY: state.offset[1],
      rot: (state.rotation * 180) / Math.PI,
    }]);
  }
  /** Texture for a slot (assigned file first, else the FBX one), or null if there is none. */
  const tex = (slot: keyof MaterialTextureState['slots'], native: string, srgb: boolean): string | null => {
    const ref = state.slots[slot];
    if (!ref && !nativeSlots.includes(native)) return null;
    const t = id();
    nodes.push(ref
      ? [t, 'texture', 120, y, { file: ref.fileId, space: srgb ? 'srgb' : 'linear' }]
      : [t, 'modelTexture', 120, y, { slot: native }]);
    if (uvId) links.push(`${uvId}.out > ${t}.uv`);
    y += 270;
    if (ref?.invert) {
      const inv = id();
      nodes.push([inv, 'oneMinus', 400, y - 270]);
      links.push(`${t}.rgb > ${inv}.a`);
      return `${inv}.out`;
    }
    return `${t}.rgb`;
  };

  const color = tex('baseColor', 'map', true);
  if (color) links.push(`${color} > n1.baseColor`);

  if (state.packedORM) {
    const t = id();
    nodes.push([t, 'texture', 120, y, { file: state.packedORM.fileId, space: 'linear' }]);
    if (uvId) links.push(`${uvId}.out > ${t}.uv`);
    links.push(`${t}.r > n1.ao`, `${t}.g > n1.roughness`, `${t}.b > n1.metallic`);
    y += 270;
  } else {
    // three.js reads roughness from G, metalness from B and AO from R of their maps
    const chan = (pin: string | null, c: string) => pin?.replace(/\.rgb$/, `.${c}`) ?? null;
    const rough = chan(tex('roughness', 'roughnessMap', false), 'g');
    if (rough) links.push(`${rough} > n1.roughness`);
    const metal = chan(tex('metalness', 'metalnessMap', false), 'b');
    if (metal) links.push(`${metal} > n1.metallic`);
    const ao = chan(tex('ao', 'aoMap', false), 'r');
    if (ao) links.push(`${ao} > n1.ao`);
  }

  const normal = tex('normal', 'normalMap', false);
  const height = normal ? null : tex('height', 'bumpMap', false);
  if (normal) {
    const n = id();
    nodes.push([n, 'normalMap', 460, y - 270, { strength: Math.abs(state.normalScale), flip: state.flipNormalY }]);
    links.push(`${normal} > ${n}.color`, `${n}.out > n1.normal`);
  } else if (height) {
    const n = id();
    nodes.push([n, 'bump', 460, y - 270, { strength: Math.min(10, state.bumpScale * 10) }]);
    links.push(`${height} > ${n}.height`, `${n}.out > n1.normal`);
  }

  const emissive = tex('emissive', 'emissiveMap', true);
  if (emissive) links.push(`${emissive} > n1.emissive`);
  const opacity = tex('opacity', 'alphaMap', false);
  if (opacity) links.push(`${opacity} > n1.opacity`);

  return buildGraph(nodes, links, 2048);
}
