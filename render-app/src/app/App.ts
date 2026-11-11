import * as THREE from 'three';
import { ViewportRenderer } from '../core/ViewportRenderer';
import { SceneManager } from '../core/SceneManager';
import { EnvironmentManager } from '../core/EnvironmentManager';
import { CameraManager } from '../core/CameraManager';
import { GizmoManager } from '../core/GizmoManager';
import { importFBX, addTexturesAndReparse, hasCachedFBX } from '../import/FBXImporter';
import { centerAndNormalize, disposeObject } from '../import/ModelUtils';
import { OfflineRenderer } from '../render/OfflineRenderer';
import { Panel } from '../ui/Panel';
import { LoadingOverlay } from '../ui/LoadingOverlay';
import { Toolbar } from '../ui/Toolbar';
import { TextureReport } from '../ui/TextureReport';
import { textureLibrary } from '../textures/TextureLibrary';
import { textureResolver } from '../textures/TextureResolver';
import { getUVCheckerTexture, formatBytes } from '../textures/TextureProcessing';
import { appState } from './state';
import { commandStack } from './commands';
import { showToast } from '../ui/toast';

async function extractDroppedFiles(dataTransfer: DataTransfer): Promise<{ file: File; path: string }[]> {
  const items = dataTransfer.items;
  const result: { file: File; path: string }[] = [];
  const queue: { entry: any; path: string }[] = [];

  for (let i = 0; i < items.length; i++) {
    const entry = items[i].webkitGetAsEntry?.();
    if (entry) {
      queue.push({ entry, path: '' });
    } else {
      const f = items[i].getAsFile();
      if (f) result.push({ file: f, path: f.name });
    }
  }

  while (queue.length > 0) {
    const { entry, path } = queue.shift()!;
    if (entry.isFile) {
      await new Promise<void>((resolve) => {
        entry.file((file: File) => {
          const fullPath = path ? `${path}/${file.name}` : file.name;
          result.push({ file, path: fullPath });
          resolve();
        }, () => resolve());
      });
    } else if (entry.isDirectory) {
      const dirReader = entry.createReader();
      const entries = await new Promise<any[]>((resolve) => {
        const readEntries: any[] = [];
        const readBatch = () => {
          dirReader.readEntries((batch: any[]) => {
            if (batch.length === 0) {
              resolve(readEntries);
            } else {
              readEntries.push(...batch);
              readBatch();
            }
          }, () => resolve(readEntries));
        };
        readBatch();
      });

      const nextPath = path ? `${path}/${entry.name}` : entry.name;
      for (const child of entries) {
        queue.push({ entry: child, path: nextPath });
      }
    }
  }

  return result;
}

export class App {
  private _viewportRenderer: ViewportRenderer;
  private _sceneManager: SceneManager;
  private _envManager: EnvironmentManager;
  private _cameraManager: CameraManager;
  private _gizmoManager: GizmoManager;
  private _panel: Panel;
  private _loading: LoadingOverlay;
  private _toolbar: Toolbar;
  private _textureReport: TextureReport;
  private _offlineRenderer: OfflineRenderer | null = null;
  private _isRendering = false;
  private _currentModel: THREE.Group | null = null;

  // Safe-frame overlay & mini axes
  private _safeFrame: HTMLElement;
  private _axesCanvas: HTMLCanvasElement;

  // Raycaster for material picking
  private _raycaster = new THREE.Raycaster();
  private _mousePos = new THREE.Vector2();

  // Debug state
  private _uvCheckerActive = false;
  private _savedMapsBeforeChecker: Map<THREE.MeshStandardMaterial, THREE.Texture | null> = new Map();

