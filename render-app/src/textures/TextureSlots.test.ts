import { describe, it, expect, vi } from 'vitest';

vi.mock('../ui/toast', () => ({ showToast: vi.fn() }));

import * as THREE from 'three';
import { applyTextureStateToMaterial, captureNativeMaps, syncAllMaterials } from './TextureSlots';
import { appState } from '../app/state';
import { createDefaultMaterialState } from '../types/settings';

describe('applyTextureStateToMaterial', () => {
  it('keeps maps that came from the FBX when the slot is empty (regression: maps were wiped)', async () => {
    const fbxMap = new THREE.Texture();
    const fbxNormal = new THREE.Texture();
    const mat = new THREE.MeshStandardMaterial({ name: 'm', map: fbxMap, normalMap: fbxNormal });
    captureNativeMaps(mat);

    await applyTextureStateToMaterial(mat, createDefaultMaterialState());

    expect(mat.map).toBe(fbxMap);
    expect(mat.normalMap).toBe(fbxNormal);
    expect(mat.color.getHex()).toBe(0xffffff); // a diffuse map is never darkened
  });

  it('drives untextured roughness/metalness from the global sliders', async () => {
    appState.update(s => { s.material.roughness = 0.6; s.material.metalness = 0.2; });
    const mat = new THREE.MeshStandardMaterial({ name: 'm' });
    await applyTextureStateToMaterial(mat, createDefaultMaterialState());
    expect(mat.roughness).toBeCloseTo(0.6);
    expect(mat.metalness).toBeCloseTo(0.2);
  });

  it('uses the per-material multiplier when a roughness map is present', async () => {
    const mat = new THREE.MeshStandardMaterial({ name: 'm', roughnessMap: new THREE.Texture() });
    captureNativeMaps(mat);
    const state = createDefaultMaterialState();
    state.roughnessMultiplier = 0.75;
    await applyTextureStateToMaterial(mat, state);
    expect(mat.roughness).toBeCloseTo(0.75);
  });

  it('flips normal Y for DirectX normal maps', async () => {
    const mat = new THREE.MeshStandardMaterial({ name: 'm', normalMap: new THREE.Texture() });
    captureNativeMaps(mat);
    const state = createDefaultMaterialState();
    state.flipNormalY = true;
    state.normalScale = 1.5;
    await applyTextureStateToMaterial(mat, state);
    expect(mat.normalScale.x).toBeCloseTo(1.5);
    expect(mat.normalScale.y).toBeCloseTo(-1.5);
  });

  it('only recompiles the shader when the shader-relevant setup changes (regression: every slider tick recompiled)', async () => {
    const mat = new THREE.MeshStandardMaterial({ name: 'm' });
    const state = createDefaultMaterialState();
    await applyTextureStateToMaterial(mat, state);
    const v = mat.version;

    state.repeat = [4, 4];
    state.aoIntensity = 0.3;
    await applyTextureStateToMaterial(mat, state);
    expect(mat.version).toBe(v);

    state.alphaMode = 'cutout';
    await applyTextureStateToMaterial(mat, state);
    expect(mat.version).toBeGreaterThan(v);
    expect(mat.alphaTest).toBeCloseTo(state.alphaCutoff);
  });
});

describe('syncAllMaterials', () => {
  it('resolves only after every material is applied and builds cutout shadow materials', async () => {
    const map = new THREE.Texture();
    const mat = new THREE.MeshStandardMaterial({ name: 'Leaves', map });
    captureNativeMaps(mat);
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(), mat);
    const root = new THREE.Group().add(mesh);

    const state = createDefaultMaterialState();
    state.alphaMode = 'cutout';
    appState.update(s => { s.textures.byMaterial = { Leaves: state }; });

    await syncAllMaterials(root);

    expect(mat.alphaTest).toBeCloseTo(0.5);
    expect(mesh.customDepthMaterial).toBeInstanceOf(THREE.MeshDepthMaterial);
    expect((mesh.customDepthMaterial as THREE.MeshDepthMaterial).map).toBe(map);

    // Switching back to opaque removes (and disposes) the depth material
    state.alphaMode = 'opaque';
    await syncAllMaterials(root);
    expect(mesh.customDepthMaterial).toBeUndefined();
    appState.update(s => { s.textures.byMaterial = {}; });
  });
});
