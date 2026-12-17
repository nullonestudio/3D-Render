import * as THREE from 'three';
import { FBXLoader } from 'three/examples/jsm/loaders/FBXLoader.js';
import { appState } from '../app/state';
import { textureResolver, TextureReportData } from '../textures/TextureResolver';
import { syncAllMaterials, captureNativeMaps } from '../textures/TextureSlots';
import { textureLibrary } from '../textures/TextureLibrary';
import { createDefaultMaterialState } from '../types/settings';
import { classifyTextureFileName } from '../textures/TextureNaming';
import { showToast } from '../ui/toast';

export type ImportProgress = (stage: string, pct: number) => void;

export type FileInputItem = File | { file: File; path: string };
export type FileInput = FileInputItem | FileInputItem[] | FileList | Map<string, File>;

export interface ImportResult {
  object: THREE.Group;
  report: TextureReportData;
  fbxFileName: string;
}

// In-memory cache of the active FBX ArrayBuffer for non-destructive re-parsing
let _cachedFBXBuffer: ArrayBuffer | null = null;
let _cachedFBXName: string | null = null;

export function hasCachedFBX(): boolean {
  return _cachedFBXBuffer !== null;
}

export function getCachedFBXName(): string | null {
  return _cachedFBXName;
}

/**
 * Normalizes varied input types (single file, array, Map, or FileList) into an array of { file, path }.
 */
function normalizeFileInputs(input: FileInput): { file: File; path: string }[] {
  if (input instanceof Map) {
    const list: { file: File; path: string }[] = [];
    input.forEach((file, path) => list.push({ file, path }));
    return list;
  }

  const rawList: FileInputItem[] = Array.isArray(input)
    ? input
    : Array.from(input as any);

  return rawList.map(item => {
    if ('file' in item && 'path' in item) {
      return item;
    }
    const f = item as File;
    const relPath = (f as any).webkitRelativePath || f.name;
    return { file: f, path: relPath };
  });
}

/**
 * Imports an FBX file along with any accompanying texture files or folders.
 */
export async function importFBX(
  input: FileInput,
  onProgress?: ImportProgress
): Promise<ImportResult> {
  onProgress?.('Reading files...', 0.05);

  const fileItems = normalizeFileInputs(input);
  if (fileItems.length === 0) {
    throw new Error('No files supplied for import.');
  }

  // Find FBX files
  const fbxItems = fileItems.filter(item => item.file.name.toLowerCase().endsWith('.fbx'));
  if (fbxItems.length === 0) {
    throw new Error('No .fbx file found in the selected files or folder.');
  }

  if (fbxItems.length > 1) {
    showToast(`Multiple FBX files detected: loading "${fbxItems[0].file.name}"`, 'info', 4000);
  }

  const fbxItem = fbxItems[0];

  onProgress?.('Reading FBX binary...', 0.15);
  const arrayBuffer = await fbxItem.file.arrayBuffer();
  _cachedFBXBuffer = arrayBuffer;
  _cachedFBXName = fbxItem.file.name;

  // Fresh import: drop everything belonging to the previous model. Old per-material
  // states referenced file IDs from the old resolver, so a new model whose material
  // shared a name (e.g. "Material") silently got broken slots.
  textureResolver.clear();
  textureLibrary.disposeAll();
  appState.update(s => { s.textures.byMaterial = {}; });
  textureResolver.addFiles(fileItems);

  return parseAndBuildScene(arrayBuffer, fbxItem.file.name, onProgress);
}

/**
 * Re-parses the kept FBX ArrayBuffer with newly supplied textures without losing model state.
 */
export async function addTexturesAndReparse(
  newFiles: FileInput,
  onProgress?: ImportProgress
): Promise<ImportResult> {
  if (!_cachedFBXBuffer || !_cachedFBXName) {
    throw new Error('No FBX model in memory to re-parse.');
  }

  const items = normalizeFileInputs(newFiles);
  textureResolver.addFiles(items);

  return parseAndBuildScene(_cachedFBXBuffer, _cachedFBXName, onProgress);
}

/**
 * Internal parsing pipeline using LoadingManager and FBXLoader.parse().
 */