  constructor(appContainer: HTMLElement) {
    // ---- Layout & DOM ----
    const toolbar = new Toolbar();
    this._toolbar = toolbar;

    const mainArea = document.createElement('div');
    mainArea.id = 'main-area';
    appContainer.appendChild(mainArea);

    const viewportContainer = document.createElement('div');
    viewportContainer.id = 'viewport-container';
    mainArea.appendChild(viewportContainer);

    // Safe-frame overlay
    this._safeFrame = document.createElement('div');
    this._safeFrame.id = 'safe-frame';
    this._safeFrame.style.display = 'none';
    viewportContainer.appendChild(this._safeFrame);

    // Mini axes canvas
    this._axesCanvas = document.createElement('canvas');
    this._axesCanvas.id = 'axes-canvas';
    this._axesCanvas.width = 80;
    this._axesCanvas.height = 80;
    viewportContainer.appendChild(this._axesCanvas);

    // Panel
    this._panel = new Panel();
    mainArea.appendChild(this._panel.element);

    // Loading overlay & Texture Report
    this._loading = new LoadingOverlay();
    this._textureReport = new TextureReport();

    // ---- Core systems ----
    this._viewportRenderer = new ViewportRenderer(viewportContainer);
    textureLibrary.setRenderer(this._viewportRenderer.renderer);

    this._sceneManager = new SceneManager();
    this._panel.setSceneRoot(this._sceneManager.modelRoot);

    this._envManager = new EnvironmentManager(
      this._sceneManager.scene,
      this._viewportRenderer.renderer
    );
    this._cameraManager = new CameraManager(
      this._viewportRenderer.renderer.domElement
    );
    this._panel.setCameraManager(this._cameraManager);

    this._gizmoManager = new GizmoManager(
      this._cameraManager.camera,
      this._viewportRenderer.renderer.domElement,
      this._sceneManager.scene,
      this._cameraManager.controls
    );

    // ---- Startup ----
    this._startup();

    // ---- Texture Report callbacks ----
    this._textureReport.setCallbacks({
      onLocateFiles: () => this._toolbar.triggerAddTextures(),
    });

    // ---- Toolbar hooks ----
    this._toolbar.onImportFiles(files => this._importFiles(files));
    this._toolbar.onImportFolder(files => this._importFiles(files));
    this._toolbar.onAddTextures(files => this._addTextures(files));
    this._toolbar.onRender(() => this._toggleRender());
    this._toolbar.onModeChange(mode => this._gizmoManager.setMode(mode));
    this._toolbar.onFrame(() => this._frameModel());
    this._toolbar.onSpaceToggle(space => this._gizmoManager.setSpace(space));

    // ---- Material Picking from Viewport ----
    viewportContainer.addEventListener('pointerdown', (e) => this._onViewportClick(e));

    // ---- Keyboard shortcuts ----
    document.addEventListener('keydown', (e) => this._onKey(e));

    // ---- Drag and drop (files and nested folders) ----
    viewportContainer.addEventListener('dragover', (e) => {
      e.preventDefault();
      viewportContainer.classList.add('drag-over');
    });
    viewportContainer.addEventListener('dragleave', () => {
      viewportContainer.classList.remove('drag-over');
    });
    viewportContainer.addEventListener('drop', async (e: DragEvent) => {
      e.preventDefault();
      viewportContainer.classList.remove('drag-over');
      if (!e.dataTransfer) return;

      const dropped = await extractDroppedFiles(e.dataTransfer);
      if (dropped.length === 0) return;

      const hasFBX = dropped.some(d => d.file.name.toLowerCase().endsWith('.fbx'));
      if (hasFBX) {
        await this._importFiles(dropped);
      } else if (hasCachedFBX()) {
        await this._addTextures(dropped);
      } else {
        showToast('Please import an FBX model first or drop FBX together with textures.', 'info');
      }
    });

    // ---- HDRI change event ----
    window.addEventListener('hdri-changed', (e: Event) => {
      const detail = (e as CustomEvent).detail;
      if (detail?.url) this._envManager.loadHDRI(detail.url, detail.fileName);
    });

    // ---- Frame model event ----
    window.addEventListener('frame-model', () => this._frameModel());

    // ---- Resize observer ----
    new ResizeObserver(() => {
      const { width, height } = this._viewportRenderer.size;
      this._cameraManager.updateAspect(width, height);
      this._updateSafeFrame();
    }).observe(viewportContainer);

    appState.subscribe(() => this._updateSafeFrame());

    // ---- Debug Tools (?debug=1) ----
    this._setupDebugTools();

    // ---- Render loop ----
    this._viewportRenderer.startLoop(() => this._tick());
  }

