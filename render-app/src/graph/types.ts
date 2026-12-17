/** Serializable material graph model + pure editing helpers (no three.js, no DOM). */

export type PinType = 'float' | 'vec2' | 'vec3' | 'any';
export type ParamValue = number | string | boolean;

export interface GraphNode {
  id: string;
  type: string;
  x: number;
  y: number;
  /** Values of node parameters AND of input pins that have nothing connected. */
  params: Record<string, ParamValue>;
}

export interface GraphLink {
  from: string; // source node id
  out: string;  // source output pin
  to: string;   // target node id
  in: string;   // target input pin
}

export interface MaterialGraph {
  version: 1;
  /** Edge length of the baked maps, in pixels. */
  resolution: number;
  nodes: GraphNode[];
  links: GraphLink[];
}

export const OUTPUT_TYPE = 'output';

export function cloneGraph(g: MaterialGraph): MaterialGraph {
  return JSON.parse(JSON.stringify(g));
}

export function nextId(g: MaterialGraph): string {
  let max = 0;
  for (const n of g.nodes) {
    const v = parseInt(n.id.slice(1), 10);
    if (v > max) max = v;
  }
  return `n${max + 1}`;
}

export function findNode(g: MaterialGraph, id: string): GraphNode | undefined {
  return g.nodes.find(n => n.id === id);
}

export function inputLink(g: MaterialGraph, nodeId: string, pin: string): GraphLink | undefined {
  return g.links.find(l => l.to === nodeId && l.in === pin);
}

/** True if `target` can be reached by walking upstream from `start`. */
export function isUpstream(g: MaterialGraph, start: string, target: string): boolean {
  const seen = new Set<string>();
  const stack = [start];
  while (stack.length) {
    const id = stack.pop()!;
    if (id === target) return true;
    if (seen.has(id)) continue;
    seen.add(id);
    for (const l of g.links) if (l.to === id) stack.push(l.from);
  }
  return false;
}

/** Connects two pins. An input holds one link, so an existing one is replaced. Refuses cycles. */
export function connect(g: MaterialGraph, link: GraphLink): boolean {
  if (!findNode(g, link.from) || !findNode(g, link.to)) return false;
  if (isUpstream(g, link.from, link.to)) return false;
  g.links = g.links.filter(l => !(l.to === link.to && l.in === link.in));
  g.links.push({ ...link });
  return true;
}

/** Removes nodes and their links. The output node can't be removed. */
export function removeNodes(g: MaterialGraph, ids: Iterable<string>): void {
  const set = new Set(ids);
  for (const n of g.nodes) if (n.type === OUTPUT_TYPE) set.delete(n.id);
  g.nodes = g.nodes.filter(n => !set.has(n.id));
  g.links = g.links.filter(l => !set.has(l.from) && !set.has(l.to));
}

/** Copies nodes (and the links between them) with new ids. Returns the new ids. */
export function pasteNodes(g: MaterialGraph, nodes: GraphNode[], links: GraphLink[], dx: number, dy: number): string[] {
  const map = new Map<string, string>();
  for (const n of nodes) {
    if (n.type === OUTPUT_TYPE) continue;
    const id = nextId(g);
    map.set(n.id, id);
    g.nodes.push({ ...n, id, x: n.x + dx, y: n.y + dy, params: { ...n.params } });
  }
  for (const l of links) {
    const from = map.get(l.from), to = map.get(l.to);
    if (from && to) g.links.push({ ...l, from, to });
  }
  return [...map.values()];
}