async function parseAndBuildScene(
  buffer: ArrayBuffer,
  fileName: string,
  onProgress?: ImportProgress
): Promise<ImportResult> {
  onProgress?.('Parsing FBX model & textures...', 0.3);

  // Set up LoadingManager with reference resolver
  let loadWaitResolve: () => void;
  const loadPromise = new Promise<void>(res => {
    loadWaitResolve = res;
  });

  const loadingManager = textureResolver.createLoadingManager((url, loaded, total) => {
    const pct = 0.3 + (loaded / Math.max(1, total)) * 0.4;
    onProgress?.(`Loading textures (${loaded}/${total})...`, pct);
  });

  let texturesRequested = false;
  loadingManager.onStart = () => {
    texturesRequested = true;
  };
  loadingManager.onLoad = () => {
    loadWaitResolve();
  };

  const loader = new FBXLoader(loadingManager);

  // FBXLoader.parse() queues texture loads synchronously, so after this line we know
  // whether anything is pending. Previously every import waited a fixed 1.5 s even with
  // no textures, and large textures that took longer than 1.5 s were never awaited.
  const object = loader.parse(buffer, '');

  if (texturesRequested) {
    await Promise.race([
      loadPromise,
      new Promise(res => setTimeout(res, 20000)), // safety net; errors also count as "loaded"
    ]);
  }

  onProgress?.('Configuring materials & PBR properties...', 0.75);
  fixAndRegisterMaterials(object);

  // Sync all materials against current settings
  await syncAllMaterials(object, appState.settings.textures.viewportMaxSize);

  onProgress?.('Scene ready', 1.0);

  const report = textureResolver.getReportData();
  return {
    object,
    report,
    fbxFileName: fileName,
  };
}

/**
 * Traverses the object, converts materials to MeshStandardMaterial,
 * registers material names into appState, and performs auto-classification if needed.
 */
function fixAndRegisterMaterials(object: THREE.Group): void {
  const currentStates = appState.settings.textures.byMaterial;
  const knownMatNames: string[] = [];

  // 1. Gather all materials and convert to MeshStandardMaterial
  object.traverse(child => {
    if (!(child instanceof THREE.Mesh)) return;

    child.castShadow = true;
    child.receiveShadow = true;

    const materials = Array.isArray(child.material) ? child.material : [child.material];
    const newMaterials: THREE.Material[] = materials.map(mat => {
      const converted = convertMaterial(mat);
      if (converted.name && !knownMatNames.includes(converted.name)) {
        knownMatNames.push(converted.name);
      }
      return converted;
    });

    if (Array.isArray(child.material)) {
      child.material = newMaterials;
    } else {
      child.material = newMaterials[0];
    }
  });

  // 2. For each material, ensure state exists in byMaterial
  const registeredFiles = textureResolver.getAllRegisteredFiles();

  appState.update(s => {
    for (const matName of knownMatNames) {
      // Existing states (re-parse after "Add Textures") are kept, but newly added files may
      // still fill slots that are empty. Before, added files were never auto-assigned.
      const state = s.textures.byMaterial[matName] ?? createDefaultMaterialState();

      for (const file of registeredFiles) {
        const classification = classifyTextureFileName(file.name, knownMatNames);
        if (
          !classification.slot ||
          !(classification.materialNameHint === matName || knownMatNames.length === 1)
        ) {
          continue;
        }

        const fileId = textureResolver.getIdForFile(file) || textureResolver.generateFileId(file);
        const ref = { fileId, fileName: file.name, width: 2048, height: 2048, invert: false, uvSet: 0 as const };

        if (classification.slot === 'packedORM') {
          const hasIndividual = state.slots.ao || state.slots.roughness || state.slots.metalness;
          if (!state.packedORM && !hasIndividual) state.packedORM = ref;
        } else if (!state.slots[classification.slot]) {
          if (state.packedORM && ['ao', 'roughness', 'metalness'].includes(classification.slot)) continue;
          state.slots[classification.slot] = ref;
          if (classification.slot === 'normal' && classification.flipNormalY !== undefined) {
            state.flipNormalY = classification.flipNormalY;
          }
        }
      }

      s.textures.byMaterial[matName] = state;
    }
  });
}

