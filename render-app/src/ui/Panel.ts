import * as THREE from 'three';
import { appState } from '../app/state';
import { CameraManager, ViewPreset } from '../core/CameraManager';
import { TextureSlotUI } from './TextureSlotUI';
import { syncAllMaterials } from '../textures/TextureSlots';
import { usesGraph } from '../graph/applyGraph';
import { escapeHtml } from './escape';
import { icon } from './icons';
import { prefs, savePrefs } from './prefs';
import { DEFAULT_SETTINGS, RenderSettings } from '../types/settings';
import { getOutputSize, MIN_OUTPUT_DIM, MAX_OUTPUT_DIM } from '../render/output';

// ---------------------------------------------------------------------------
// Settings path helpers ("light.intensity" <-> settings.light.intensity)
// ---------------------------------------------------------------------------
function getPath(obj: any, path: string): any {
  return path.split('.').reduce((o, k) => (o == null ? o : o[k]), obj);
}
function setPath(obj: any, path: string, value: unknown): void {
  const keys = path.split('.');
  const last = keys.pop()!;
  const target = keys.reduce((o, k) => o[k], obj);
  target[last] = value;
}

function fovToMM(fov: number): number {
  return Math.round(18 / Math.tan((fov * Math.PI) / 360));
}

type Option = [value: string | number, label: string];
type BindType = 'number' | 'string' | 'bool' | 'auto';

// ---------------------------------------------------------------------------
// Field markup builders. Every control carries data-bind="<settings path>" and
// is kept in sync with appState by Panel._refresh().
// ---------------------------------------------------------------------------
function slider(path: string, label: string, min: number, max: number, step: number, unit = '', hint = ''): string {
  return `
  <div class="field" data-field="${path}" ${hint ? `title="${escapeHtml(hint)}"` : ''}>
    <span class="field-label" data-reset="${path}" title="Double-click to reset">${label}</span>
    <div class="field-control slider-control">
      <input type="range" data-bind="${path}" data-type="number" min="${min}" max="${max}" step="${step}" aria-label="${label}">
      <div class="num-wrap">
        <input type="number" class="num" data-bind="${path}" data-type="number" min="${min}" max="${max}" step="${step}" aria-label="${label} value">
        ${unit ? `<span class="unit">${unit}</span>` : ''}
      </div>
    </div>
  </div>`;
}

function select(path: string, label: string, options: Option[], type: BindType = 'string'): string {
  return `
  <div class="field">
    <span class="field-label" data-reset="${path}" title="Double-click to reset">${label}</span>
    <div class="field-control">
      <select data-bind="${path}" data-type="${type}" aria-label="${label}">
        ${options.map(([v, l]) => `<option value="${v}">${l}</option>`).join('')}
      </select>
    </div>
  </div>`;
}

function segmented(path: string, label: string, options: Option[], type: BindType = 'string'): string {
  return `
  <div class="field">
    <span class="field-label">${label}</span>
    <div class="field-control segmented" role="radiogroup" data-seg="${path}" data-type="${type}">
      ${options.map(([v, l]) => `<button type="button" role="radio" data-value="${v}">${l}</button>`).join('')}
    </div>
  </div>`;
}

function toggle(path: string, label: string, hint = ''): string {
  return `
  <label class="toggle-field" ${hint ? `title="${escapeHtml(hint)}"` : ''}>
    <span>${label}</span>
    <input type="checkbox" class="switch" data-bind="${path}" data-type="bool">
  </label>`;
}

function color(path: string, label: string): string {
  return `
  <div class="field">
    <span class="field-label" data-reset="${path}" title="Double-click to reset">${label}</span>
    <div class="field-control">
      <input type="color" data-bind="${path}" data-type="string" aria-label="${label}">
      <span class="color-hex" data-hex="${path}"></span>
    </div>
  </div>`;
}

function section(id: string, title: string, body: string): string {
  const open = !prefs.closedSections.includes(id);
  return `<details class="section" data-sec="${id}" ${open ? 'open' : ''}>
    <summary>${icon('chevron', 14)}<span>${title}</span></summary>
    <div class="section-body">${body}</div>
  </details>`;
}

const TABS: { id: string; label: string; icon: string }[] = [
  { id: 'scene', label: 'Scene', icon: 'sun' },
  { id: 'material', label: 'Material', icon: 'material' },
  { id: 'camera', label: 'Camera', icon: 'camera' },
  { id: 'render', label: 'Render', icon: 'settings' },
];

