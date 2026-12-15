import * as THREE from 'three';
import { TGALoader } from 'three/examples/jsm/loaders/TGALoader.js';
import { textureLibrary } from './TextureLibrary';
import { showToast } from '../ui/toast';
import { estimateTextureMemory } from './TextureProcessing';

export interface ResolverLogEntry {
  requested: string;
  resolvedAs?: string;
  resolved: boolean;
  fileId?: string;
  unsupported?: boolean;
}

export interface TextureReportData {
  requestedCount: number;
  resolvedCount: number;
  missingFiles: string[];
  unsupportedFiles: string[];
  totalMemoryBytes: number;
  allResolvedFileIds: string[];
}

const UNSUPPORTED_EXTENSIONS = ['.tif', '.tiff', '.psd', '.dds', '.ktx2'];

export class TextureResolver {
  private static _instance: TextureResolver;

  // Keyed by lowercase path/filename/stem
  private _pathRegistry: Map<string, File> = new Map();
  // Keyed by unique file ID
  private _fileById: Map<string, File> = new Map();
  // Keyed by file, maps to its generated ID
  private _idByFile: Map<File, string> = new Map();

  // Blob URLs created by resolver to revoke upon cleanup
  private _blobUrls: Set<string> = new Set();
  private _blobUrlByFile: Map<File, string> = new Map();

  // Request & log tracking
  private _logs: ResolverLogEntry[] = [];
  private _requestedUrls: Set<string> = new Set();
  private _resolvedUrls: Set<string> = new Set();
  private _missingUrls: Set<string> = new Set();
  private _unsupportedFiles: Set<string> = new Set();

  public static getInstance(): TextureResolver {
    if (!TextureResolver._instance) {
      TextureResolver._instance = new TextureResolver();
    }
    return TextureResolver._instance;
  }

  generateFileId(file: File, relativePath?: string): string {
    const p = (relativePath || (file as any).webkitRelativePath || file.name)
      .toLowerCase()
      .replace(/\\/g, '/');
    return `${p}:${file.size}:${file.lastModified}`;
  }

  /**
   * Registers a list of files or file-path pairs into the resolver.
   */
  addFiles(files: (File | { file: File; path: string })[] | FileList | Map<string, File>): void {
    if (files instanceof Map) {
      files.forEach((file, path) => this._registerSingleFile(file, path));
      return;
    }

    const arr = Array.isArray(files) ? files : Array.from(files);
    for (const item of arr) {
      if ('file' in item && 'path' in item) {
        this._registerSingleFile(item.file, item.path);
      } else {
        const file = item as File;
        const relPath = (file as any).webkitRelativePath || file.name;
        this._registerSingleFile(file, relPath);
      }
    }
  }

