import * as THREE from 'three';
import { MaterialTextureState } from '../types/settings';
import { graphBaker, NativeTextures } from './GraphBaker';
import { outputNode, hexToLinear } from './compiler';

export type AlphaMode = MaterialTextureState['alphaMode'];

export function usesGraph(state: MaterialTextureState | undefined): boolean {
  return !!state?.graph && state.graphEnabled !== false;
}

/** Alpha handling comes from the graph's output node when a graph drives the material. */
export function effectiveAlpha(state: MaterialTextureState): { mode: AlphaMode; cutoff: number } {
  if (!usesGraph(state)) return { mode: state.alphaMode, cutoff: state.alphaCutoff };
  const p = outputNode(state.graph!).params;
  return { mode: (p.blendMode as AlphaMode) ?? 'opaque', cutoff: Number(p.cutoff ?? 0.5) };
}

/** Values a graph overwrites; restored when the graph is switched off or removed. */
interface BaseValues {
  color: THREE.Color;
  emissive: THREE.Color;
  opacity: number;
  clearcoat: number;
  clearcoatRoughness: number;
  transmission: number;
  thickness: number;
  ior: number;
  specularIntensity: number;
  sheen: number;
  sheenColor: THREE.Color;
  sheenRoughness: number;
  attenuationColor: THREE.Color;
  attenuationDistance: number;
}

function saveBase(m: THREE.MeshPhysicalMaterial): void {
  if (m.userData.graphBase) return;
  const base: BaseValues = {
    color: m.color.clone(), emissive: m.emissive.clone(), opacity: m.opacity,
    clearcoat: m.clearcoat, clearcoatRoughness: m.clearcoatRoughness,
    transmission: m.transmission, thickness: m.thickness, ior: m.ior, specularIntensity: m.specularIntensity,
    sheen: m.sheen, sheenColor: m.sheenColor.clone(), sheenRoughness: m.sheenRoughness,
    attenuationColor: m.attenuationColor.clone(), attenuationDistance: m.attenuationDistance,
  };
  m.userData.graphBase = base;
}

export function restoreBase(m: THREE.MeshStandardMaterial): void {
  const base = m.userData.graphBase as BaseValues | undefined;
  if (!base || !(m instanceof THREE.MeshPhysicalMaterial)) return;
  for (const [k, v] of Object.entries(base)) {
    if (v instanceof THREE.Color) ((m as any)[k] as THREE.Color).copy(v);
    else (m as any)[k] = v;
  }
  m.clearcoatMap = m.clearcoatRoughnessMap = m.transmissionMap = null;
  delete m.userData.graphBase;
}

// Only the latest request per material may write to it; older ones finish loading and stop
const tokens = new WeakMap<THREE.Material, number>();

/** Bakes a graph and binds the result. Everything lands on standard PBR properties. */
export async function applyGraph(
  m: THREE.MeshPhysicalMaterial,
  state: MaterialTextureState,
  native: NativeTextures,
  maxSize: number | 'original',
): Promise<void> {
  const graph = state.graph!;
  const token = (tokens.get(m) ?? 0) + 1;
  tokens.set(m, token);

  const final = maxSize === 'original';
  const size = final ? graph.resolution : Math.min(graph.resolution, maxSize);
  const r = await graphBaker.bake(`${m.name}|${final ? 'final' : 'view'}`, graph, size, native, maxSize, () => tokens.get(m) !== token);
  if (!r) return;

  saveBase(m);
  const p = outputNode(graph).params;
  const val = (pin: string, def = 0) => r.values[pin]?.[0] ?? def;
  const varies = (...pins: string[]) => pins.some(x => r.varying.has(x));
  const setColor = (c: THREE.Color, pin: string, map: boolean) => {
    const v = r.values[pin];
    if (map || !v) c.setRGB(1, 1, 1);
    else c.setRGB(Math.max(0, v[0]), Math.max(0, v[1]), Math.max(0, v[2]));
  };

  // Base color + opacity (opacity travels in the map's alpha channel)
  m.map = r.maps.color ?? null;
  setColor(m.color, 'baseColor', !!m.map);
  m.opacity = m.map ? 1 : THREE.MathUtils.clamp(val('opacity', 1), 0, 1);
  m.alphaMap = null;

  // Packed AO / roughness / metalness: pins that are constant keep their scalar instead
  const orm = r.maps.orm ?? null;
  m.aoMap = varies('ao') ? orm : null;
  m.aoMapIntensity = 1;
  m.roughnessMap = varies('roughness') ? orm : null;
  m.roughness = m.roughnessMap ? 1 : val('roughness', 0.5);
  m.metalnessMap = varies('metallic') ? orm : null;
  m.metalness = m.metalnessMap ? 1 : val('metallic');

  m.normalMap = r.maps.normal ?? null;
  m.normalScale.set(1, 1);
  m.bumpMap = null;

  m.emissiveMap = r.maps.emissive ?? null;
  setColor(m.emissive, 'emissive', !!m.emissiveMap);
  m.emissiveIntensity = Number(p.emissiveStrength ?? 1);

  const coat = r.maps.coat ?? null;
  m.clearcoatMap = varies('coat') ? coat : null;
  m.clearcoat = m.clearcoatMap ? 1 : val('coat');
  m.clearcoatRoughnessMap = varies('coatRoughness') ? coat : null;
  m.clearcoatRoughness = m.clearcoatRoughnessMap ? 1 : val('coatRoughness', 0.05);

  m.transmissionMap = r.maps.transmission ?? null;
  m.transmission = m.transmissionMap ? 1 : val('transmission');
  m.ior = Number(p.ior ?? 1.5);
  const depth = Number(p.glassDepth ?? 0);
  m.thickness = p.thinWalled ? 0 : 0.5;
  m.attenuationDistance = !p.thinWalled && depth > 0 ? depth : Infinity;
  m.attenuationColor.setRGB(...hexToLinear(String(p.glassColor ?? '#ffffff')));

  m.specularIntensity = Number(p.specular ?? 1);
  m.sheen = Number(p.sheen ?? 0);
  m.sheenColor.setRGB(...hexToLinear(String(p.sheenColor ?? '#ffffff')));
  m.sheenRoughness = Number(p.sheenRoughness ?? 0.5);
}