export class Panel {
  private _el: HTMLElement;
  private _cameraManager?: CameraManager;
  private _textureSlotUI: TextureSlotUI;
  private _sceneRoot: THREE.Object3D | null = null;
  private _isPickingMode = false;
  private _onPickModeToggle?: (active: boolean) => void;
  private _onRender?: () => void;
  private _onViewPreset?: (preset: ViewPreset) => void;
  private _onFrame?: () => void;
  private _onMaterialSelect?: (name: string | null) => void;
  private _onOpenGraph?: () => void;
  private _selectedMaterial: string | null = null;
  private _syncQueued = false;

  constructor() {
    this._el = document.createElement('aside');
    this._el.id = 'properties-panel';
    this._el.innerHTML = this._buildHTML();
    document.body.appendChild(this._el);

    const slotMount = this._el.querySelector('#texture-slots-mount') as HTMLElement;
    this._textureSlotUI = new TextureSlotUI(slotMount);

    this._bindAll();
    this._setupResizer();
    this._setupRangeFill(slotMount);
    this.setCollapsed(prefs.panelCollapsed);
    this.selectTab(prefs.activeTab);
    this._refresh();
    appState.subscribe(() => this._refresh());
  }

  // ---------------------------------------------------------------- public API
  setCameraManager(mgr: CameraManager): void {
    this._cameraManager = mgr;
    this._refreshBookmarks();
  }

  setSceneRoot(root: THREE.Object3D | null): void {
    this._sceneRoot = root;
    this._textureSlotUI.setSceneRoot(root);
  }

  onMaterialSelect(fn: (name: string | null) => void): void { this._onMaterialSelect = fn; fn(this._selectedMaterial); }
  onOpenGraph(fn: () => void): void { this._onOpenGraph = fn; }

  private _setMaterial(name: string | null): void {
    this._selectedMaterial = name;
    this._textureSlotUI.setSelectedMaterial(name);
    this._onMaterialSelect?.(name);
    this._refreshGraphCard();
  }

  /** The graph replaces the texture slots, so say so where the slots are. */
  private _refreshGraphCard(): void {
    const st = this._selectedMaterial ? appState.settings.textures.byMaterial[this._selectedMaterial] : undefined;
    const on = usesGraph(st);
    const card = this._el.querySelector('#graph-card') as HTMLElement;
    card.hidden = !this._selectedMaterial;
    card.classList.toggle('on', on);
    card.querySelector('p')!.textContent = on
      ? 'Driven by its node graph. The texture slots below are not used.'
      : st?.graph ? 'Has a node graph, currently switched off.'
        : 'Build this material from nodes: patterns, masks, clear coat, glass and more.';
    card.querySelector('button span')!.textContent = st?.graph ? 'Edit graph' : 'Open graph editor';
    (this._el.querySelector('#texture-slots-mount') as HTMLElement).classList.toggle('graph-driven', on);
  }

  onPickModeToggle(fn: (active: boolean) => void): void { this._onPickModeToggle = fn; }
  onRender(fn: () => void): void { this._onRender = fn; }
  onViewPreset(fn: (preset: ViewPreset) => void): void { this._onViewPreset = fn; }
  onFrame(fn: () => void): void { this._onFrame = fn; }

  isPickingMode(): boolean {
    return this._isPickingMode;
  }

  setPickingMode(active: boolean): void {
    this._isPickingMode = active;
    this._el.querySelector('#btn-pick-mat')?.classList.toggle('active', active);
    document.getElementById('viewport-container')?.classList.toggle('picking', active);
  }

  selectTab(id: string): void {
    if (!TABS.some(t => t.id === id)) id = 'scene';
    this._el.querySelectorAll<HTMLElement>('.tab-btn').forEach(b => {
      const on = b.dataset.tab === id;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', String(on));
    });
    this._el.querySelectorAll<HTMLElement>('.tab-page').forEach(p => {
      p.hidden = p.dataset.tab !== id;
    });
    if (this.collapsed) this.setCollapsed(false);
    savePrefs({ activeTab: id });
  }

  get collapsed(): boolean {
    return this._el.classList.contains('collapsed');
  }

  setCollapsed(collapsed: boolean): void {
    this._el.classList.toggle('collapsed', collapsed);
    savePrefs({ panelCollapsed: collapsed });
    window.dispatchEvent(new Event('resize'));
  }

  toggleCollapsed(): void {
    this.setCollapsed(!this.collapsed);
  }

  setRenderState(rendering: boolean): void {
    const btn = this._el.querySelector('#panel-render-btn') as HTMLButtonElement | null;
    if (!btn) return;
    btn.classList.toggle('rendering', rendering);
    btn.innerHTML = rendering ? `${icon('stop')}<span>Cancel Render</span>` : `${icon('play')}<span>Render Image</span>`;
  }

