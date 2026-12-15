import * as THREE from 'three';

/**
 * Creates an inverted copy of an HTMLImageElement / HTMLCanvasElement / ImageBitmap.
 */
export async function createInvertedCanvas(
  source: CanvasImageSource,
  width: number,
  height: number
): Promise<HTMLCanvasElement> {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return canvas;

  ctx.drawImage(source, 0, 0, width, height);
  const imgData = ctx.getImageData(0, 0, width, height);
  const data = imgData.data;

  // Invert RGB channels, preserve Alpha
  for (let i = 0; i < data.length; i += 4) {
    data[i] = 255 - data[i];         // R
    data[i + 1] = 255 - data[i + 1]; // G
    data[i + 2] = 255 - data[i + 2]; // B
  }

  ctx.putImageData(imgData, 0, 0);
  return canvas;
}

/**
 * Downscales an image if either dimension exceeds maxDim.
 */
export function downscaleImage(
  source: CanvasImageSource,
  width: number,
  height: number,
  maxDim: number
): HTMLCanvasElement | CanvasImageSource {
  if (width <= maxDim && height <= maxDim) {
    return source;
  }

  const scale = maxDim / Math.max(width, height);
  const targetW = Math.max(1, Math.round(width * scale));
  const targetH = Math.max(1, Math.round(height * scale));

  const canvas = document.createElement('canvas');
  canvas.width = targetW;
  canvas.height = targetH;
  const ctx = canvas.getContext('2d');
  if (!ctx) return source;

  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(source, 0, 0, targetW, targetH);
  return canvas;
}

/**
 * Calculates estimated GPU memory in bytes for an RGBA8 texture with mipmaps:
 * width * height * 4 bytes * 1.33
 */
export function estimateTextureMemory(width: number, height: number): number {
  return Math.round(width * height * 4 * 1.333);
}

/**
 * Formats bytes to human readable string (e.g. 16.4 MB).
 */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Generates a high-contrast procedural UV checker texture.
 */
let _cachedChecker: THREE.CanvasTexture | null = null;
export function getUVCheckerTexture(): THREE.CanvasTexture {
  if (_cachedChecker) return _cachedChecker;

  const size = 1024;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');

  if (ctx) {
    const tiles = 16;
    const tileSize = size / tiles;
    for (let y = 0; y < tiles; y++) {
      for (let x = 0; x < tiles; x++) {
        const isDark = (x + y) % 2 === 1;
        ctx.fillStyle = isDark ? '#222222' : '#eeeeee';
        ctx.fillRect(x * tileSize, y * tileSize, tileSize, tileSize);

        // Add colored sub-grid and coordinates
        ctx.fillStyle = isDark ? '#ff5555' : '#0077ff';
        ctx.font = 'bold 16px monospace';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(`${x},${y}`, x * tileSize + tileSize / 2, y * tileSize + tileSize / 2);
      }
    }
  }

  const texture = new THREE.CanvasTexture(canvas);
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  texture.colorSpace = THREE.SRGBColorSpace;
  _cachedChecker = texture;
  return texture;
}

