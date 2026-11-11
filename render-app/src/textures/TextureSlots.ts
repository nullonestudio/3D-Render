import * as THREE from 'three';
import { MaterialTextureState, SlotName } from '../types/settings';
import { textureLibrary } from './TextureLibrary';
import { appState } from '../app/state';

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
 * Applies a MaterialTextureState to a THREE.MeshStandardMaterial.
 */
export async function applyTextureStateToMaterial(
  material: THREE.MeshStandardMaterial,
  state: MaterialTextureState,
  maxSize: number | 'original' = 'original'
): Promise<void> {
  const activeTextures: THREE.Texture[] = [];

  // 1. Packed ORM vs individual slots
  if (state.packedORM) {
    try {
      const ormInfo = await textureLibrary.getTexture(
        state.packedORM.fileId,
        THREE.NoColorSpace,
        state.packedORM.invert,
        maxSize
      );
      material.aoMap = ormInfo.texture;
      material.roughnessMap = ormInfo.texture;
      material.metalnessMap = ormInfo.texture;
      activeTextures.push(ormInfo.texture);

      material.aoMapIntensity = state.aoIntensity;
      material.roughness = state.roughnessMultiplier;
      material.metalness = state.metalnessMultiplier;
    } catch (err) {
      console.warn(`Failed to apply packed ORM to material "${material.name}":`, err);
    }
  } else {
    // Individual AO, Roughness, Metalness
    if (state.slots.ao) {
      try {
        const info = await textureLibrary.getTexture(
          state.slots.ao.fileId,
          SLOT_COLOR_SPACES.ao,
          state.slots.ao.invert,
          maxSize
        );
        material.aoMap = info.texture;
        material.aoMap.channel = state.slots.ao.uvSet ?? 0;
        material.aoMapIntensity = state.aoIntensity;
        activeTextures.push(info.texture);
      } catch {
        material.aoMap = null;
      }
    } else {
      material.aoMap = null;
    }

    if (state.slots.roughness) {
      try {
        const info = await textureLibrary.getTexture(
          state.slots.roughness.fileId,
          SLOT_COLOR_SPACES.roughness,
          state.slots.roughness.invert,
          maxSize
        );
        material.roughnessMap = info.texture;
        material.roughness = state.roughnessMultiplier;
        activeTextures.push(info.texture);
      } catch {
        material.roughnessMap = null;
        material.roughness = appState.settings.material.roughness;
      }
    } else {
      material.roughnessMap = null;
      material.roughness = appState.settings.material.roughness;
    }

    if (state.slots.metalness) {
      try {
        const info = await textureLibrary.getTexture(
          state.slots.metalness.fileId,
          SLOT_COLOR_SPACES.metalness,
          state.slots.metalness.invert,
          maxSize
        );
        material.metalnessMap = info.texture;
        material.metalness = state.metalnessMultiplier;
        activeTextures.push(info.texture);
      } catch {
        material.metalnessMap = null;
        material.metalness = appState.settings.material.metalness;
      }
    } else {
      material.metalnessMap = null;
      material.metalness = appState.settings.material.metalness;
    }
  }

  // 2. Base Color
  if (state.slots.baseColor) {
    try {
      const info = await textureLibrary.getTexture(
        state.slots.baseColor.fileId,
        SLOT_COLOR_SPACES.baseColor,
        state.slots.baseColor.invert,
        maxSize
      );
      material.map = info.texture;
      activeTextures.push(info.texture);
      // Skip white albedo clamp: ensure diffuse map is unhindered
      material.color.setHex(0xffffff);
    } catch {
      material.map = null;
    }
  } else {
    material.map = null;
  }

  // 3. Normal Map
  if (state.slots.normal) {
    try {
      const info = await textureLibrary.getTexture(
        state.slots.normal.fileId,
        SLOT_COLOR_SPACES.normal,
        state.slots.normal.invert,
        maxSize
      );
      material.normalMap = info.texture;
      activeTextures.push(info.texture);
      const ny = state.flipNormalY ? -Math.abs(state.normalScale) : Math.abs(state.normalScale);
      material.normalScale.set(state.normalScale, ny);
    } catch {
      material.normalMap = null;
    }
  } else {
    material.normalMap = null;
  }

  // 4. Emissive Map
  if (state.slots.emissive) {
    try {
      const info = await textureLibrary.getTexture(
        state.slots.emissive.fileId,
        SLOT_COLOR_SPACES.emissive,
        state.slots.emissive.invert,
        maxSize
      );
      material.emissiveMap = info.texture;
      material.emissive.setHex(0xffffff);
      material.emissiveIntensity = state.emissiveIntensity;
      activeTextures.push(info.texture);
    } catch {
      material.emissiveMap = null;
    }
  } else {
    material.emissiveMap = null;
    material.emissiveIntensity = state.emissiveIntensity;
  }

  // 5. Opacity / Alpha Map
  if (state.slots.opacity) {
    try {
      const info = await textureLibrary.getTexture(
        state.slots.opacity.fileId,
        SLOT_COLOR_SPACES.opacity,
        state.slots.opacity.invert,
        maxSize
      );
      material.alphaMap = info.texture;
      activeTextures.push(info.texture);
    } catch {
      material.alphaMap = null;
    }
  } else {
    material.alphaMap = null;
  }

  // 6. Height / Bump Map
  if (state.slots.height) {
    try {
      const info = await textureLibrary.getTexture(
        state.slots.height.fileId,
        SLOT_COLOR_SPACES.height,
        state.slots.height.invert,
        maxSize
      );
      material.bumpMap = info.texture;
      material.bumpScale = state.bumpScale;
      activeTextures.push(info.texture);
    } catch {
      material.bumpMap = null;
    }
  } else {
    material.bumpMap = null;
  }

  // 7. Uniform texture transforms and wraps
  const wrapMode = WRAP_MODES[state.wrap] ?? THREE.RepeatWrapping;
  for (const tex of activeTextures) {
    tex.wrapS = wrapMode;
    tex.wrapT = wrapMode;
    tex.repeat.set(state.repeat[0], state.repeat[1]);
    tex.offset.set(state.offset[0], state.offset[1]);
    tex.rotation = state.rotation;
    tex.needsUpdate = true;
  }

  // 8. Alpha modes
  if (state.alphaMode === 'cutout') {
    material.transparent = false;
    material.alphaTest = state.alphaCutoff;
    material.depthWrite = true;
  } else if (state.alphaMode === 'blend') {
    material.transparent = true;
    material.alphaTest = 0;
    material.depthWrite = false;
  } else {
    material.transparent = false;
    material.alphaTest = 0;
    material.depthWrite = true;
  }

  material.needsUpdate = true;
}