  updateMaterials(matNames: string[]): void {
    const sel = this._el.querySelector('#p-mat-select') as HTMLSelectElement;
    const count = this._el.querySelector('#mat-count') as HTMLElement;
    if (!sel) return;

    if (count) count.textContent = matNames.length ? String(matNames.length) : '';

    if (matNames.length === 0) {
      sel.innerHTML = `<option value="">No materials — import a model</option>`;
      sel.disabled = true;
      this._setMaterial(null);
      return;
    }

    sel.disabled = false;
    const currentVal = sel.value;
    sel.innerHTML = matNames
      .map(name => `<option value="${escapeHtml(name)}">${escapeHtml(name)}</option>`)
      .join('');

    const target = matNames.includes(currentVal) ? currentVal : matNames[0];
    sel.value = target;
    this._setMaterial(target);
  }

  selectMaterialByName(name: string): void {
    const sel = this._el.querySelector('#p-mat-select') as HTMLSelectElement;
    if (!sel) return;
    for (let i = 0; i < sel.options.length; i++) {
      if (sel.options[i].value === name) {
        sel.selectedIndex = i;
        this._setMaterial(name);
        this.selectTab('material');
        return;
      }
    }
  }

  get element(): HTMLElement { return this._el; }

  // ---------------------------------------------------------------- markup
  private _buildHTML(): string {
    const tabs = TABS.map(t => `
      <button class="tab-btn" role="tab" data-tab="${t.id}" title="${t.label}">
        ${icon(t.icon, 16)}<span>${t.label}</span>
      </button>`).join('');

    const scene = [
      section('light', 'Key Light', [
        slider('light.intensity', 'Intensity', 0, 5, 0.1),
        color('light.color', 'Color'),
        `<div class="field"><span class="field-label">Direction</span>
          <div class="field-control"><div class="light-dial" id="light-dial" title="Drag to aim the light (azimuth / elevation)">
            <div class="light-dial-dot"></div></div>
            <div class="light-dial-readout"><span id="dial-az"></span><span id="dial-el"></span></div>
          </div></div>`,
        slider('light.azimuth', 'Azimuth', 0, 360, 1, '°'),
        slider('light.elevation', 'Elevation', 5, 90, 1, '°'),
        slider('light.shadowSoftness', 'Softness', 1, 8, 0.2, '', 'Shadow blur radius; also the area-light size in final renders'),
        toggle('light.groundVisible', 'Ground', 'Lit and Raster: an invisible plane that only receives shadows. Path traced: a real studio floor.'),
      ].join('')),
      section('env', 'Environment', [
        `<div class="field"><span class="field-label">HDRI</span>
          <div class="field-control file-control">
            <button type="button" class="btn btn-sm" id="btn-hdri">${icon('image', 14)}<span>Load…</span></button>
            <span class="file-chip" id="hdri-name" title="Current environment map">Default studio</span>
            <input type="file" id="p-env-hdri" accept=".hdr,.exr" hidden>
          </div></div>`,
        slider('environment.intensity', 'Intensity', 0, 3, 0.05),
        slider('environment.rotation', 'Rotation', 0, 360, 1, '°'),
        toggle('environment.showBackground', 'Show background', 'Show the HDRI behind the model in the viewport and renders'),
      ].join('')),
    ].join('');

    const material = [
      section('mat', 'Material', `
        <div class="field">
          <span class="field-label">Active <span class="count-badge" id="mat-count"></span></span>
          <div class="field-control">
            <select id="p-mat-select" aria-label="Active material" disabled><option value="">No materials — import a model</option></select>
            <button id="btn-pick-mat" class="btn btn-icon" title="Pick a material by clicking the model (Esc to cancel)">${icon('target', 15)}</button>
          </div>
        </div>
        <div class="graph-card" id="graph-card" hidden>
          <p></p>
          <button class="btn" id="btn-open-graph">${icon('nodes', 14)}<span>Open graph editor</span><kbd>G</kbd></button>
        </div>
        ${select('textures.viewportMaxSize', 'Texture cap', [[1024, '1024 px'], [2048, '2048 px'], [4096, '4096 px'], ['original', 'Full resolution']], 'auto')}
        <p class="hint">Viewport only. Final renders always use full-resolution textures.</p>
        <div id="texture-slots-mount"></div>`),
      section('surface', 'Untextured Surfaces', `
        <p class="hint">Applies only to channels without a roughness or metalness map.</p>
        ${slider('material.roughness', 'Roughness', 0.05, 1, 0.05)}
        ${slider('material.metalness', 'Metalness', 0, 1, 0.05)}`),
    ].join('');

    const camera = [
      section('view', 'View', `
        ${segmented('camera.mode', 'Projection', [['perspective', 'Persp'], ['orthographic', 'Ortho']])}
        <div class="field"><span class="field-label">Look from</span>
          <div class="field-control btn-row">
            <button class="btn btn-sm" data-view="persp" title="Perspective view (Numpad 0)">3/4</button>
            <button class="btn btn-sm" data-view="front" title="Front view (Numpad 1)">Front</button>
            <button class="btn btn-sm" data-view="right" title="Right view (Numpad 3)">Right</button>
            <button class="btn btn-sm" data-view="top" title="Top view (Numpad 7)">Top</button>
          </div></div>
        <div class="btn-row full">
          <button class="btn" id="p-cam-frame">${icon('frame', 14)}<span>Frame model</span><kbd>F</kbd></button>
          <button class="btn" id="p-cam-reset">${icon('reset', 14)}<span>Reset</span></button>
        </div>`),
      section('lens', 'Lens & Exposure', `
        ${slider('camera.fov', 'Field of view', 10, 120, 1, '°')}
        <p class="hint inline-hint" id="fov-mm"></p>
        ${slider('camera.exposure', 'Exposure', 0.1, 5, 0.05)}
        ${select('camera.toneMapping', 'Tone mapping', [['ACES', 'ACES Filmic'], ['AgX', 'AgX'], ['Neutral', 'Khronos Neutral'], ['None', 'None (linear)']])}`),
      section('dof', 'Depth of Field', `
        <p class="hint">Path-traced renders only. Blurs what is out of focus, like a real lens.</p>
        ${toggle('camera.depthOfField', 'Enable')}
        <div data-show-if="dof">
          ${slider('camera.fStop', 'f-stop', 0.1, 16, 0.1, '', 'Lower = wider aperture = stronger blur')}
          ${toggle('camera.autoFocus', 'Focus on orbit center', 'Keeps the point you orbit around sharp')}
        </div>
        <div data-show-if="manual-focus">${slider('camera.focusDistance', 'Distance', 0.1, 20, 0.05)}</div>`),
      section('bookmarks', 'Bookmarks', `
        <form class="bookmark-form" id="bookmark-form">
          <input type="text" id="p-bookmark-name" placeholder="Bookmark name" maxlength="40" aria-label="Bookmark name">
          <button class="btn btn-sm" type="submit">${icon('bookmark', 14)}<span>Save</span></button>
        </form>
        <div id="bookmark-list"></div>`),
    ].join('');

    const render = [
      section('output', 'Output', `
        ${select('quality.resolution', 'Resolution', [['1k', '1K'], ['2k', '2K'], ['4k', '4K'], ['8k', '8K'], ['custom', 'Custom']])}
        ${select('quality.aspectRatio', 'Aspect', [['16:9', '16:9 Wide'], ['3:2', '3:2 Photo'], ['4:3', '4:3 Standard'], ['1:1', '1:1 Square'], ['custom', 'Custom']])}
        <div class="field-pair" data-show-if="custom">
          <div class="field"><span class="field-label">Width</span><div class="field-control"><div class="num-wrap wide"><input type="number" class="num" data-bind="quality.customWidth" data-type="number" min="${MIN_OUTPUT_DIM}" max="${MAX_OUTPUT_DIM}" step="1"><span class="unit">px</span></div></div></div>
          <div class="field"><span class="field-label">Height</span><div class="field-control"><div class="num-wrap wide"><input type="number" class="num" data-bind="quality.customHeight" data-type="number" min="${MIN_OUTPUT_DIM}" max="${MAX_OUTPUT_DIM}" step="1"><span class="unit">px</span></div></div></div>
        </div>
        ${toggle('quality.transparentBackground', 'Transparent background', 'PNG with alpha; the background is removed')}`),
      section('engine', 'Renderer', `
        ${segmented('pathTracer.engine', 'Engine', [['path', 'Path traced'], ['raster', 'Raster']])}
        <p class="hint" id="engine-hint"></p>
        <div data-show-if="path">
          ${segmented('pathTracer.samples', 'Samples', [[64, '64'], [256, '256'], [1024, '1K'], [4096, '4K']], 'number')}
          ${slider('pathTracer.denoise', 'Denoise', 0, 1, 0.05, '', 'Smooths the remaining grain. Fades out by itself as samples increase.')}
          ${slider('pathTracer.bounces', 'Bounces', 1, 16, 1, '', 'How often light bounces between surfaces. 4–8 suits most scenes.')}
          ${slider('pathTracer.transmissiveBounces', 'Glass depth', 0, 24, 1, '', 'Extra bounces for light passing through glass. Raise it if glass looks dark.')}
          ${slider('pathTracer.filterGlossy', 'Speckle filter', 0, 1, 0.05, '', 'Softens indirect mirror reflections to remove bright dots')}
          ${select('pathTracer.textureSize', 'Texture size', [[1024, '1024 px'], [2048, '2048 px'], [4096, '4096 px']], 'number')}
          ${select('pathTracer.previewSamples', 'Viewport limit', [[64, '64 samples'], [256, '256 samples'], [1024, '1024 samples'], [4096, '4096 samples']], 'number')}
          <div data-show-if="floor">${color('pathTracer.floorColor', 'Floor color')}${slider('pathTracer.floorRoughness', 'Floor roughness', 0, 1, 0.05)}</div>
        </div>`),
      `<div data-show-if="raster">` + section('quality', 'Raster Quality', `
        ${segmented('quality.pixelQuality', 'Samples', [[1, '1'], [4, '4'], [16, '16'], [64, '64']], 'number')}
        <p class="hint">More samples = smoother edges and softer shadows, slower render.</p>
        ${select('quality.atlasQuality', 'Shadow detail', [['low', 'Low'], ['medium', 'Medium'], ['high', 'High'], ['ultra', 'Ultra']])}`) + '</div>',
      `<div class="render-card">
         <div class="render-summary" id="render-summary"></div>
         <button class="btn btn-primary btn-render" id="panel-render-btn">${icon('play')}<span>Render Image</span></button>
         <div class="hint center">Shortcut <kbd>Ctrl</kbd> + <kbd>Enter</kbd> · saved as PNG to Downloads</div>
       </div>`,
    ].join('');

    return `
<div class="panel-resizer" title="Drag to resize"></div>
<nav class="panel-tabs" role="tablist">${tabs}</nav>
<div class="panel-body">
  <section class="tab-page" data-tab="scene">${scene}</section>
  <section class="tab-page" data-tab="material">${material}</section>
  <section class="tab-page" data-tab="camera">${camera}</section>
  <section class="tab-page" data-tab="render">${render}</section>
</div>`;
  }