  private _registerSingleFile(file: File, relativePath: string): void {
    const fileId = this.generateFileId(file, relativePath);
    this._fileById.set(fileId, file);
    this._idByFile.set(file, fileId);

    // Register with textureLibrary as well
    textureLibrary.registerFile(fileId, file);

    const normPath = relativePath.toLowerCase().replace(/\\/g, '/').replace(/^\.?\//, '');
    this._pathRegistry.set(normPath, file);

    // Also register sub-paths (e.g. "textures/circuit/diff.png" -> "circuit/diff.png")
    const segments = normPath.split('/');
    for (let i = 1; i < segments.length; i++) {
      const subPath = segments.slice(i).join('/');
      if (!this._pathRegistry.has(subPath)) {
        this._pathRegistry.set(subPath, file);
      }
    }

    // Basename (e.g. "diff.png")
    const baseName = segments[segments.length - 1];
    if (!this._pathRegistry.has(baseName)) {
      this._pathRegistry.set(baseName, file);
    }

    // Basename without extension (e.g. "diff")
    const dotIdx = baseName.lastIndexOf('.');
    if (dotIdx > 0) {
      const stem = baseName.substring(0, dotIdx);
      if (!this._pathRegistry.has(stem)) {
        this._pathRegistry.set(stem, file);
      }
    }
  }

  getFileById(id: string): File | undefined {
    return this._fileById.get(id);
  }

  getIdForFile(file: File): string | undefined {
    return this._idByFile.get(file);
  }

  getAllRegisteredFiles(): File[] {
    return Array.from(this._fileById.values());
  }

  /**
   * Creates a configured THREE.LoadingManager with URL modifier and TGALoader handler.
   */
  createLoadingManager(
    onProgress?: (url: string, loaded: number, total: number) => void
  ): THREE.LoadingManager {
    const manager = new THREE.LoadingManager();

    // Register TGALoader for .tga textures
    manager.addHandler(/\.tga$/i, new TGALoader(manager));

    if (onProgress) {
      manager.onProgress = (url, loaded, total) => {
        onProgress(url, loaded, total);
      };
    }

    manager.setURLModifier((rawUrl: string) => {
      // Ignore data: and blob: URLs that we didn't initiate
      if (rawUrl.startsWith('data:') || (rawUrl.startsWith('blob:') && this._blobUrls.has(rawUrl))) {
        return rawUrl;
      }

      this._requestedUrls.add(rawUrl);

      // Clean the requested path: decode URI, normalize slashes, strip Windows drive letters
      let cleanUrl = rawUrl;
      try {
        cleanUrl = decodeURIComponent(rawUrl);
      } catch { /* ignore */ }

      cleanUrl = cleanUrl.replace(/\\/g, '/');
      // Strip leading drive letters like C:/, D:/
      cleanUrl = cleanUrl.replace(/^[a-zA-Z]:\/?/, '');
      cleanUrl = cleanUrl.replace(/^\.?\//, '');

      const lowerUrl = cleanUrl.toLowerCase();

      // Check for unsupported format
      for (const ext of UNSUPPORTED_EXTENSIONS) {
        if (lowerUrl.endsWith(ext)) {
          this._unsupportedFiles.add(cleanUrl);
          this._logs.push({
            requested: rawUrl,
            resolved: false,
            unsupported: true,
          });
          showToast(`Unsupported texture format: ${cleanUrl}`, 'error');
          return rawUrl;
        }
      }

      // Try progressive lookup
      let matchedFile: File | undefined = undefined;

      // 1. Full normalized path match
      if (this._pathRegistry.has(lowerUrl)) {
        matchedFile = this._pathRegistry.get(lowerUrl);
      }

      // 2. Suffix sub-paths
      if (!matchedFile) {
        const segments = lowerUrl.split('/');
        for (let i = 0; i < segments.length; i++) {
          const sub = segments.slice(i).join('/');
          if (this._pathRegistry.has(sub)) {
            matchedFile = this._pathRegistry.get(sub);
            break;
          }
        }
      }

      // 3. Basename match
      const lastSlash = lowerUrl.lastIndexOf('/');
      const baseName = lastSlash >= 0 ? lowerUrl.substring(lastSlash + 1) : lowerUrl;
      if (!matchedFile && this._pathRegistry.has(baseName)) {
        matchedFile = this._pathRegistry.get(baseName);
      }

      // 4. Basename without extension fallback
      const dotIdx = baseName.lastIndexOf('.');
      if (!matchedFile && dotIdx > 0) {
        const stem = baseName.substring(0, dotIdx);
        if (this._pathRegistry.has(stem)) {
          matchedFile = this._pathRegistry.get(stem);
        }
      }

      if (matchedFile) {
        this._resolvedUrls.add(rawUrl);
        this._missingUrls.delete(rawUrl);

        let blobUrl = this._blobUrlByFile.get(matchedFile);
        if (!blobUrl) {
          blobUrl = URL.createObjectURL(matchedFile);
          this._blobUrls.add(blobUrl);
          this._blobUrlByFile.set(matchedFile, blobUrl);
        }

        const fileId = this._idByFile.get(matchedFile);
        this._logs.push({
          requested: rawUrl,
          resolvedAs: matchedFile.name,
          resolved: true,
          fileId,
        });

        return blobUrl;
      }

      // Not resolved
      this._missingUrls.add(rawUrl);
      this._logs.push({
        requested: rawUrl,
        resolved: false,
      });

      return rawUrl;
    });

    return manager;
  }

  getReportData(): TextureReportData {
    const missing: string[] = [];
    this._missingUrls.forEach(url => {
      // Extract clean basename for user display
      const clean = url.replace(/\\/g, '/').replace(/^[a-zA-Z]:\/?/, '');
      const parts = clean.split('/');
      missing.push(parts[parts.length - 1] || clean);
    });

    const resolvedIds = Array.from(this._resolvedUrls).map(url => {
      const entry = this._logs.find(l => l.requested === url && l.resolved && l.fileId);
      return entry?.fileId;
    }).filter(Boolean) as string[];

    // Estimate memory based on resolved files (assuming average dimensions if not yet decoded)
    let totalBytes = 0;
    const uniqueFiles = new Set<File>();
    for (const id of resolvedIds) {
      const f = this._fileById.get(id);
      if (f) uniqueFiles.add(f);
    }
    // Approximate memory per texture file (~2048x2048 default = 22 MB)
    for (const _f of uniqueFiles) {
      totalBytes += estimateTextureMemory(2048, 2048);
    }

    return {
      requestedCount: this._requestedUrls.size,
      resolvedCount: this._resolvedUrls.size,
      missingFiles: Array.from(new Set(missing)),
      unsupportedFiles: Array.from(this._unsupportedFiles),
      totalMemoryBytes: totalBytes,
      allResolvedFileIds: resolvedIds,
    };
  }

  getResolverLogs(): ResolverLogEntry[] {
    return [...this._logs];
  }

  /**
   * Resets resolver state and revokes all created blob URLs.
   */
  clear(): void {
    this._blobUrls.forEach(url => {
      try {
        URL.revokeObjectURL(url);
      } catch { /* ignore */ }
    });
    this._blobUrls.clear();
    this._blobUrlByFile.clear();
    this._pathRegistry.clear();
    this._fileById.clear();
    this._idByFile.clear();
    this._logs = [];
    this._requestedUrls.clear();
    this._resolvedUrls.clear();
    this._missingUrls.clear();
    this._unsupportedFiles.clear();
  }
}

export const textureResolver = TextureResolver.getInstance();

