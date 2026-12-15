import { describe, it, expect } from 'vitest';
import { classifyTextureFileName } from './TextureNaming';

describe('classifyTextureFileName: common export conventions', () => {
  it.each([
    // Substance Painter / generic
    ['Body_BaseColor.png', 'baseColor'],
    ['Body_Normal.png', 'normal'],
    ['Body_Roughness.png', 'roughness'],
    ['Body_Metallic.png', 'metalness'],
    ['Body_Emissive.png', 'emissive'],
    ['Body_Opacity.png', 'opacity'],
    ['Body_Height.png', 'height'],
    ['Body_OcclusionRoughnessMetallic.png', 'packedORM'],
    // Quixel Megascans
    ['Rock_4K_Albedo.jpg', 'baseColor'],
    ['Rock_4K_AO.jpg', 'ao'],
    ['Rock_4K_Displacement.exr', 'height'],
    // Poly Haven (resolution suffix after the slot token)
    ['brick_wall_diff_2k.jpg', 'baseColor'],
    ['brick_wall_nor_gl_2k.jpg', 'normal'],
    ['brick_wall_rough_2k.jpg', 'roughness'],
    ['brick_wall_arm_2k.jpg', 'packedORM'],
    // short suffixes
    ['crate_n.png', 'normal'],
    ['crate-col.png', 'baseColor'],
  ])('%s -> %s', (file, slot) => {
    expect(classifyTextureFileName(file).slot).toBe(slot);
  });

  it('prefers the slot token at the end of the name', () => {
    // "color" appears first but "roughness" is the actual map type
    expect(classifyTextureFileName('Wood_Color_Roughness.png').slot).toBe('roughness');
  });

  it('returns no slot for names without a known token', () => {
    const r = classifyTextureFileName('texture01.png');
    expect(r.slot).toBeNull();
    expect(r.confidence).toBe('none');
  });
});

describe('classifyTextureFileName: normal map convention', () => {
  it.each([
    ['brick_nor_dx_2k.png', true],
    ['Body_Normal_DirectX.png', true],
    ['Body_NormalDX.png', true],
    ['brick_nor_gl_2k.png', false],
    ['Body_Normal_OpenGL.png', false],
  ])('%s -> flipNormalY=%s', (file, flip) => {
    expect(classifyTextureFileName(file).flipNormalY).toBe(flip);
  });

  it('does not treat unrelated words containing "gl"/"dx" as a convention marker', () => {
    // "Glass" contains "gl", "Sandbox_Addx" contains "dx": neither says anything about the normal format
    expect(classifyTextureFileName('Glass_Normal.png').flipNormalY).toBeUndefined();
    expect(classifyTextureFileName('Jungle_Leaf_Normal.png').flipNormalY).toBeUndefined();
    expect(classifyTextureFileName('Paddx_Normal.png').flipNormalY).toBeUndefined();
  });
});

describe('classifyTextureFileName: material name hint', () => {
  it('matches the material the file belongs to', () => {
    expect(classifyTextureFileName('Glass_BaseColor.png', ['Body', 'Glass']).materialNameHint).toBe('Glass');
  });

  it('prefers the most specific (longest) material name', () => {
    const r = classifyTextureFileName('Body_Paint_BaseColor.png', ['Body', 'Body_Paint']);
    expect(r.materialNameHint).toBe('Body_Paint');
  });
});