  private async _startup(): Promise<void> {
    this._loading.show('Initializing');
    this._loading.update(0.1, 'Compiling shaders...');

    // Placeholder cube
    const cubeGeo = new THREE.BoxGeometry(1, 1, 1);
    const cubeMat = new THREE.MeshStandardMaterial({ color: 0x888888, roughness: 0.5, metalness: 0.3 });
    const cube = new THREE.Mesh(cubeGeo, cubeMat);
    cube.castShadow = true;
    cube.receiveShadow = true;
    cube.position.y = 0.5;
    cube.name = '__placeholder__';
    this._sceneManager.modelRoot.add(cube);

    // Load default HDRI
    this._loading.update(0.3, 'Loading environment...');
    await this._envManager.loadHDRI(appState.settings.environment.hdri);

    // Precompile shaders
    this._loading.update(0.7, 'Compiling shaders...');
    try {
      await this._viewportRenderer.renderer.compileAsync(
        this._sceneManager.scene,
        this._cameraManager.camera
      );
    } catch { /* compileAsync fallback */ }

    this._loading.update(1.0, 'Ready');
    setTimeout(() => this._loading.hide(), 300);
  }

  private _onViewportClick(e: PointerEvent): void {
    if (!this._panel.isPickingMode()) return;
    if (this._gizmoManager.isDragging) return;

    const dom = this._viewportRenderer.renderer.domElement;
    const rect = dom.getBoundingClientRect();
    this._mousePos.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
    this._mousePos.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;

    this._raycaster.setFromCamera(this._mousePos, this._cameraManager.camera);
    const intersects = this._raycaster.intersectObjects(this._sceneManager.modelRoot.children, true);

    for (const hit of intersects) {
      if (hit.object instanceof THREE.Mesh) {
        const mat = Array.isArray(hit.object.material) ? hit.object.material[0] : hit.object.material;
        if (mat && mat.name) {
          this._panel.selectMaterialByName(mat.name);
          this._panel.setPickingMode(false);
          showToast(`Selected material: "${mat.name}"`, 'success');
          return;
        }
      }
    }
  }

  private async _importFiles(
    files: (File | { file: File; path: string })[]
  ): Promise<void> {
    // Dispose old model
    if (this._currentModel) {
      this._gizmoManager.detach();
      disposeObject(this._currentModel);
      this._sceneManager.modelRoot.remove(this._currentModel);
      this._currentModel = null;
    }

    // Remove placeholder
    const placeholder = this._sceneManager.modelRoot.getObjectByName('__placeholder__');
    if (placeholder) {
      this._sceneManager.modelRoot.remove(placeholder);
      (placeholder as THREE.Mesh).geometry?.dispose();
    }

    this._loading.show('Importing FBX & Textures');

    try {
      const result = await importFBX(files, (stage, pct) => {
        this._loading.update(pct, stage);
      });

      this._loading.update(0.85, 'Centering model...');
      const box = centerAndNormalize(result.object);

      // Auto-fit aspect ratio if model is wide
      const size = new THREE.Vector3();
      box.getSize(size);
      if (size.x > size.y * 1.25 && appState.settings.quality.aspectRatio === '1:1') {
        appState.update(s => { s.quality.aspectRatio = '16:9'; });
      }

      this._sceneManager.modelRoot.add(result.object);
      this._currentModel = result.object;

      // Fit shadow camera & snugly frame
      this._sceneManager.fitShadowCamera(box);
      const aspect = this._getRenderAspect();
      this._cameraManager.frameModel(box, aspect);

      // Attach gizmo
      this._gizmoManager.attach(this._sceneManager.modelRoot);

      // Extract materials and update panel
      const matNames = this._collectMaterialNames(result.object);
      this._panel.setSceneRoot(this._sceneManager.modelRoot);
      this._panel.updateMaterials(matNames);

      // Surface texture report banner
      this._textureReport.show(result.report);

      // Compile shaders
      this._loading.update(0.95, 'Compiling shaders...');
      try {
        await this._viewportRenderer.renderer.compileAsync(
          this._sceneManager.scene,
          this._cameraManager.camera
        );
      } catch { /* ignore */ }

      this._loading.hide();
      showToast(`Loaded: ${result.fbxFileName}`, 'success');
    } catch (err) {
      this._loading.hide();
      console.error('Import failed:', err);
      showToast(`Import failed: ${(err as Error).message}`, 'error', 6000);
    }
  }