  // ---------------------------------------------------------------- binding
  private _readValue(el: HTMLInputElement | HTMLSelectElement, type: BindType): unknown {
    if (type === 'bool') return (el as HTMLInputElement).checked;
    if (type === 'number') return parseFloat(el.value);
    if (type === 'auto') return /^-?\d+(\.\d+)?$/.test(el.value) ? parseFloat(el.value) : el.value;
    return el.value;
  }

  private _commit(path: string, value: unknown): void {
    if (typeof value === 'number' && !Number.isFinite(value)) return;
    if (getPath(appState.settings, path) === value) return;
    appState.update(s => setPath(s, path, value));
    this._afterChange(path);
  }

  /** Side effects that aren't covered by appState subscribers. */
  private _afterChange(path: string): void {
    if (path === 'material.roughness' || path === 'material.metalness' || path === 'textures.viewportMaxSize') {
      // Coalesce slider drags into one sync per frame
      if (this._syncQueued) return;
      this._syncQueued = true;
      requestAnimationFrame(() => {
        this._syncQueued = false;
        if (this._sceneRoot) syncAllMaterials(this._sceneRoot, appState.settings.textures.viewportMaxSize);
      });
    }
  }

  private _bindAll(): void {
    const root = this._el;

    // Tabs (click + arrow keys)
    root.querySelectorAll<HTMLElement>('.tab-btn').forEach(btn => {
      btn.addEventListener('click', () => this.selectTab(btn.dataset.tab!));
    });
    root.querySelector('.panel-tabs')?.addEventListener('keydown', e => {
      const ke = e as KeyboardEvent;
      if (ke.key !== 'ArrowRight' && ke.key !== 'ArrowLeft') return;
      const ids = TABS.map(t => t.id);
      const cur = ids.indexOf(prefs.activeTab);
      const next = ids[(cur + (ke.key === 'ArrowRight' ? 1 : ids.length - 1)) % ids.length];
      this.selectTab(next);
      (root.querySelector(`.tab-btn[data-tab="${next}"]`) as HTMLElement)?.focus();
    });

    // Remember collapsed sections
    root.querySelectorAll<HTMLDetailsElement>('details.section').forEach(d => {
      d.addEventListener('toggle', () => {
        const set = new Set(prefs.closedSections);
        if (d.open) set.delete(d.dataset.sec!); else set.add(d.dataset.sec!);
        savePrefs({ closedSections: [...set] });
      });
    });

    // Generic data-bind controls
    root.querySelectorAll<HTMLInputElement | HTMLSelectElement>('[data-bind]').forEach(el => {
      const path = el.dataset.bind!;
      const type = (el.dataset.type ?? 'string') as BindType;
      const isNumberBox = el instanceof HTMLInputElement && el.type === 'number';
      const isLive = el instanceof HTMLInputElement && (el.type === 'range' || el.type === 'color');

      el.addEventListener(isLive ? 'input' : 'change', () => {
        let v = this._readValue(el, type);
        if (isNumberBox && typeof v === 'number') {
          const min = parseFloat((el as HTMLInputElement).min);
          const max = parseFloat((el as HTMLInputElement).max);
          if (!Number.isFinite(v)) { this._refresh(); return; }
          if (Number.isFinite(min)) v = Math.max(min, v as number);
          if (Number.isFinite(max)) v = Math.min(max, v as number);
        }
        this._commit(path, v);
        this._refresh();
      });

      if (isNumberBox) {
        el.addEventListener('keydown', e => {
          if ((e as KeyboardEvent).key === 'Enter') (el as HTMLInputElement).blur();
          if ((e as KeyboardEvent).key === 'Escape') { this._refresh(true); (el as HTMLInputElement).blur(); }
        });
        el.addEventListener('focus', () => (el as HTMLInputElement).select());
      }
      if (el instanceof HTMLInputElement && el.type === 'range') {
        el.addEventListener('dblclick', () => this._resetPath(path));
      }
    });

    // Segmented controls
    root.querySelectorAll<HTMLElement>('[data-seg]').forEach(seg => {
      const path = seg.dataset.seg!;
      const type = (seg.dataset.type ?? 'string') as BindType;
      seg.querySelectorAll<HTMLButtonElement>('button').forEach(b => {
        b.addEventListener('click', () => {
          this._commit(path, type === 'number' ? parseFloat(b.dataset.value!) : b.dataset.value);
          this._refresh();
        });
      });
    });

    // Double-click a label to reset to default
    root.querySelectorAll<HTMLElement>('[data-reset]').forEach(lbl => {
      lbl.addEventListener('dblclick', () => this._resetPath(lbl.dataset.reset!));
    });

    // Material selection
    root.querySelector('#p-mat-select')?.addEventListener('change', e => {
      const val = (e.target as HTMLSelectElement).value;
      this._setMaterial(val || null);
    });
    root.querySelector('#btn-pick-mat')?.addEventListener('click', () => {
      this.setPickingMode(!this._isPickingMode);
      this._onPickModeToggle?.(this._isPickingMode);
    });

    root.querySelector('#btn-open-graph')?.addEventListener('click', () => this._onOpenGraph?.());

    // HDRI
    const hdriInput = root.querySelector('#p-env-hdri') as HTMLInputElement;
    root.querySelector('#btn-hdri')?.addEventListener('click', () => hdriInput.click());
    hdriInput.addEventListener('change', () => {
      const file = hdriInput.files?.[0];
      if (!file) return;
      const url = URL.createObjectURL(file);
      appState.update(s => { s.environment.hdri = url; });
      window.dispatchEvent(new CustomEvent('hdri-changed', { detail: { url, fileName: file.name } }));
      const chip = root.querySelector('#hdri-name') as HTMLElement;
      chip.textContent = file.name;
      chip.title = file.name;
      hdriInput.value = '';
    });

    // Light direction dial
    this._setupLightDial();

    // Camera
    root.querySelectorAll<HTMLElement>('[data-view]').forEach(b => {
      b.addEventListener('click', () => this._onViewPreset?.(b.dataset.view as ViewPreset));
    });
    root.querySelector('#p-cam-reset')?.addEventListener('click', () => this._cameraManager?.reset());
    root.querySelector('#p-cam-frame')?.addEventListener('click', () => this._onFrame?.());

    // Bookmarks
    root.querySelector('#bookmark-form')?.addEventListener('submit', e => {
      e.preventDefault();
      const nameInput = root.querySelector('#p-bookmark-name') as HTMLInputElement;
      const name = nameInput.value.trim() || `View ${(this._cameraManager?.bookmarks.length ?? 0) + 1}`;
      if (!this._cameraManager) return;
      this._cameraManager.saveBookmark(name);
      this._refreshBookmarks();
      nameInput.value = '';
    });

    // Render
    root.querySelector('#panel-render-btn')?.addEventListener('click', () => this._onRender?.());
  }