function convertMaterial(mat: THREE.Material): THREE.Material {
  const globalMat = appState.settings.material;

  if (
    mat instanceof THREE.MeshPhongMaterial ||
    mat instanceof THREE.MeshLambertMaterial ||
    mat instanceof THREE.MeshBasicMaterial
  ) {
    const matAny = mat as any;

    let baseColor = matAny.color ? matAny.color.clone() : new THREE.Color(0.8, 0.8, 0.8);
    let roughness = globalMat.roughness;
    let metalness = globalMat.metalness;

    const lum = 0.299 * baseColor.r + 0.587 * baseColor.g + 0.114 * baseColor.b;

    if (lum < 0.25) {
      // Dark / black components: give glossy/satin sheen
      roughness = Math.min(0.22, globalMat.roughness);
      metalness = Math.max(0.08, globalMat.metalness);
    } else if (!matAny.map) {
      // Light untextured parts: avoid 100% pure diffuse blowout
      if (baseColor.r > 0.92 && baseColor.g > 0.92 && baseColor.b > 0.92) {
        baseColor.setRGB(0.8, 0.8, 0.8);
      }
      roughness = Math.min(0.32, globalMat.roughness);
    } else {
      matAny.map.colorSpace = THREE.SRGBColorSpace;
      baseColor.setHex(0xffffff);
    }

    if (mat instanceof THREE.MeshPhongMaterial && mat.shininess > 10) {
      roughness = Math.max(0.08, Math.min(0.6, 1 - (mat.shininess / 150)));
      metalness = Math.min(1.0, (mat as any).reflectivity ?? metalness);
      if (matAny.specularMap) {
        matAny.specularMap.colorSpace = THREE.SRGBColorSpace;
      }
    }

    const stdMat = new THREE.MeshPhysicalMaterial({
      name: mat.name || 'Material',
      color: baseColor,
      // Color × strength: Blender exports "white, strength 0" for surfaces that don't glow
      emissive: (matAny.emissive?.clone() ?? new THREE.Color(0, 0, 0)).multiplyScalar(matAny.emissiveIntensity ?? 1),
      transparent: mat.transparent,
      opacity: mat.opacity,
      side: mat.side,
      wireframe: (mat as any).wireframe ?? false,
      roughness,
      metalness,
    });

    if (matAny.map) {
      matAny.map.colorSpace = THREE.SRGBColorSpace;
      stdMat.map = matAny.map;
    }
    if (matAny.normalMap) {
      matAny.normalMap.colorSpace = THREE.NoColorSpace;
      stdMat.normalMap = matAny.normalMap;
    }
    if (matAny.emissiveMap) {
      matAny.emissiveMap.colorSpace = THREE.SRGBColorSpace;
      stdMat.emissiveMap = matAny.emissiveMap;
    }
    if (matAny.aoMap) {
      matAny.aoMap.colorSpace = THREE.NoColorSpace;
      stdMat.aoMap = matAny.aoMap;
      stdMat.aoMapIntensity = 1.0;
    }
    if (matAny.alphaMap) {
      matAny.alphaMap.colorSpace = THREE.NoColorSpace;
      stdMat.alphaMap = matAny.alphaMap;
    }
    if (matAny.bumpMap) {
      // FBX bump maps were previously dropped during Phong -> Standard conversion
      matAny.bumpMap.colorSpace = THREE.NoColorSpace;
      stdMat.bumpMap = matAny.bumpMap;
      stdMat.bumpScale = matAny.bumpScale ?? 1;
    }
    if (matAny.envMap) stdMat.envMap = matAny.envMap;

    captureNativeMaps(stdMat);
    mat.dispose();
    return stdMat;
  }

  if (mat instanceof THREE.MeshStandardMaterial || mat instanceof THREE.MeshPhysicalMaterial) {
    if (mat.map) {
      mat.map.colorSpace = THREE.SRGBColorSpace;
      mat.color.setHex(0xffffff);
    } else {
      const c = mat.color;
      if (c && c.r > 0.92 && c.g > 0.92 && c.b > 0.92) {
        c.setRGB(0.8, 0.8, 0.8);
      }
    }
    // Map-controlled channels keep their scalar at 1.0 instead of being overridden by the global slider
    if (!mat.roughnessMap) mat.roughness = globalMat.roughness;
    if (!mat.metalnessMap) mat.metalness = globalMat.metalness;
    captureNativeMaps(mat);
    return mat;
  }

  return mat;
}