  private async _addTextures(
    files: (File | { file: File; path: string })[]
  ): Promise<void> {
    if (!hasCachedFBX() || !this._currentModel) {
      showToast('No model loaded in memory to add textures to.', 'info');
      return;
    }

    this._loading.show('Adding textures & re-parsing...');

    try {
      const result = await addTexturesAndReparse(files, (stage, pct) => {
        this._loading.update(pct, stage);
      });

      // Preserve previous model transform
      result.object.position.copy(this._currentModel.position);
      result.object.quaternion.copy(this._currentModel.quaternion);
      result.object.scale.copy(this._currentModel.scale);
      result.object.updateMatrixWorld(true);

      // Dispose old model
      this._gizmoManager.detach();
      disposeObject(this._currentModel);
      this._sceneManager.modelRoot.remove(this._currentModel);

      // Insert new model
      this._sceneManager.modelRoot.add(result.object);
      this._currentModel = result.object;
      this._gizmoManager.attach(this._sceneManager.modelRoot);

      // Update panel materials
      const matNames = this._collectMaterialNames(result.object);
      this._panel.setSceneRoot(this._sceneManager.modelRoot);
      this._panel.updateMaterials(matNames);

      // Update texture report
      this._textureReport.show(result.report);

      this._loading.hide();
      showToast(`Textures resolved! (${result.report.resolvedCount} found, ${result.report.missingFiles.length} missing)`, 'success');
    } catch (err) {
      this._loading.hide();
      console.error('Add textures failed:', err);
      showToast(`Failed to add textures: ${(err as Error).message}`, 'error');
    }
  }

  private _collectMaterialNames(root: THREE.Object3D): string[] {
    const set = new Set<string>();
    root.traverse(child => {
      if (child instanceof THREE.Mesh) {
        const mats = Array.isArray(child.material) ? child.material : [child.material];
        for (const m of mats) {
          if (m.name) set.add(m.name);
        }
      }
    });
    return Array.from(set);
  }

  private async _toggleRender(): Promise<void> {
    if (this._isRendering) {
      this._offlineRenderer?.cancel();
      this._isRendering = false;
      this._toolbar.setRenderState(false);
      this._gizmoManager.setVisible(true);
      this._viewportRenderer.startLoop(() => this._tick());
      this._loading.hide();
      return;
    }

    this._isRendering = true;
    this._toolbar.setRenderState(true);
    this._gizmoManager.setVisible(false);
    this._viewportRenderer.stopLoop();
    this._offlineRenderer = new OfflineRenderer();

    this._loading.show('Rendering', true, () => {
      this._offlineRenderer?.cancel();
      this._isRendering = false;
      this._toolbar.setRenderState(false);
      this._gizmoManager.setVisible(true);
      this._viewportRenderer.startLoop(() => this._tick());
      this._loading.hide();
    });

    await this._offlineRenderer.render(
      this._viewportRenderer.renderer,
      this._sceneManager.scene,
      this._cameraManager.activeCamera,
      (tile, total, pct) => {
        this._loading.update(pct, `Tile ${tile} / ${total}`);
      },
      () => {
        this._isRendering = false;
        this._toolbar.setRenderState(false);
        this._gizmoManager.setVisible(true);
        this._viewportRenderer.startLoop(() => this._tick());
        this._loading.hide();
        showToast('Render complete! Check your downloads.', 'success', 5000);
      },
      (err) => {
        this._isRendering = false;
        this._toolbar.setRenderState(false);
        this._gizmoManager.setVisible(true);
        this._viewportRenderer.startLoop(() => this._tick());
        this._loading.hide();
        showToast(`Render error: ${err.message}`, 'error', 8000);
      }
    );
  }