  private _resetPath(path: string): void {
    const def = getPath(DEFAULT_SETTINGS, path);
    if (def === undefined) return;
    this._commit(path, def);
    this._refresh();
  }

  /** Pushes appState into every bound control. `force` also overwrites a focused number box. */
  private _refresh(force = false): void {
    const s = appState.settings;
    const root = this._el;
    const active = document.activeElement;

    root.querySelectorAll<HTMLInputElement | HTMLSelectElement>('[data-bind]').forEach(el => {
      const v = getPath(s, el.dataset.bind!);
      if (el instanceof HTMLInputElement && el.type === 'checkbox') {
        el.checked = !!v;
        return;
      }
      if (el === active && el instanceof HTMLInputElement && el.type === 'number' && !force) return;
      const str = String(v);
      if (el.value !== str) el.value = str;
      if (el instanceof HTMLInputElement && el.type === 'range') {
        const min = parseFloat(el.min), max = parseFloat(el.max);
        el.style.setProperty('--pct', `${((Number(v) - min) / (max - min)) * 100}%`);
      }
    });

    root.querySelectorAll<HTMLElement>('[data-seg]').forEach(seg => {
      const v = String(getPath(s, seg.dataset.seg!));
      seg.querySelectorAll<HTMLButtonElement>('button').forEach(b => {
        const on = b.dataset.value === v;
        b.classList.toggle('active', on);
        b.setAttribute('aria-checked', String(on));
      });
    });

    root.querySelectorAll<HTMLElement>('[data-hex]').forEach(h => {
      h.textContent = String(getPath(s, h.dataset.hex!)).toUpperCase();
    });

    const custom = s.quality.resolution === 'custom' || s.quality.aspectRatio === 'custom';
    const shown: Record<string, boolean> = {
      custom,
      path: s.pathTracer.engine === 'path',
      raster: s.pathTracer.engine === 'raster',
      floor: s.light.groundVisible && !s.quality.transparentBackground,
      dof: s.camera.depthOfField,
      'manual-focus': s.camera.depthOfField && !s.camera.autoFocus,
    };
    root.querySelectorAll<HTMLElement>('[data-show-if]').forEach(el => { el.hidden = !shown[el.dataset.showIf!]; });
    (root.querySelector('#engine-hint') as HTMLElement).textContent = shown.path
      ? 'Simulates real light: bounced light, reflections, glass and soft shadows. Preview it live with “Render” in the viewport (8).'
      : 'Fast real-time renderer. No bounced light or reflections of nearby objects.';
    this._refreshGraphCard();

    const fovMM = root.querySelector('#fov-mm');
    if (fovMM) {
      fovMM.textContent = s.camera.mode === 'perspective'
        ? `≈ ${fovToMM(s.camera.fov)} mm lens (full-frame equivalent)`
        : 'Field of view has no effect in orthographic mode.';
    }

    this._updateLightDial(s);
    this._updateRenderSummary(s);
  }

