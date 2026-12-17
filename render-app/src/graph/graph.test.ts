import { describe, it, expect } from 'vitest';
import { connect, removeNodes, pasteNodes, isUpstream, cloneGraph } from './types';
import { BAKE_GROUPS, BakeGroup, compileConstants, compileGroup, compilePreview, convert, hexToLinear, pinVaries } from './compiler';
import { NODE_LIST, NODE_DEFS } from './nodes';
import { PRESETS, buildGraph, graphFromState, nodeHeight } from './presets';
import { createDefaultMaterialState } from '../types/settings';

const chain = () => buildGraph([
  ['n1', 'output', 0, 0], ['n2', 'noise', 0, 0], ['n3', 'color', 0, 0], ['n4', 'multiply', 0, 0],
], ['n2.out > n4.b', 'n3.out > n4.a', 'n4.out > n1.baseColor']);

describe('graph editing', () => {
  it('replaces the existing link on an input', () => {
    const g = chain();
    expect(connect(g, { from: 'n3', out: 'out', to: 'n1', in: 'baseColor' })).toBe(true);
    expect(g.links.filter(l => l.to === 'n1')).toEqual([{ from: 'n3', out: 'out', to: 'n1', in: 'baseColor' }]);
  });

  it('refuses cycles, including self-links', () => {
    const g = buildGraph([['n1', 'output', 0, 0], ['n2', 'add', 0, 0], ['n3', 'add', 0, 0]], ['n2.out > n3.a']);
    expect(connect(g, { from: 'n3', out: 'out', to: 'n2', in: 'a' })).toBe(false);
    expect(connect(g, { from: 'n2', out: 'out', to: 'n2', in: 'a' })).toBe(false);
    expect(g.links).toHaveLength(1);
    expect(isUpstream(g, 'n3', 'n2')).toBe(true);
  });

  it('removes nodes with their links but never the output', () => {
    const g = chain();
    removeNodes(g, ['n1', 'n4']);
    expect(g.nodes.map(n => n.id)).toEqual(['n1', 'n2', 'n3']);
    expect(g.links).toHaveLength(0);
  });

  it('pastes with fresh ids and keeps inner links only', () => {
    const g = chain();
    const src = cloneGraph(g);
    const ids = pasteNodes(g, src.nodes.filter(n => n.id !== 'n3'), src.links, 10, 10);
    expect(ids).toEqual(['n5', 'n6']); // output is not duplicated
    expect(g.links).toContainEqual({ from: 'n5', out: 'out', to: 'n6', in: 'b' });
    expect(g.links.some(l => l.from === 'n3' && l.to === 'n6')).toBe(false);
  });
});

