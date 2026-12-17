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
import { getRenderAspect, getOutputSize } from '../render/output';
import { ViewportOverlay, ShadingMode } from '../ui/ViewportOverlay';
import type { ViewPreset } from '../core/CameraManager';
import { GraphEditor } from '../ui/GraphEditor';
import { RenderView } from '../ui/RenderView';
import { graphBaker } from '../graph/GraphBaker';
import { MaterialBall } from '../graph/MaterialBall';
import { syncAllMaterials } from '../textures/TextureSlots';
import type { PathTraceEngine, PathTraceSource } from '../pathtrace/PathTraceEngine';
import type { PathTraceViewport } from '../pathtrace/PathTraceViewport';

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
  private _offlineRenderer: { cancel(): void } | null = null;
  private _isRendering = false;
  private _currentModel: THREE.Group | null = null;

  // Safe-frame overlay & mini axes
  private _safeFrame: HTMLElement;
  private _axesCanvas: HTMLCanvasElement;

  // Navigation axes gizmo (clickable)
  private _axesMatrix = new THREE.Matrix4();
  private _axesDirs: [THREE.Vector3, string, string, ViewPreset | null][] = [
    [new THREE.Vector3(1, 0, 0), '#ff5c5c', 'X', 'right'],
    [new THREE.Vector3(0, 1, 0), '#7bd65c', 'Y', 'top'],
    [new THREE.Vector3(0, 0, 1), '#5c9dff', 'Z', 'front'],
    [new THREE.Vector3(-1, 0, 0), '#ff5c5c', '', 'left'],
    [new THREE.Vector3(0, -1, 0), '#7bd65c', '', null],
    [new THREE.Vector3(0, 0, -1), '#5c9dff', '', 'back'],
  ];
  private _axesHits: { x: number; y: number; view: ViewPreset }[] = [];
  private _axesHover = -1;
  private _tmpVec = new THREE.Vector3();

  // Viewport UI
  private _overlay: ViewportOverlay;
  private _shading: ShadingMode = 'lit';
  private _shadingMaterials: Record<Exclude<ShadingMode, 'lit' | 'path'>, THREE.Material>;
  private _graphEditor: GraphEditor;
  private _renderView = new RenderView();
  private _ball: MaterialBall | null = null;

  // Path tracer, created on first use. "Stale" after a GPU reset: its textures are gone.
  private _pathTracer: { engine: PathTraceEngine; live: PathTraceViewport } | null = null;
  private _pathTracerLoading: Promise<void> | null = null;
  private _pathTracerStale = false;
  private _showSafeFrame = true;
  private _pickTip: HTMLElement;
  private _overrideBackdrop = new THREE.Color(0x2b2f36);
  private _pointerDown: { x: number; y: number } | null = null;
  private _hoverQueued = false;
  private _stat = { frames: 0, last: performance.now(), tris: 0, calls: 0 };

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
    const column = document.createElement('div');
    column.id = 'viewport-column';
    column.appendChild(viewportContainer);
    mainArea.appendChild(column);

    // Safe-frame overlay
    this._safeFrame = document.createElement('div');
    this._safeFrame.id = 'safe-frame';
    this._safeFrame.style.display = 'none';
    viewportContainer.appendChild(this._safeFrame);

    // Mini axes canvas
    this._axesCanvas = document.createElement('canvas');
    this._axesCanvas.id = 'axes-canvas';
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    this._axesCanvas.width = 96 * dpr;
    this._axesCanvas.height = 96 * dpr;
    this._axesCanvas.title = 'Click an axis to look along it';
    viewportContainer.appendChild(this._axesCanvas);

    this._pickTip = document.createElement('div');
    this._pickTip.className = 'pick-tip';
    this._pickTip.hidden = true;
    viewportContainer.appendChild(this._pickTip);

    const checker = getUVCheckerTexture();
    checker.repeat.set(2, 2);
    this._shadingMaterials = {
      clay: new THREE.MeshStandardMaterial({ color: 0xb8b4ae, roughness: 0.65, metalness: 0 }),
      wire: new THREE.MeshBasicMaterial({ color: 0x9fd0ff, wireframe: true }),
      uv: new THREE.MeshBasicMaterial({ map: checker }),
    };

    // Panel
    this._panel = new Panel();
    mainArea.appendChild(this._panel.element);

    // Viewport overlays (view bar, stats, empty state, help)
    this._overlay = new ViewportOverlay(viewportContainer, {
      onImport: () => this._toolbar.triggerImport(),
      onImportFolder: () => (this._toolbar.element.querySelector('#folder-input') as HTMLInputElement).click(),
    });

    // Loading overlay & Texture Report
    this._loading = new LoadingOverlay();
    this._textureReport = new TextureReport();

    // ---- Core systems ----
    this._viewportRenderer = new ViewportRenderer(viewportContainer);
    textureLibrary.setRenderer(this._viewportRenderer.renderer);
    graphBaker.setRenderer(this._viewportRenderer.renderer);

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

    // ---- Material graph editor ----
    this._graphEditor = new GraphEditor({
      getMaterial: name => this._findMaterial(name),
      apply: () => {
        this._pathTracer?.live.hold();
        // During a final render the scene holds full-resolution maps; it re-syncs when done
        return this._isRendering ? Promise.resolve()
          : syncAllMaterials(this._sceneManager.modelRoot, appState.settings.textures.viewportMaxSize);
      },
      renderBall: name => {
        const mat = this._findMaterial(name);
        if (!mat || this._isRendering || this._viewportRenderer.contextLost) return null;
        this._ball ??= new MaterialBall(this._viewportRenderer.renderer);
        return this._ball.render(mat, this._sceneManager.scene.environment, appState.settings.environment.intensity);
      },
      onVisibility: open => {
        this._toolbar.setGraphOpen(open);
        const edited = Object.values(appState.settings.textures.byMaterial).some(m => m.graph);
        this._overlay.setEmptyState(!open && !this._currentModel && !edited);
      },
    });
    column.appendChild(this._graphEditor.element);

    // ---- GPU context loss / restore ----
    this._setupContextLossHandling(viewportContainer);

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
    this._toolbar.onHelp(() => this._overlay.toggleHelp());
    this._toolbar.onTogglePanel(() => this._panel.toggleCollapsed());
    this._toolbar.onOutputClick(() => this._panel.selectTab('render'));

    this._toolbar.onToggleGraph(() => this._graphEditor.toggle());

    // ---- Panel hooks ----
    this._panel.onMaterialSelect(name => this._graphEditor.setMaterial(name));
    this._panel.onOpenGraph(() => this._graphEditor.open());
    this._panel.onRender(() => this._toggleRender());
    this._panel.onFrame(() => this._frameModel());
    this._panel.onViewPreset(v => this._cameraManager.setView(v));
    this._panel.onPickModeToggle(active => {
      if (active) showToast('Click the model to select its material. Esc to cancel.', 'info', 3000);
      else this._pickTip.hidden = true;
    });

    // ---- Viewport overlay hooks ----
    this._overlay.onShading(m => { this._shading = m; });
    this._overlay.onView(v => this._cameraManager.setView(v));
    this._overlay.onSafeFrame(on => { this._showSafeFrame = on; this._updateSafeFrame(); });

    // ---- Axes gizmo: hover + click to snap view ----
    this._axesCanvas.addEventListener('pointermove', e => {
      const idx = this._hitAxes(e);
      this._axesHover = idx;
      this._axesCanvas.style.cursor = idx >= 0 ? 'pointer' : 'default';
    });
    this._axesCanvas.addEventListener('pointerleave', () => { this._axesHover = -1; });
    this._axesCanvas.addEventListener('click', e => {
      const idx = this._hitAxes(e);
      if (idx >= 0) this._cameraManager.setView(this._axesHits[idx].view);
    });

    // ---- Material Picking from Viewport (click, not drag, so orbiting still works) ----
    const canvas = this._viewportRenderer.renderer.domElement;
    canvas.addEventListener('pointerdown', (e) => { this._pointerDown = { x: e.clientX, y: e.clientY }; });
    canvas.addEventListener('pointerup', (e) => {
      const d = this._pointerDown;
      this._pointerDown = null;
      if (d && Math.hypot(e.clientX - d.x, e.clientY - d.y) < 5) this._onViewportClick(e);
    });
    canvas.addEventListener('pointermove', (e) => this._onViewportHover(e));
    canvas.addEventListener('pointerleave', () => { this._pickTip.hidden = true; });

    // ---- Keyboard shortcuts ----
    document.addEventListener('keydown', (e) => this._onKey(e));
    // Snap is "hold Ctrl": it used to switch on and never switch off
    document.addEventListener('keyup', (e) => {
      if (e.key === 'Control' || e.key === 'Meta') this._gizmoManager.toggleSnap(false);
    });
    window.addEventListener('blur', () => this._gizmoManager.toggleSnap(false));

    // ---- Drag and drop (files and nested folders) ----
    viewportContainer.addEventListener('dragover', (e) => {
      e.preventDefault();
      viewportContainer.classList.add('drag-over');
    });
    viewportContainer.addEventListener('dragleave', (e: DragEvent) => {
      if (e.relatedTarget && viewportContainer.contains(e.relatedTarget as Node)) return;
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
      if (detail?.url) this._envManager.loadHDRI(detail.url, detail.fileName).then(() => this._graphEditor.refreshBall());
    });

    // ---- Frame model event ----
    window.addEventListener('frame-model', () => this._frameModel());

    // ---- Resize observer ----
    new ResizeObserver(() => {
      const { width, height } = this._viewportRenderer.size;
      this._cameraManager.updateAspect(width, height);
      this._updateSafeFrame();
    }).observe(viewportContainer);

    appState.subscribe(() => {
      this._pathTracer?.live.hold();
      this._updateSafeFrame();
      this._toolbar.setOutputSummary(this._outputLabel());
    });
    this._toolbar.setOutputSummary(this._outputLabel());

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
    const cubeMat = new THREE.MeshPhysicalMaterial({ name: 'Default', color: 0x888888, roughness: 0.5, metalness: 0.3 });
    const cube = new THREE.Mesh(cubeGeo, cubeMat);
    cube.castShadow = true;
    cube.receiveShadow = true;
    cube.position.y = 0.5;
    cube.name = '__placeholder__';
    this._sceneManager.modelRoot.add(cube);
    this._panel.updateMaterials([cubeMat.name]); // so graphs can be tried without a model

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

  private _setupContextLossHandling(container: HTMLElement): void {
    const banner = document.createElement('div');
    banner.className = 'vp-alert';
    banner.setAttribute('role', 'alert');
    banner.hidden = true;
    container.appendChild(banner);
    let giveUpTimer = 0;

    this._viewportRenderer.onContextLost(() => {
      this._pathTracerStale = true;
      // An offline render can't continue without the GPU; it will report the error itself.
      if (this._isRendering) this._offlineRenderer?.cancel();
      banner.hidden = false;
      banner.innerHTML = `<span class="spinner"></span><span>The graphics driver reset. Recovering the viewport…</span>`;
      window.clearTimeout(giveUpTimer);
      giveUpTimer = window.setTimeout(() => {
        if (!this._viewportRenderer.contextLost) return;
        banner.innerHTML = `<span>The GPU did not recover. Reloading the page will restart the app (unsaved changes are lost).</span>
          <button class="btn btn-sm btn-primary" data-act="reload">Reload</button>`;
        banner.querySelector('[data-act="reload"]')?.addEventListener('click', () => location.reload());
      }, 6000);
    });

    this._viewportRenderer.onContextRestored(() => {
      window.clearTimeout(giveUpTimer);
      try {
        this._envManager.rebuildAfterContextRestore();
        graphBaker.invalidate();
        syncAllMaterials(this._sceneManager.modelRoot, appState.settings.textures.viewportMaxSize)
          .then(() => this._graphEditor.refreshBall());
        banner.hidden = true;
        showToast('Viewport recovered after a graphics driver reset.', 'success');
      } catch (err) {
        console.error('Context restore failed:', err);
        banner.innerHTML = `<span>Could not rebuild the viewport after a GPU reset.</span>
          <button class="btn btn-sm btn-primary" data-act="reload">Reload</button>`;
        banner.querySelector('[data-act="reload"]')?.addEventListener('click', () => location.reload());
      }
    });
  }

  private _pickMaterialAt(e: PointerEvent | MouseEvent): string | null {
    const dom = this._viewportRenderer.renderer.domElement;
    const rect = dom.getBoundingClientRect();
    this._mousePos.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
    this._mousePos.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;

    this._raycaster.setFromCamera(this._mousePos, this._cameraManager.camera);
    const intersects = this._raycaster.intersectObjects(this._sceneManager.modelRoot.children, true);
    for (const hit of intersects) {
      if (!(hit.object instanceof THREE.Mesh) || !hit.object.visible) continue;
      const mats = Array.isArray(hit.object.material) ? hit.object.material : [hit.object.material];
      // Multi-material meshes: use the face's group material, not always material[0]
      const mat = mats[hit.face?.materialIndex ?? 0] ?? mats[0];
      if (mat?.name) return mat.name;
    }
    return null;
  }

  private _onViewportClick(e: PointerEvent): void {
    if (!this._panel.isPickingMode() || this._gizmoManager.isDragging) return;
    const name = this._pickMaterialAt(e);
    if (name) {
      this._panel.selectMaterialByName(name);
      this._panel.setPickingMode(false);
      this._pickTip.hidden = true;
      showToast(`Selected material "${name}"`, 'success', 2500);
    }
  }

  /** In pick mode, show the material name under the cursor before clicking. */
  private _onViewportHover(e: PointerEvent): void {
    if (!this._panel.isPickingMode() || e.buttons !== 0) {
      if (!this._pickTip.hidden && !this._panel.isPickingMode()) this._pickTip.hidden = true;
      return;
    }
    if (this._hoverQueued) return;
    this._hoverQueued = true;
    requestAnimationFrame(() => {
      this._hoverQueued = false;
      const name = this._pickMaterialAt(e);
      const rect = (this._pickTip.parentElement as HTMLElement).getBoundingClientRect();
      this._pickTip.hidden = !name;
      if (name) {
        this._pickTip.textContent = name;
        this._pickTip.style.left = `${e.clientX - rect.left + 14}px`;
        this._pickTip.style.top = `${e.clientY - rect.top + 14}px`;
      }
    });
  }

  private async _importFiles(
    files: (File | { file: File; path: string })[]
  ): Promise<void> {
    if (this._isRendering) {
      showToast('Finish or cancel the current render before importing.', 'info');
      return;
    }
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
      disposeObject(placeholder);
    }

    // A previous model's gizmo edits live on modelRoot; reset them so the new model is
    // framed and shadow-fitted correctly. Old undo entries point at disposed objects.
    this._sceneManager.modelRoot.position.set(0, 0, 0);
    this._sceneManager.modelRoot.quaternion.identity();
    this._sceneManager.modelRoot.scale.set(1, 1, 1);
    this._sceneManager.modelRoot.updateMatrixWorld(true);
    commandStack.clear();

    graphBaker.releaseMatching(() => true);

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
      this._graphEditor.refresh();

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
      this._overlay.setEmptyState(false);
      this._toolbar.setHasModel(true);
      showToast(`Loaded ${result.fbxFileName}`, 'success');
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
    if (this._isRendering) {
      showToast('Finish or cancel the current render before adding textures.', 'info');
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
      this._graphEditor.refresh();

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

  private _findMaterial(name: string): THREE.MeshPhysicalMaterial | null {
    let found: THREE.MeshPhysicalMaterial | null = null;
    this._sceneManager.modelRoot.traverse(o => {
      if (found || !(o instanceof THREE.Mesh)) return;
      const mats: THREE.Material[] = Array.isArray(o.material) ? o.material : [o.material];
      found = (mats.find(m => m.name === name && m instanceof THREE.MeshPhysicalMaterial) as THREE.MeshPhysicalMaterial) ?? null;
    });
    return found;
  }

  private get _pathTraceSource(): PathTraceSource {
    return {
      modelRoot: this._sceneManager.modelRoot,
      light: this._sceneManager.mainLight,
      equirect: this._envManager.equirect,
      settings: appState.settings,
      focusTarget: this._cameraManager.controls.target,
    };
  }

  private async _ensurePathTracer(): Promise<{ engine: PathTraceEngine; live: PathTraceViewport }> {
    if (this._pathTracer && this._pathTracerStale) {
      this._pathTracer.live.dispose();
      this._pathTracer.engine.dispose();
      this._pathTracer = null;
    }
    if (!this._pathTracer) {
      this._pathTracerLoading ??= (async () => {
        const m = await import('../pathtrace');
        const engine = new m.PathTraceEngine(this._viewportRenderer.renderer);
        this._pathTracer = { engine, live: new m.PathTraceViewport(this._viewportRenderer.renderer, engine) };
        this._pathTracerStale = false;
      })().finally(() => { this._pathTracerLoading = null; });
      await this._pathTracerLoading;
    }
    return this._pathTracer!;
  }

  private async _renderPathTraced(): Promise<void> {
    const view = this._renderView;
    const { w, h } = getOutputSize(appState.settings);
    this._beginRender();
    let job: { cancel(): void; finishNow(): void } | null = null;
    let wanted: 'cancel' | 'finishNow' | null = null; // clicked while the path tracer was still loading
    const ask = (what: 'cancel' | 'finishNow') => { wanted = what; job?.[what](); };
    this._offlineRenderer = { cancel: () => ask('cancel') };
    view.open(w, h, { finish: () => ask('finishNow'), cancel: () => ask('cancel') });

    let outcome: 'done' | 'cancelled' | 'error' = 'error';
    let errorMessage = '';
    try {
      const [{ engine }, { PathTraceRenderer }] = await Promise.all([this._ensurePathTracer(), import('../pathtrace')]);
      const renderer = new PathTraceRenderer(engine);
      job = renderer;
      if (wanted) renderer[wanted as 'cancel' | 'finishNow']();
      outcome = await renderer.render(
        this._viewportRenderer.renderer, this._sceneManager.scene, this._pathTraceSource,
        this._cameraManager.activeCamera, p => view.update(p),
      );
    } catch (err) {
      console.error('Path-traced render failed:', err);
      errorMessage = (err as Error).message;
    } finally {
      this._pathTracer?.live.restart();
      this._endRender();
    }
    if (outcome === 'done') view.done('Done. Saved as PNG to your downloads.');
    else view.dismiss();
    if (outcome === 'cancelled') showToast('Render cancelled.', 'info');
    if (outcome === 'error') showToast(`Render error: ${errorMessage || 'unknown error'}`, 'error', 8000);
  }

  private _beginRender(): void {
    this._isRendering = true;
    this._toolbar.setRenderState(true);
    this._panel.setRenderState(true);
    this._gizmoManager.setVisible(false);
    this._viewportRenderer.suspend();
  }

  private _endRender(): void {
    this._isRendering = false;
    this._offlineRenderer = null;
    this._toolbar.setRenderState(false);
    this._panel.setRenderState(false);
    this._gizmoManager.setVisible(true);
    this._viewportRenderer.startLoop(() => this._tick());
  }

  private async _toggleRender(): Promise<void> {
    if (this._isRendering) {
      // Just request cancellation; cleanup happens once, below, when render() resolves.
      // (Previously the viewport loop restarted while tiles were still rendering.)
      this._offlineRenderer?.cancel();
      this._loading.setStatus('Cancelling…');
      return;
    }

    if (appState.settings.pathTracer.engine === 'path') return this._renderPathTraced();

    this._beginRender();
    const renderer = new OfflineRenderer();
    this._offlineRenderer = renderer;

    this._loading.show('Rendering', true, () => {
      renderer.cancel();
      this._loading.setStatus('Cancelling…');
    });

    let outcome: 'done' | 'cancelled' | 'error' = 'error';
    let errorMessage = '';
    try {
      outcome = await renderer.render(
        this._viewportRenderer.renderer,
        this._sceneManager.scene,
        this._cameraManager.activeCamera,
        (tile, total, pct) => this._loading.update(pct, `Tile ${tile} / ${total}`),
        undefined,
        (err) => { errorMessage = err.message; },
      );
    } catch (err) {
      errorMessage = (err as Error).message;
    } finally {
      this._endRender();
      this._loading.hide();
    }

    if (outcome === 'done') showToast('Render complete! Check your downloads.', 'success', 5000);
    else if (outcome === 'cancelled') showToast('Render cancelled.', 'info');
    else showToast(`Render error: ${errorMessage || 'unknown error'}`, 'error', 8000);
  }

  private _frameModel(): void {
    if (this._currentModel) {
      const box = new THREE.Box3().setFromObject(this._sceneManager.modelRoot);
      const aspect = this._getRenderAspect();
      this._cameraManager.frameModel(box, aspect);
    }
  }

  private _getRenderAspect(): number {
    return getRenderAspect(appState.settings);
  }

  private _onKey(e: KeyboardEvent): void {
    if (this._renderView.isOpen) { // modal: no viewport hotkeys behind it
      if (e.key === 'Escape') this._renderView.close();
      return;
    }
    // Esc always works: close help, cancel pick mode
    if (e.key === 'Escape') {
      if (this._overlay.helpOpen) { this._overlay.hideHelp(); return; }
      if (this._panel.isPickingMode()) { this._panel.setPickingMode(false); this._pickTip.hidden = true; return; }
    }

    const t = e.target as HTMLElement | null;
    if (t instanceof HTMLInputElement || t instanceof HTMLSelectElement || t instanceof HTMLTextAreaElement || t?.isContentEditable) return;
    if (this._overlay.helpOpen) return;

    const mod = e.ctrlKey || e.metaKey; // metaKey = Cmd on macOS
    const key = e.key.toLowerCase();

    if (mod) {
      if (key === 'z') {
        e.preventDefault();
        if (e.shiftKey) commandStack.redo(); else commandStack.undo();
      } else if (key === 'y') {
        e.preventDefault();
        commandStack.redo();
      } else if (key === 'o') {
        e.preventDefault();
        this._toolbar.triggerImport();
      } else if (e.key === 'Enter') {
        e.preventDefault();
        this._toggleRender();
      }
      if (e.key === 'Control' || e.key === 'Meta') this._gizmoManager.toggleSnap(true);
      return; // don't treat Ctrl+R / Ctrl+F etc. as tool hotkeys
    }

    if (e.altKey) {
      const tabs = ['scene', 'material', 'camera', 'render'];
      const n = parseInt(e.key, 10);
      if (n >= 1 && n <= 4) { e.preventDefault(); this._panel.selectTab(tabs[n - 1]); }
      return;
    }

    // Numpad views (Blender/Maya-style)
    const numpadViews: Record<string, ViewPreset> = { Numpad0: 'persp', Numpad1: 'front', Numpad3: 'right', Numpad7: 'top' };
    if (numpadViews[e.code]) {
      e.preventDefault();
      this._cameraManager.setView(numpadViews[e.code]);
      return;
    }

    const shadingKeys: Record<string, ShadingMode> = { '4': 'wire', '5': 'clay', '6': 'lit', '7': 'uv', '8': 'path' };
    if (shadingKeys[e.key] && !e.code.startsWith('Numpad')) {
      this._overlay.setShading(shadingKeys[e.key]);
      return;
    }

    switch (key) {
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
      case 'q':
        this._toolbar.toggleSpace();
        break;
      case 'n':
        this._panel.toggleCollapsed();
        break;
      case 'g':
        this._graphEditor.toggle();
        break;
      case '?':
      case '/': // some keyboards / synthetic events report Shift+/ as '/'
        if (e.key === '?' || e.shiftKey) this._overlay.toggleHelp();
        break;
    }
  }

  private _tick(): void {
    const renderer = this._viewportRenderer.renderer;
    const scene = this._sceneManager.scene;
    const camera = this._cameraManager.camera;
    const tc = this._gizmoManager.transformControls;

    this._cameraManager.update();
    // The gizmo kept the camera it was created with, so it broke after switching to ortho
    if (tc.camera !== camera) tc.camera = camera;
    this._drawAxes();

    let trace: string | undefined;
    if (this._shading === 'path') {
      const traced = this._tickPathTraced(tc.getHelper());
      trace = traced.label;
      if (!traced.shown) renderer.render(scene, camera);
    } else if (this._shading === 'lit') {
      renderer.render(scene, camera);
      this._stat.tris = renderer.info.render.triangles;
      this._stat.calls = renderer.info.render.calls;
    } else {
      // Override pass for the model only; the gizmo is drawn on top in a second pass.
      const helper = tc.getHelper();
      const ground = this._sceneManager.groundPlane;
      const helperVis = helper.visible;
      const groundVis = ground.visible;
      const bg = scene.background;
      // overrideMaterial also hits three's internal HDRI background box, so use a neutral backdrop
      scene.background = this._overrideBackdrop;
      helper.visible = false;
      ground.visible = false; // the override would turn the invisible shadow catcher into a solid floor
      scene.overrideMaterial = this._shadingMaterials[this._shading];
      renderer.render(scene, camera);
      this._stat.tris = renderer.info.render.triangles;
      this._stat.calls = renderer.info.render.calls;
      scene.overrideMaterial = null;
      ground.visible = groundVis;
      scene.background = bg;
      helper.visible = helperVis;
      if (helperVis) {
        renderer.autoClear = false;
        renderer.render(helper, camera);
        renderer.autoClear = true;
      }
    }

    // Stats, refreshed twice a second
    this._stat.frames++;
    const now = performance.now();
    if (now - this._stat.last >= 500) {
      this._overlay.setStats({
        fps: (this._stat.frames * 1000) / (now - this._stat.last),
        triangles: this._stat.tris,
        drawCalls: this._stat.calls,
        textures: renderer.info.memory.textures,
        outputLabel: this._outputLabel(),
        trace,
      });
      this._stat.frames = 0;
      this._stat.last = now;
    }
  }

  private _tickPathTraced(gizmo: THREE.Object3D): { shown: boolean; label: string } {
    if (!this._pathTracer || this._pathTracerStale) {
      if (!this._pathTracerLoading) {
        this._ensurePathTracer().catch(err => this._livePathTracingFailed(err));
      }
      return { shown: false, label: 'Loading path tracer…' };
    }
    const { live } = this._pathTracer;
    if (this._gizmoManager.isDragging) live.hold(); // rebuild the ray-tracing structure once, at the end
    try {
      const shown = live.tick(this._pathTraceSource, this._cameraManager.camera, gizmo);
      const { compiling, samples } = live.status;
      const limit = appState.settings.pathTracer.previewSamples;
      return {
        shown,
        label: compiling ? 'Compiling path tracer…' : shown ? `<b>${samples}</b> / ${limit} samples` : 'Path tracing…',
      };
    } catch (err) {
      this._livePathTracingFailed(err);
      return { shown: false, label: '' };
    }
  }

  private _livePathTracingFailed(err: unknown): void {
    console.error('Live path tracing failed:', err);
    this._overlay.setShading('lit');
    showToast(`Live path tracing stopped: ${(err as Error).message}`, 'error', 7000);
  }

  private _outputLabel(): string {
    const { w, h } = getOutputSize(appState.settings);
    return `${w} × ${h}`;
  }

  private _updateSafeFrame(): void {
    const container = document.getElementById('viewport-container');
    if (!container) return;
    const vw = container.clientWidth;
    const vh = container.clientHeight;

    if (vw <= 0 || vh <= 0) return;
    // Same aspect the offline renderer uses (they disagreed for "custom": 1:1 vs 16:9)
    const aspect = this._getRenderAspect();
    let fw: number, fh: number;
    if (vw / vh > aspect) {
      fh = vh;
      fw = fh * aspect;
    } else {
      fw = vw;
      fh = fw / aspect;
    }

    this._safeFrame.style.display = this._showSafeFrame ? 'block' : 'none';
    this._safeFrame.style.width = `${fw}px`;
    this._safeFrame.style.height = `${fh}px`;
    this._safeFrame.style.left = `${(vw - fw) / 2}px`;
    this._safeFrame.style.top = `${(vh - fh) / 2}px`;
  }

  private _hitAxes(e: MouseEvent): number {
    const rect = this._axesCanvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    let best = -1, bestD = 11;
    this._axesHits.forEach((h, i) => {
      const d = Math.hypot(h.x - x, h.y - y);
      if (d < bestD) { bestD = d; best = i; }
    });
    return best;
  }

  private _drawAxes(): void {
    const cam = this._cameraManager.camera;
    const ctx = this._axesCanvas.getContext('2d')!;
    const size = 96;
    const dpr = this._axesCanvas.width / size;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, size, size);

    const cx = size / 2, cy = size / 2, r = 32;
    const mat = this._axesMatrix.extractRotation(cam.matrixWorldInverse);

    const items = this._axesDirs.map(([v, color, label, view]) => {
      const p = this._tmpVec.copy(v).applyMatrix4(mat);
      return { x: cx + p.x * r, y: cy - p.y * r, z: p.z, color, label, view };
    }).sort((a, b) => a.z - b.z);

    // Background disc on hover for discoverability
    ctx.beginPath();
    ctx.arc(cx, cy, r + 12, 0, Math.PI * 2);
    ctx.fillStyle = this._axesHover >= 0 ? 'rgba(255,255,255,0.06)' : 'rgba(0,0,0,0)';
    ctx.fill();

    this._axesHits = [];
    items.forEach(it => {
      const positive = it.label !== '';
      if (positive) {
        ctx.beginPath();
        ctx.moveTo(cx, cy);
        ctx.lineTo(it.x, it.y);
        ctx.strokeStyle = it.color;
        ctx.globalAlpha = 0.9;
        ctx.lineWidth = 2;
        ctx.stroke();
      }
      const hitIdx = it.view ? this._axesHits.length : -1;
      const hovered = hitIdx >= 0 && hitIdx === this._axesHover;
      ctx.globalAlpha = positive ? 1 : 0.45;
      ctx.beginPath();
      ctx.arc(it.x, it.y, positive ? (hovered ? 9 : 7.5) : (hovered ? 6.5 : 5), 0, Math.PI * 2);
      ctx.fillStyle = it.color;
      ctx.fill();
      if (hovered) {
        ctx.lineWidth = 1.5;
        ctx.strokeStyle = '#fff';
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
      if (positive) {
        ctx.fillStyle = '#10131a';
        ctx.font = '700 9px system-ui, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(it.label, it.x, it.y + 0.5);
      }
      if (it.view) this._axesHits.push({ x: it.x, y: it.y, view: it.view });
    });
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
      (window as any).__APP__ = this; // inspect UI/state from the console in debug mode only
      console.log('🐞 Debug tools active! Access window.__RENDER_DEBUG__:');
      console.log('  toggleUVChecker()');
      console.log('  getResolverLog()');
      console.log('  getTextureInspectorTable()');
      console.log('  getMemoryInfo()');
    }
  }
}