/**
 * Synchronizes all materials in the scene graph against appState.settings.textures.byMaterial.
 */
export async function syncAllMaterials(
  root: THREE.Object3D,
  maxSize: number | 'original' = 'original'
): Promise<void> {
  const byMaterial = appState.settings.textures.byMaterial;
  const processedMats = new Set<THREE.MeshStandardMaterial>();

  root.traverse((child) => {
    if (!(child instanceof THREE.Mesh)) return;

    const materials = Array.isArray(child.material) ? child.material : [child.material];
    for (const mat of materials) {
      if (!(mat instanceof THREE.MeshStandardMaterial)) continue;
      if (processedMats.has(mat)) continue;
      processedMats.add(mat);

      const state = byMaterial[mat.name];
      if (state) {
        applyTextureStateToMaterial(mat, state, maxSize);

        // If in cutout mode, ensure mesh uses customDepthMaterial for correct shadow casting
        if (state.alphaMode === 'cutout' && (mat.map || mat.alphaMap)) {
          child.customDepthMaterial = new THREE.MeshDepthMaterial({
            depthPacking: THREE.RGBADepthPacking,
            map: mat.map,
            alphaMap: mat.alphaMap,
            alphaTest: state.alphaCutoff,
          });
        } else {
          child.customDepthMaterial = undefined as any;
        }
      } else {
        // Untextured material fallback to global sliders
        if (!mat.roughnessMap) {
          mat.roughness = appState.settings.material.roughness;
        }
        if (!mat.metalnessMap) {
          mat.metalness = appState.settings.material.metalness;
        }
      }
    }
  });
}