describe('compiler', () => {
  it('converts between pin types', () => {
    expect(convert('x', 'float', 'vec3')).toBe('vec3(x)');
    expect(convert('c', 'vec3', 'float')).toContain('dot(c');
    expect(convert('x', 'float', 'float')).toBe('x');
  });

  it('decodes colors from sRGB to linear', () => {
    expect(hexToLinear('#ffffff')).toEqual([1, 1, 1]);
    expect(hexToLinear('#808080')[0]).toBeCloseTo(0.2159, 3);
  });

  it('widens "any" math to the widest input (value * color = color)', () => {
    const f = compileGroup(chain(), 'color').fragment;
    expect(f).toMatch(/vec3 t\d+ = \(t\d+ \* vec3\(t\d+\)\);/);
  });

  it('evaluates a shared node once', () => {
    const g = buildGraph([['n1', 'output', 0, 0], ['n2', 'noise', 0, 0]], ['n2.out > n1.roughness', 'n2.out > n1.metallic']);
    const main = compileGroup(g, 'orm').fragment.split('void main()')[1];
    expect(main.match(/fbm\(/g)).toHaveLength(1);
  });

  it('evaluates the height input at four neighbouring UVs', () => {
    const g = buildGraph([['n1', 'output', 0, 0], ['n2', 'noise', 0, 0], ['n3', 'bump', 0, 0]], ['n2.out > n3.height', 'n3.out > n1.normal']);
    const main = compileGroup(g, 'normal').fragment.split('void main()')[1];
    expect(main.match(/fbm\(/g)).toHaveLength(4);
  });

  it('keeps the shader source identical when only a slider value changes', () => {
    const a = chain(), b = chain();
    b.nodes[1].params.scale = 20;
    b.nodes[2].params.color = '#00ff00';
    expect(compileGroup(a, 'color').fragment).toBe(compileGroup(b, 'color').fragment);
    expect(compileGroup(b, 'color').uniforms.u_n2_scale).toBe(20);
  });

  it('bakes a texture only for pins that vary over the surface', () => {
    const g = chain();
    connect(g, { from: 'n3', out: 'out', to: 'n1', in: 'emissive' });
    expect(pinVaries(g, 'n1', 'baseColor')).toBe(true);
    expect(pinVaries(g, 'n1', 'emissive')).toBe(false); // plain Color node
    expect(pinVaries(g, 'n1', 'roughness')).toBe(false); // not connected
    expect(compileConstants(g, ['emissive']).fragment).toContain('gl_FragCoord.x');
  });
});

describe('node library and presets', () => {
  it.each(NODE_LIST.filter(d => d.outputs.length).map(d => [d.type]))('%s emits every declared output', type => {
    const g = buildGraph([['n1', 'output', 0, 0], ['n2', type, 0, 0]], []);
    const f = compilePreview(g, 'n2').fragment;
    expect(f).not.toContain('undefined');
  });

  it.each(PRESETS.map(p => [p.id, p]))('preset %s is valid and compiles', (_id, p) => {
    const g = p.make();
    const ids = new Set(g.nodes.map(n => n.id));
    expect(ids.size).toBe(g.nodes.length);
    for (const l of g.links) {
      const from = NODE_DEFS.get(g.nodes.find(n => n.id === l.from)!.type)!;
      const to = NODE_DEFS.get(g.nodes.find(n => n.id === l.to)!.type)!;
      expect(from.outputs.some(o => o.key === l.out), `${l.from}.${l.out}`).toBe(true);
      expect(to.inputs.some(i => i.key === l.in), `${l.to}.${l.in}`).toBe(true);
    }
    for (const a of g.nodes) for (const b of g.nodes) {
      if (a.id >= b.id) continue;
      const apart = Math.abs(a.x - b.x) >= 224 || a.y + nodeHeight(a.type) <= b.y || b.y + nodeHeight(b.type) <= a.y;
      expect(apart, `${a.id} overlaps ${b.id}`).toBe(true);
    }
    for (const group of Object.keys(BAKE_GROUPS) as BakeGroup[]) {
      expect(compileGroup(g, group).fragment).not.toContain('undefined');
    }
  });
});

describe('graphFromState', () => {
  const ref = (fileId: string) => ({ fileId, fileName: fileId, width: 1, height: 1, invert: false, uvSet: 0 as const });
  const base = { color: '#808080', roughness: 0.4, metalness: 0.1 };

  it('wires assigned textures, reading the same channels as three.js', () => {
    const s = createDefaultMaterialState();
    s.slots.baseColor = ref('a.png');
    s.slots.roughness = ref('r.png');
    s.slots.normal = ref('n.png');
    s.flipNormalY = true;
    const g = graphFromState(s, [], base);
    expect(g.links.find(l => l.in === 'baseColor')?.out).toBe('rgb');
    expect(g.links.find(l => l.in === 'roughness')?.out).toBe('g');
    expect(g.nodes.find(n => n.type === 'normalMap')?.params.flip).toBe(true);
  });

  it('splits a packed ORM map and falls back to FBX textures', () => {
    const s = createDefaultMaterialState();
    s.packedORM = ref('orm.png');
    s.repeat = [2, 2];
    const g = graphFromState(s, ['map'], base);
    expect(g.links.filter(l => ['ao', 'roughness', 'metallic'].includes(l.in)).map(l => l.out)).toEqual(['r', 'g', 'b']);
    expect(g.nodes.some(n => n.type === 'modelTexture' && n.params.slot === 'map')).toBe(true);
    expect(g.nodes.find(n => n.type === 'uv')?.params.tileX).toBe(2);
  });
});
