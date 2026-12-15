import * as THREE from 'three';
import { TGALoader } from 'three/examples/jsm/loaders/TGALoader.js';
import { showToast } from '../ui/toast';
import { downscaleImage, createInvertedCanvas } from './TextureProcessing';
import { appState } from '../app/state';

export interface DecodedTextureInfo {
  texture: THREE.Texture;
  originalImage: HTMLImageElement | HTMLCanvasElement;
  width: number;
  height: number;
  colorSpace: THREE.ColorSpace;
  invert: boolean;
  refCount: number;
  maxSize: number | 'original';
}

const UNSUPPORTED_EXTENSIONS = ['.tif', '.tiff', '.psd', '.dds', '.ktx2'];

export class TextureLibrary {
  private static _instance: TextureLibrary;
  private _cache: Map<string, DecodedTextureInfo> = new Map();
  // In-flight decodes, so two materials asking for the same map don't decode it twice
  private _pending: Map<string, Promise<DecodedTextureInfo>> = new Map();
  private _fileRegistry: Map<string, File> = new Map();
  private _tgaLoader: TGALoader = new TGALoader();
  private _renderer: THREE.WebGLRenderer | null = null;

  public static getInstance(): TextureLibrary {
    if (!TextureLibrary._instance) {
      TextureLibrary._instance = new TextureLibrary();
    }
    return TextureLibrary._instance;
  }

  setRenderer(renderer: THREE.WebGLRenderer): void {
    this._renderer = renderer;
  }

  registerFile(id: string, file: File): void {
    this._fileRegistry.set(id, file);
  }

  getFile(id: string): File | undefined {
    return this._fileRegistry.get(id);
  }

  clearFiles(): void {
    this._fileRegistry.clear();
  }

  /**
   * Loads or retrieves a cached texture with the requested colorSpace, invert, and maxSize.
   */
  async getTexture(
    fileId: string,
    colorSpace: THREE.ColorSpace,
    invert = false,
    maxSize: number | 'original' = 'original'
  ): Promise<DecodedTextureInfo> {
    const cacheKey = `${fileId}:${colorSpace}:${invert}:${maxSize}`;
    const cached = this._cache.get(cacheKey);
    if (cached) {
      cached.refCount++;
      return cached;
    }
    const pending = this._pending.get(cacheKey);
    if (pending) {
      const info = await pending;
      info.refCount++;
      return info;
    }

    const promise = this._decode(cacheKey, fileId, colorSpace, invert, maxSize);
    this._pending.set(cacheKey, promise);
    try {
      return await promise;
    } finally {
      this._pending.delete(cacheKey);
    }
  }