  private _updateRenderSummary(s: RenderSettings): void {
    const el = this._el.querySelector('#render-summary');
    if (!el) return;
    const { w, h } = getOutputSize(s);
    const tiles = Math.ceil(w / Math.min(1024, w, h)) * Math.ceil(h / Math.min(1024, w, h));
    const mp = (w * h) / 1e6;
    el.innerHTML = `
      <div class="summary-main">${w} × ${h}<span> px</span></div>
      <div class="summary-sub">${mp.toFixed(1)} MP · ${s.pathTracer.engine === 'path'
        ? `path traced · ${s.pathTracer.samples} samples`
        : `${s.quality.pixelQuality} sample${s.quality.pixelQuality > 1 ? 's' : ''} · ${tiles} tile${tiles > 1 ? 's' : ''}`}${s.quality.transparentBackground ? ' · alpha' : ''}</div>`;
  }

  // ---------------------------------------------------------------- light dial
  /** A top-down disc: angle = azimuth, distance from the rim = elevation (center = overhead). */
  private _setupLightDial(): void {
    const dial = this._el.querySelector('#light-dial') as HTMLElement | null;
    if (!dial) return;
    const apply = (e: PointerEvent) => {
      const r = dial.getBoundingClientRect();
      const dx = e.clientX - (r.left + r.width / 2);
      const dy = e.clientY - (r.top + r.height / 2);
      const radius = r.width / 2;
      const dist = Math.min(1, Math.hypot(dx, dy) / radius);
      let az = (Math.atan2(dx, -dy) * 180) / Math.PI;
      if (az < 0) az += 360;
      const el = Math.max(5, Math.round(90 - dist * 85));
      appState.update(s => {
        s.light.azimuth = Math.round(az);
        s.light.elevation = el;
      });
    };
    dial.addEventListener('pointerdown', e => {
      dial.setPointerCapture(e.pointerId);
      dial.classList.add('dragging');
      apply(e);
    });
    dial.addEventListener('pointermove', e => {
      if (dial.hasPointerCapture(e.pointerId)) apply(e);
    });
    const end = (e: PointerEvent) => {
      if (dial.hasPointerCapture(e.pointerId)) dial.releasePointerCapture(e.pointerId);
      dial.classList.remove('dragging');
    };
    dial.addEventListener('pointerup', end);
    dial.addEventListener('pointercancel', end);
  }

