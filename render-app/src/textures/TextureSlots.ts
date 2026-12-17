import * as THREE from 'three';
import { MaterialTextureState, SlotName, TextureRef } from '../types/settings';
import { textureLibrary } from './TextureLibrary';
import { appState } from '../app/state';
import { applyGraph, effectiveAlpha, restoreBase, usesGraph } from '../graph/applyGraph';

export const SLOT_COLOR_SPACES: Record<SlotName, THREE.ColorSpace> = {
  baseColor: THREE.SRGBColorSpace,
  emissive: THREE.SRGBColorSpace,
  normal: THREE.NoColorSpace,
  roughness: THREE.NoColorSpace,
  metalness: THREE.NoColorSpace,
  ao: THREE.NoColorSpace,
  opacity: THREE.NoColorSpace,
  height: THREE.NoColorSpace,
};

const WRAP_MODES: Record<'repeat' | 'mirror' | 'clamp', THREE.Wrapping> = {
  repeat: THREE.RepeatWrapping,
  mirror: THREE.MirroredRepeatWrapping,
  clamp: THREE.ClampToEdgeWrapping,
};

/**
 * Maps that came from the FBX file itself (resolved through the LoadingManager).
 * They are kept on material.userData so an empty slot falls back to them instead of
 * wiping them: previously any material without a classified slot lost its FBX textures.
 */
export interface NativeMaps {
  map?: THREE.Texture | null;
  normalMap?: THREE.Texture | null;
  roughnessMap?: THREE.Texture | null;
  metalnessMap?: THREE.Texture | null;
  aoMap?: THREE.Texture | null;
  emissiveMap?: THREE.Texture | null;
  alphaMap?: THREE.Texture | null;
  bumpMap?: THREE.Texture | null;
}

export function captureNativeMaps(material: THREE.MeshStandardMaterial): void {
  if (material.userData.nativeMaps) return;
  const native: NativeMaps = {
    map: material.map,
    normalMap: material.normalMap,
    roughnessMap: material.roughnessMap,
    metalnessMap: material.metalnessMap,
    aoMap: material.aoMap,
    emissiveMap: material.emissiveMap,
    alphaMap: material.alphaMap,
    bumpMap: material.bumpMap,
  };
  material.userData.nativeMaps = native;
}

function getNative(material: THREE.MeshStandardMaterial): NativeMaps {
  return (material.userData.nativeMaps as NativeMaps | undefined) ?? {};
}

/** Things that change the compiled shader program. Only these require material.needsUpdate. */
function shaderSignature(m: THREE.MeshStandardMaterial): string {
  return [
    !!m.map, !!m.normalMap, !!m.roughnessMap, !!m.metalnessMap, !!m.aoMap,
    !!m.emissiveMap, !!m.alphaMap, !!m.bumpMap, m.aoMap?.channel ?? 0,
    m.transparent, m.alphaTest > 0, m.depthWrite,
    ...(m instanceof THREE.MeshPhysicalMaterial
      ? [!!m.clearcoatMap, !!m.clearcoatRoughnessMap, !!m.transmissionMap, m.clearcoat > 0, m.transmission > 0, m.sheen > 0]
      : []),
  ].join('|');
}

async function loadRef(
  ref: TextureRef | undefined,
  colorSpace: THREE.ColorSpace,
  maxSize: number | 'original',
  materialName: string,
): Promise<THREE.Texture | null> {
  if (!ref) return null;
  try {
    const info = await textureLibrary.getTexture(ref.fileId, colorSpace, ref.invert, maxSize);
    return info.texture;
  } catch (err) {
    console.warn(`Texture "${ref.fileName}" failed for material "${materialName}":`, err);
    return null;
  }
}

/**
 * Applies a MaterialTextureState to a THREE.MeshStandardMaterial.
 */