  private _frameModel(): void {
    if (this._currentModel) {
      const box = new THREE.Box3().setFromObject(this._sceneManager.modelRoot);
      const aspect = this._getRenderAspect();
      this._cameraManager.frameModel(box, aspect);
    }
  }

  private _getRenderAspect(): number {
    const q = appState.settings.quality;
    if (q.resolution === 'custom') {
      return q.customWidth / q.customHeight;
    }
    const ratioMap: Record<string, [number, number]> = {
      '1:1': [1, 1], '16:9': [16, 9], '4:3': [4, 3], '3:2': [3, 2]
    };
    const [w, h] = ratioMap[q.aspectRatio] ?? [16, 9];
    return w / h;
  }

  private _onKey(e: KeyboardEvent): void {
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement || e.target instanceof HTMLTextAreaElement) return;

    switch (e.key.toLowerCase()) {
      case 'w':
        this._gizmoManager.setMode('translate');
        this._toolbar.setActiveMode('translate');
        break;
      case 'e':
        this._gizmoManager.setMode('rotate');
        this._toolbar.setActiveMode('rotate');
        break;
      case 'r':
        this._gizmoManager.setMode('scale');
        this._toolbar.setActiveMode('scale');
        break;
      case 'f':
        this._frameModel();
        break;
      case 'z':
        if (e.ctrlKey && e.shiftKey) {
          commandStack.redo();
        } else if (e.ctrlKey) {
          commandStack.undo();
        }
        break;
      case 'control':
        this._gizmoManager.toggleSnap(true);
        break;
    }
  }

  private _tick(): void {
    this._cameraManager.update();
    this._drawAxes();
    this._viewportRenderer.renderer.render(
      this._sceneManager.scene,
      this._cameraManager.camera
    );
  }

  private _updateSafeFrame(): void {
    const container = document.getElementById('viewport-container');
    if (!container) return;
    const vw = container.clientWidth;
    const vh = container.clientHeight;

    const q = appState.settings.quality;
    let aspectW = 1, aspectH = 1;

    if (q.resolution === 'custom') {
      aspectW = q.customWidth;
      aspectH = q.customHeight;
    } else {
      const ratioMap: Record<string, [number, number]> = {
        '1:1': [1, 1], '16:9': [16, 9], '4:3': [4, 3], '3:2': [3, 2]
      };
      [aspectW, aspectH] = ratioMap[q.aspectRatio] ?? [1, 1];
    }

    const aspect = aspectW / aspectH;
    let fw: number, fh: number;
    if (vw / vh > aspect) {
      fh = vh;
      fw = fh * aspect;
    } else {
      fw = vw;
      fh = fw / aspect;
    }

    this._safeFrame.style.display = 'block';
    this._safeFrame.style.width = `${fw}px`;
    this._safeFrame.style.height = `${fh}px`;
    this._safeFrame.style.left = `${(vw - fw) / 2}px`;
    this._safeFrame.style.top = `${(vh - fh) / 2}px`;
  }

  private _drawAxes(): void {
    const cam = this._cameraManager.camera;
    const ctx = this._axesCanvas.getContext('2d')!;
    const size = 80;
    ctx.clearRect(0, 0, size, size);

    const cx = size / 2;
    const cy = size / 2;
    const r = 28;

    const mat = new THREE.Matrix4().extractRotation(cam.matrixWorldInverse);
    const dirs: [THREE.Vector3, string, string][] = [
      [new THREE.Vector3(1, 0, 0), '#e05252', 'X'],
      [new THREE.Vector3(0, 1, 0), '#52c052', 'Y'],
      [new THREE.Vector3(0, 0, 1), '#5280e0', 'Z'],
    ];

    const projected = dirs.map(([v, color, label]) => {
      const vv = v.clone().applyMatrix4(mat);
      return { vv, color, label };
    }).sort((a, b) => a.vv.z - b.vv.z);

    projected.forEach(({ vv, color, label }) => {
      const ex = cx + vv.x * r;
      const ey = cy - vv.y * r;
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(ex, ey);
      ctx.strokeStyle = color;
      ctx.lineWidth = 2;
      ctx.stroke();
      ctx.fillStyle = color;
      ctx.font = 'bold 10px sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, ex + (ex - cx) * 0.3, ey + (ey - cy) * 0.3);
    });

    ctx.beginPath();
    ctx.arc(cx, cy, 3, 0, Math.PI * 2);
    ctx.fillStyle = '#ccc';
    ctx.fill();
  }

  /**
   * Debug tools implementation (§7)
   */
  private _setupDebugTools(): void {
    const isDebug = window.location.search.includes('debug=1');

    (window as any).__RENDER_DEBUG__ = {
      toggleUVChecker: () => {
        this._uvCheckerActive = !this._uvCheckerActive;
        const checkerTex = getUVCheckerTexture();

        this._sceneManager.modelRoot.traverse(child => {
          if (child instanceof THREE.Mesh) {
            const mats = Array.isArray(child.material) ? child.material : [child.material];
            mats.forEach(m => {
              if (m instanceof THREE.MeshStandardMaterial) {
                if (this._uvCheckerActive) {
                  this._savedMapsBeforeChecker.set(m, m.map);
                  m.map = checkerTex;
                } else {
                  m.map = this._savedMapsBeforeChecker.get(m) ?? null;
                }
                m.needsUpdate = true;
              }
            });
          }
        });
        showToast(`UV Checker: ${this._uvCheckerActive ? 'ON' : 'OFF'}`, 'info');
      },

      getResolverLog: () => {
        console.table(textureResolver.getResolverLogs());
        return textureResolver.getResolverLogs();
      },

      getTextureInspectorTable: () => {
        const table: any[] = [];
        this._sceneManager.modelRoot.traverse(child => {
          if (child instanceof THREE.Mesh) {
            const mats = Array.isArray(child.material) ? child.material : [child.material];
            mats.forEach(m => {
              if (m instanceof THREE.MeshStandardMaterial) {
                table.push({
                  material: m.name,
                  map: m.map?.name || '(none)',
                  mapColorSpace: m.map?.colorSpace,
                  normalMap: m.normalMap?.name || '(none)',
                  roughnessMap: m.roughnessMap?.name || '(none)',
                  metalnessMap: m.metalnessMap?.name || '(none)',
                  aoMap: m.aoMap?.name || '(none)',
                  aoChannel: m.aoMap?.channel,
                  emissiveMap: m.emissiveMap?.name || '(none)',
                  alphaMap: m.alphaMap?.name || '(none)',
                });
              }
            });
          }
        });
        console.table(table);
        return table;
      },

      getMemoryInfo: () => {
        const mem = this._viewportRenderer.renderer.info.memory;
        console.log('Renderer Memory:', mem);
        return mem;
      },
    };

    if (isDebug) {
      console.log('🐞 Debug tools active! Access window.__RENDER_DEBUG__:');
      console.log('  toggleUVChecker()');
      console.log('  getResolverLog()');
      console.log('  getTextureInspectorTable()');
      console.log('  getMemoryInfo()');
    }
  }
}