  private _updateLightDial(s: RenderSettings): void {
    const dot = this._el.querySelector('.light-dial-dot') as HTMLElement | null;
    if (!dot) return;
    const dist = (90 - s.light.elevation) / 85; // 0 = overhead, 1 = horizon
    const a = (s.light.azimuth * Math.PI) / 180;
    dot.style.left = `${50 + Math.sin(a) * dist * 50}%`;
    dot.style.top = `${50 - Math.cos(a) * dist * 50}%`;
    dot.style.background = s.light.color;
    const az = this._el.querySelector('#dial-az');
    const el = this._el.querySelector('#dial-el');
    if (az) az.textContent = `Az ${Math.round(s.light.azimuth)}°`;
    if (el) el.textContent = `El ${Math.round(s.light.elevation)}°`;
  }

  /** Filled-track styling for sliders rendered by TextureSlotUI (not data-bound). */
  private _setupRangeFill(mount: HTMLElement): void {
    const paint = (el: HTMLInputElement) => {
      const min = parseFloat(el.min || '0'), max = parseFloat(el.max || '100');
      el.style.setProperty('--pct', `${((parseFloat(el.value) - min) / (max - min)) * 100}%`);
    };
    const paintAll = () => mount.querySelectorAll<HTMLInputElement>('input[type="range"]').forEach(paint);
    mount.addEventListener('input', e => {
      if (e.target instanceof HTMLInputElement && e.target.type === 'range') paint(e.target);
    });
    new MutationObserver(paintAll).observe(mount, { childList: true, subtree: true });
    paintAll();
  }