export async function applyTextureStateToMaterial(
  material: THREE.MeshStandardMaterial,
  state: MaterialTextureState,
  maxSize: number | 'original' = 'original'
): Promise<void> {
  const before = shaderSignature(material);
  const native = getNative(material);
  const globals = appState.settings.material;
  const activeTextures: THREE.Texture[] = [];
  const name = material.name;

  if (usesGraph(state) && material instanceof THREE.MeshPhysicalMaterial) {
    await applyGraph(material, state, native as Record<string, THREE.Texture>, maxSize);
    applyAlphaMode(material, state);
    if (shaderSignature(material) !== before) material.needsUpdate = true;
    return;
  }
  restoreBase(material); // a graph was switched off: bring back the imported colors

  // Load everything in parallel (was sequential: one decode at a time).
  const [orm, ao, rough, metal, base, normal, emissive, opacity, height] = await Promise.all([
    loadRef(state.packedORM, THREE.NoColorSpace, maxSize, name),
    state.packedORM ? null : loadRef(state.slots.ao, SLOT_COLOR_SPACES.ao, maxSize, name),
    state.packedORM ? null : loadRef(state.slots.roughness, SLOT_COLOR_SPACES.roughness, maxSize, name),
    state.packedORM ? null : loadRef(state.slots.metalness, SLOT_COLOR_SPACES.metalness, maxSize, name),
    loadRef(state.slots.baseColor, SLOT_COLOR_SPACES.baseColor, maxSize, name),
    loadRef(state.slots.normal, SLOT_COLOR_SPACES.normal, maxSize, name),
    loadRef(state.slots.emissive, SLOT_COLOR_SPACES.emissive, maxSize, name),
    loadRef(state.slots.opacity, SLOT_COLOR_SPACES.opacity, maxSize, name),
    loadRef(state.slots.height, SLOT_COLOR_SPACES.height, maxSize, name),
  ]);

  // 1. AO / Roughness / Metalness (packed ORM or individual)
  if (orm) {
    material.aoMap = orm;
    material.roughnessMap = orm;
    material.metalnessMap = orm;
    activeTextures.push(orm);
    material.aoMapIntensity = state.aoIntensity;
    material.roughness = state.roughnessMultiplier;
    material.metalness = state.metalnessMultiplier;
  } else {
    material.aoMap = ao ?? native.aoMap ?? null;
    if (ao) {
      ao.channel = state.slots.ao?.uvSet ?? 0;
      activeTextures.push(ao);
    }
    material.aoMapIntensity = state.aoIntensity;

    material.roughnessMap = rough ?? native.roughnessMap ?? null;
    if (rough) activeTextures.push(rough);
    material.roughness = material.roughnessMap ? state.roughnessMultiplier : globals.roughness;

    material.metalnessMap = metal ?? native.metalnessMap ?? null;
    if (metal) activeTextures.push(metal);
    material.metalness = material.metalnessMap ? state.metalnessMultiplier : globals.metalness;
  }

  // 2. Base color
  material.map = base ?? native.map ?? null;
  if (base) activeTextures.push(base);
  if (material.map) material.color.setHex(0xffffff); // never darken a diffuse map

  // 3. Normal
  material.normalMap = normal ?? native.normalMap ?? null;
  if (normal) activeTextures.push(normal);
  if (material.normalMap) {
    const s = Math.abs(state.normalScale);
    material.normalScale.set(s, state.flipNormalY ? -s : s);
  }

  // 4. Emissive
  material.emissiveMap = emissive ?? native.emissiveMap ?? null;
  const ownEmissive: THREE.Color = (material.userData.ownEmissive ??= material.emissive.clone());
  if (emissive) {
    activeTextures.push(emissive);
    material.emissive.setHex(0xffffff);
  } else {
    material.emissive.copy(ownEmissive); // texture removed: stop glowing white
  }
  material.emissiveIntensity = state.emissiveIntensity;

  // 5. Opacity
  material.alphaMap = opacity ?? native.alphaMap ?? null;
  if (opacity) activeTextures.push(opacity);

  // 6. Height / bump
  material.bumpMap = height ?? native.bumpMap ?? null;
  if (height) activeTextures.push(height);
  material.bumpScale = state.bumpScale;

  // 7. Uniform texture transforms. Only touch the GPU texture when wrap actually changes:
  // repeat/offset/rotation are uniforms and don't need a re-upload.
  const wrapMode = WRAP_MODES[state.wrap] ?? THREE.RepeatWrapping;
  for (const tex of activeTextures) {
    if (tex.wrapS !== wrapMode || tex.wrapT !== wrapMode) {
      tex.wrapS = wrapMode;
      tex.wrapT = wrapMode;
      tex.needsUpdate = true;
    }
    tex.repeat.set(state.repeat[0], state.repeat[1]);
    tex.offset.set(state.offset[0], state.offset[1]);
    tex.rotation = state.rotation;
  }

  // 8. Alpha modes
  applyAlphaMode(material, state);

  // Recompiling shaders on every slider tick was the main viewport stutter.
  if (shaderSignature(material) !== before) {
    material.needsUpdate = true;
  }
}

