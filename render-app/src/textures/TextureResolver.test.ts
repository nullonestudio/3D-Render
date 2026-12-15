import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('../ui/toast', () => ({ showToast: vi.fn() }));

import { textureResolver } from './TextureResolver';

function file(name: string): File {
  return new File([new Uint8Array([1, 2, 3])], name, { type: 'image/png', lastModified: 1 });
}

/** Resolves a URL the way FBXLoader would request it and reports which file it mapped to. */
function resolve(requested: string): { url: string; fileId?: string } {
  const manager = textureResolver.createLoadingManager();
  const url = manager.resolveURL(requested);
  const log = textureResolver.getResolverLogs().filter(l => l.requested === requested).pop();
  return { url, fileId: log?.fileId };
}

describe('TextureResolver', () => {
  beforeEach(() => {
    textureResolver.clear();
    textureResolver.addFiles([
      { file: file('diffuse.png'), path: 'Model/Circuit Board_Tex/diffuse.png' },
      { file: file('normal.png'), path: 'Model/Circuit Board_Tex/normal.png' },
      { file: file('wood.jpg'), path: 'Model/textures/wood.jpg' },
    ]);
  });

  it('resolves an absolute Windows path baked into the FBX', () => {
    const r = resolve('C:\\Users\\artist\\Desktop\\Circuit Board_Tex\\diffuse.png');
    expect(r.url.startsWith('blob:')).toBe(true);
    expect(r.fileId).toContain('circuit board_tex/diffuse.png');
  });

  it('resolves URL-encoded and differently-cased paths', () => {
    expect(resolve('Circuit%20Board_Tex/NORMAL.PNG').url.startsWith('blob:')).toBe(true);
  });

  it('tolerates an extension mismatch (.png requested, .jpg supplied)', () => {
    expect(resolve('textures/wood.png').url.startsWith('blob:')).toBe(true);
  });

  it('disambiguates same-named files by their folder', () => {
    textureResolver.addFiles([{ file: file('diffuse.png'), path: 'Model/Other_Tex/diffuse.png' }]);
    expect(resolve('D:/old/project/Other_Tex/diffuse.png').fileId).toContain('other_tex/diffuse.png');
    expect(resolve('D:/old/project/Circuit Board_Tex/diffuse.png').fileId).toContain('circuit board_tex/diffuse.png');
  });

  it('reuses a single blob URL per file', () => {
    expect(resolve('diffuse.png').url).toBe(resolve('Circuit Board_Tex/diffuse.png').url);
  });

  it('reports missing and unsupported textures without throwing', () => {
    const missing = resolve('C:\\tex\\metal_rough.png');
    expect(missing.url).toBe('C:\\tex\\metal_rough.png');
    resolve('C:\\tex\\layers.psd');

    const report = textureResolver.getReportData();
    expect(report.missingFiles).toContain('metal_rough.png');
    expect(report.unsupportedFiles.some(f => f.endsWith('layers.psd'))).toBe(true);
  });

  it('passes data: URLs through untouched (embedded textures)', () => {
    expect(resolve('data:image/png;base64,AAAA').url).toBe('data:image/png;base64,AAAA');
  });

  it('clear() forgets every file', () => {
    textureResolver.clear();
    expect(textureResolver.getAllRegisteredFiles()).toHaveLength(0);
    expect(resolve('diffuse.png').url).toBe('diffuse.png');
  });
});