  private async _decode(
    cacheKey: string,
    fileId: string,
    colorSpace: THREE.ColorSpace,
    invert: boolean,
    maxSize: number | 'original'
  ): Promise<DecodedTextureInfo> {
    const file = this._fileRegistry.get(fileId);
    if (!file) {
      throw new Error(`File ID "${fileId}" not registered in TextureLibrary.`);
    }

    // Check for unsupported formats
    const lowerName = file.name.toLowerCase();
    for (const ext of UNSUPPORTED_EXTENSIONS) {
      if (lowerName.endsWith(ext)) {
        showToast(`Unsupported texture format: ${file.name}`, 'error');
        throw new Error(`Unsupported texture format: ${file.name}`);
      }
    }

    // Decode image
    let rawImage: HTMLImageElement | HTMLCanvasElement;
    if (lowerName.endsWith('.tga')) {
      const arrayBuffer = await file.arrayBuffer();
      const tgaData = this._tgaLoader.parse(arrayBuffer) as any;
      const tgaImg = tgaData.image ?? tgaData;
      const width = tgaImg.width || 512;
      const height = tgaImg.height || 512;
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      if (ctx && tgaImg.data) {
        const imgData = ctx.createImageData(width, height);
        imgData.data.set(tgaImg.data);
        ctx.putImageData(imgData, 0, 0);
      }
      rawImage = canvas;
    } else {
      const url = URL.createObjectURL(file);
      try {
        rawImage = await new Promise<HTMLImageElement>((resolve, reject) => {
          const img = new Image();
          img.crossOrigin = 'anonymous';
          img.onload = () => resolve(img);
          img.onerror = () => reject(new Error(`Failed to decode image "${file.name}"`));
          img.src = url;
        });
      } finally {
        URL.revokeObjectURL(url);
      }
    }

    const origW = (rawImage as any).naturalWidth || rawImage.width;
    const origH = (rawImage as any).naturalHeight || rawImage.height;

    // Check max GPU texture size
    let effectiveMax = maxSize === 'original' ? Infinity : maxSize;
    if (this._renderer) {
      const maxGpuSize = this._renderer.capabilities.maxTextureSize;
      if (origW > maxGpuSize || origH > maxGpuSize) {
        showToast(`Texture "${file.name}" exceeds GPU max size (${maxGpuSize}px); downscaling.`, 'info');
        effectiveMax = Math.min(effectiveMax, maxGpuSize);
      }
    }

    // Apply downscaling if required
    let processedSource: CanvasImageSource = rawImage;
    if (effectiveMax !== Infinity && (origW > effectiveMax || origH > effectiveMax)) {
      processedSource = downscaleImage(rawImage, origW, origH, effectiveMax);
    }

    const currentW = (processedSource as any).width || origW;
    const currentH = (processedSource as any).height || origH;

    // Apply pixel invert if requested
    if (invert) {
      processedSource = await createInvertedCanvas(processedSource, currentW, currentH);
    }

    const texture = new THREE.CanvasTexture(processedSource as HTMLCanvasElement);
    texture.name = file.name;
    texture.colorSpace = colorSpace;
    texture.wrapS = THREE.RepeatWrapping;
    texture.wrapT = THREE.RepeatWrapping;
    texture.flipY = true;
    texture.generateMipmaps = true;

    // Set anisotropy from atlas quality setting
    if (this._renderer) {
      const maxAniso = this._renderer.capabilities.getMaxAnisotropy();
      const atlasQuality = appState.settings.quality.atlasQuality;
      const anisoMap: Record<string, number> = {
        low: 1,
        medium: 4,
        high: 8,
        ultra: 16,
      };
      texture.anisotropy = Math.min(anisoMap[atlasQuality] ?? 8, maxAniso);
    }

    texture.needsUpdate = true;

    const info: DecodedTextureInfo = {
      texture,
      originalImage: rawImage,
      width: origW,
      height: origH,
      colorSpace,
      invert,
      refCount: 1,
      maxSize,
    };

    this._cache.set(cacheKey, info);
    return info;
  }

  releaseTexture(
    fileId: string,
    colorSpace: THREE.ColorSpace,
    invert = false,
    maxSize: number | 'original' = 'original'
  ): void {
    const cacheKey = `${fileId}:${colorSpace}:${invert}:${maxSize}`;
    const info = this._cache.get(cacheKey);
    if (!info) return;

    info.refCount--;
    if (info.refCount <= 0) {
      info.texture.dispose();
      this._cache.delete(cacheKey);
    }
  }

  /**
   * Frees every cached texture decoded at the given size cap (e.g. the full-resolution
   * copies made for an offline render), except ones still bound to `keepIn`'s materials.
   * Without this, every offline render left a full-res copy of each map in VRAM.
   */
  purgeSize(maxSize: number | 'original', keepIn?: THREE.Object3D): void {
    const inUse = new Set<THREE.Texture>();
    keepIn?.traverse(obj => {
      const mesh = obj as THREE.Mesh;
      if (!mesh.isMesh) return;
      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      for (const m of mats) {
        for (const v of Object.values(m)) if (v instanceof THREE.Texture) inUse.add(v);
      }
    });
    for (const [key, info] of this._cache) {
      if (info.maxSize === maxSize && !inUse.has(info.texture)) {
        info.texture.dispose();
        this._cache.delete(key);
      }
    }
  }

  disposeAll(): void {
    this._cache.forEach(info => {
      info.texture.dispose();
    });
    this._cache.clear();
    this._fileRegistry.clear();
  }

  getCacheSize(): number {
    return this._cache.size;
  }
}

export const textureLibrary = TextureLibrary.getInstance();