function applyAlphaMode(material: THREE.MeshStandardMaterial, state: MaterialTextureState): void {
  const { mode, cutoff } = effectiveAlpha(state);
  material.transparent = mode === 'blend';
  material.alphaTest = mode === 'cutout' ? cutoff : 0;
  material.depthWrite = mode !== 'blend';
}

/**
 * Synchronizes all materials in the scene graph against appState.settings.textures.byMaterial.
 * Resolves only once every texture is actually applied (the offline renderer relies on this
 * to swap in full-resolution maps before rendering).
 */
export async function syncAllMaterials(
  root: THREE.Object3D,
  maxSize: number | 'original' = 'original'
): Promise<void> {
  const byMaterial = appState.settings.textures.byMaterial;
  const processed = new Map<THREE.MeshStandardMaterial, Promise<void>>();
  const meshes: THREE.Mesh[] = [];

  root.traverse((child) => {
    if (!(child instanceof THREE.Mesh)) return;
    meshes.push(child);

    const materials = Array.isArray(child.material) ? child.material : [child.material];
    for (const mat of materials) {
      if (!(mat instanceof THREE.MeshStandardMaterial) || processed.has(mat)) continue;

      const state = byMaterial[mat.name];
      if (state) {
        processed.set(mat, applyTextureStateToMaterial(mat, state, maxSize));
      } else {
        // Untextured material: driven by global sliders
        if (!mat.roughnessMap) mat.roughness = appState.settings.material.roughness;
        if (!mat.metalnessMap) mat.metalness = appState.settings.material.metalness;
        processed.set(mat, Promise.resolve());
      }
    }
  });

  await Promise.all(processed.values());

  // Cutout shadows: build depth materials AFTER maps are applied (they used to capture stale maps)
  for (const mesh of meshes) {
    const mat = Array.isArray(mesh.material) ? mesh.material[0] : mesh.material;
    const prev = mesh.customDepthMaterial;
    const state = mat instanceof THREE.MeshStandardMaterial ? byMaterial[mat.name] : undefined;
    const alpha = state && effectiveAlpha(state);

    if (alpha?.mode === 'cutout' && mat instanceof THREE.MeshStandardMaterial && (mat.map || mat.alphaMap)) {
      if (prev instanceof THREE.MeshDepthMaterial) {
        prev.map = mat.map;
        prev.alphaMap = mat.alphaMap;
        prev.alphaTest = alpha.cutoff;
        prev.needsUpdate = true;
      } else {
        mesh.customDepthMaterial = new THREE.MeshDepthMaterial({
          depthPacking: THREE.RGBADepthPacking,
          map: mat.map,
          alphaMap: mat.alphaMap,
          alphaTest: alpha.cutoff,
        });
      }
    } else if (prev) {
      prev.dispose();
      mesh.customDepthMaterial = undefined;
    }
  }
}