  // ---------------------------------------------------------------- resizer
  private _setupResizer(): void {
    const handle = this._el.querySelector('.panel-resizer') as HTMLElement;
    const setWidth = (w: number) => {
      const clamped = Math.round(Math.min(560, Math.max(260, w)));
      document.documentElement.style.setProperty('--panel-width', `${clamped}px`);
      return clamped;
    };
    setWidth(prefs.panelWidth);

    handle.addEventListener('pointerdown', e => {
      handle.setPointerCapture(e.pointerId);
      document.body.classList.add('resizing');
    });
    handle.addEventListener('pointermove', e => {
      if (!handle.hasPointerCapture(e.pointerId)) return;
      setWidth(window.innerWidth - e.clientX);
    });
    handle.addEventListener('pointerup', e => {
      handle.releasePointerCapture(e.pointerId);
      document.body.classList.remove('resizing');
      savePrefs({ panelWidth: setWidth(window.innerWidth - e.clientX) });
    });
    handle.addEventListener('dblclick', () => savePrefs({ panelWidth: setWidth(320) }));
  }

  // ---------------------------------------------------------------- bookmarks
  private _refreshBookmarks(): void {
    const list = this._el.querySelector('#bookmark-list');
    if (!list) return;
    const bookmarks = this._cameraManager?.bookmarks ?? [];
    if (bookmarks.length === 0) {
      list.innerHTML = `<p class="hint">Save camera angles to return to them later.</p>`;
      return;
    }
    list.innerHTML = bookmarks.map(b => `
      <div class="bookmark-item">
        <button class="bookmark-go" data-name="${escapeHtml(b.name)}" title="Go to this view">
          ${icon('eye', 14)}<span>${escapeHtml(b.name)}</span>
          <small>${b.mode === 'orthographic' ? 'Ortho' : `${fovToMM(b.fov)}mm`}</small>
        </button>
        <button class="btn btn-icon btn-ghost bm-delete" data-name="${escapeHtml(b.name)}" title="Delete bookmark">${icon('close', 13)}</button>
      </div>`).join('');
    list.querySelectorAll<HTMLButtonElement>('.bookmark-go').forEach(btn => {
      btn.addEventListener('click', () => this._cameraManager?.recallBookmark(btn.dataset.name!));
    });
    list.querySelectorAll<HTMLButtonElement>('.bm-delete').forEach(btn => {
      btn.addEventListener('click', () => {
        this._cameraManager?.deleteBookmark(btn.dataset.name!);
        this._refreshBookmarks();
      });
    });
  }
}
