import { icon } from './icons';
import { prefs, savePrefs, UIPrefs } from './prefs';
import type { ViewPreset } from '../core/CameraManager';

export type ShadingMode = UIPrefs['shading'];

const SHADING: { id: ShadingMode; label: string; key: string; title: string }[] = [
  { id: 'wire', label: 'Wire', key: '4', title: 'Wireframe (4)' },
  { id: 'clay', label: 'Clay', key: '5', title: 'Clay: neutral material, shows form & lighting (5)' },
  { id: 'lit', label: 'Lit', key: '6', title: 'Lit with materials & textures (6)' },
  { id: 'uv', label: 'UV', key: '7', title: 'UV checker: spot stretching & seams (7)' },
  { id: 'path', label: 'Render', key: '8', title: 'Live path tracing: what the final render will look like (8)' },
];

export interface ViewportStats {
  fps: number;
  triangles: number;
  drawCalls: number;
  textures: number;
  outputLabel: string;
  /** Path tracing progress, in place of triangle counts. */
  trace?: string;
}

const SHORTCUTS: [string, [string, string][]][] = [
  ['Viewport', [
    ['Orbit', 'Left drag'],
    ['Pan', 'Right drag / Shift + drag'],
    ['Zoom', 'Wheel'],
    ['Frame model', 'F'],
    ['Front / Right / Top / 3⁄4 view', 'Numpad 1 / 3 / 7 / 0'],
    ['Wire / Clay / Lit / UV / Render', '4 / 5 / 6 / 7 / 8'],
    ['Click an axis label (bottom-left)', 'Snap to that view'],
  ]],
  ['Transform', [
    ['Move / Rotate / Scale', 'W / E / R'],
    ['World / local space', 'Q'],
    ['Snap while dragging', 'Hold Ctrl'],
    ['Undo / Redo', 'Ctrl Z / Ctrl Shift Z'],
  ]],
  ['Material graph', [
    ['Add a node', 'Right-click / Tab'],
    ['Pan', 'Middle drag / Space + drag'],
    ['Duplicate / Copy / Paste', 'Ctrl D / Ctrl C / Ctrl V'],
    ['Delete selected', 'Del'],
    ['Disconnect a wire', 'Alt + click pin'],
    ['Frame graph', 'F'],
  ]],
  ['App', [
    ['Import model + textures', 'Ctrl O'],
    ['Render image', 'Ctrl Enter'],
    ['Toggle properties panel', 'N'],
    ['Toggle material graph', 'G'],
    ['Panel tabs', '1 – 4 with Alt'],
    ['Cancel pick / close dialog', 'Esc'],
    ['Reset a slider', 'Double-click it'],
    ['This help', '?'],
  ]],
];

export class ViewportOverlay {
  private _bar: HTMLElement;
  private _stats: HTMLElement;
  private _empty: HTMLElement;
  private _help: HTMLElement;
  private _onShading?: (m: ShadingMode) => void;
  private _onView?: (v: ViewPreset) => void;
  private _onSafeFrame?: (on: boolean) => void;

  constructor(container: HTMLElement, handlers: { onImport: () => void; onImportFolder: () => void }) {
    // --- Top-left view bar
    this._bar = document.createElement('div');
    this._bar.className = 'vp-bar';
    this._bar.innerHTML = `
      <div class="vp-seg" role="radiogroup" aria-label="Shading">
        ${SHADING.map(s => `<button data-shading="${s.id}" title="${s.title}">${s.label}</button>`).join('')}
      </div>
      <div class="vp-seg">
        <button data-view="persp" title="3/4 view (Numpad 0)">3/4</button>
        <button data-view="front" title="Front (Numpad 1)">Front</button>
        <button data-view="right" title="Right (Numpad 3)">Right</button>
        <button data-view="top" title="Top (Numpad 7)">Top</button>
      </div>
      <div class="vp-seg">
        <button data-toggle="safe" title="Show render frame">${icon('frame', 14)}</button>
        <button data-toggle="stats" title="Show statistics">${icon('info', 14)}</button>
      </div>`;
    container.appendChild(this._bar);

    this._bar.querySelectorAll<HTMLButtonElement>('[data-shading]').forEach(b =>
      b.addEventListener('click', () => this.setShading(b.dataset.shading as ShadingMode, true)));
    this._bar.querySelectorAll<HTMLButtonElement>('[data-view]').forEach(b =>
      b.addEventListener('click', () => this._onView?.(b.dataset.view as ViewPreset)));
    this._bar.querySelector('[data-toggle="safe"]')!.addEventListener('click', () => this.setSafeFrame(!prefs.showSafeFrame));
    this._bar.querySelector('[data-toggle="stats"]')!.addEventListener('click', () => this.setStatsVisible(!prefs.showStats));

    // --- Bottom-right stats
    this._stats = document.createElement('div');
    this._stats.className = 'vp-stats';
    container.appendChild(this._stats);

    // --- Empty state (shown until a model is imported)
    this._empty = document.createElement('div');
    this._empty.className = 'vp-empty';
    this._empty.innerHTML = `
      <div class="vp-empty-icon">${icon('import', 28)}</div>
      <div class="vp-empty-title">Drop an FBX model here</div>
      <div class="vp-empty-sub">Include its textures or the whole folder so materials resolve automatically.</div>
      <div class="vp-empty-actions">
        <button class="btn btn-primary" data-act="files">${icon('file', 14)}<span>Choose files…</span></button>
        <button class="btn" data-act="folder">${icon('folder', 14)}<span>Choose folder…</span></button>
      </div>`;
    container.appendChild(this._empty);
    this._empty.querySelector('[data-act="files"]')!.addEventListener('click', handlers.onImport);
    this._empty.querySelector('[data-act="folder"]')!.addEventListener('click', handlers.onImportFolder);

    // --- Help dialog
    this._help = document.createElement('div');
    this._help.className = 'modal-backdrop';
    this._help.hidden = true;
    this._help.innerHTML = `
      <div class="modal help-modal" role="dialog" aria-modal="true" aria-label="Keyboard shortcuts">
        <div class="modal-head"><h3>Keyboard shortcuts</h3>
          <button class="btn btn-icon btn-ghost" data-close title="Close (Esc)">${icon('close')}</button></div>
        <div class="help-grid">
          ${SHORTCUTS.map(([group, rows]) => `
            <div class="help-group"><h4>${group}</h4>
              ${rows.map(([what, keys]) => `<div class="help-row"><span>${what}</span><span class="keys">${keys.split(' / ').map(k => `<kbd>${k}</kbd>`).join('<i>/</i>')}</span></div>`).join('')}
            </div>`).join('')}
        </div>
      </div>`;
    document.body.appendChild(this._help);
    this._help.addEventListener('click', e => {
      if (e.target === this._help || (e.target as HTMLElement).closest('[data-close]')) this.hideHelp();
    });

    // Live path tracing is heavy, so it is never the mode the app starts in
    this.setShading(prefs.shading === 'path' ? 'lit' : prefs.shading, false);
    this.setSafeFrame(prefs.showSafeFrame, false);
    this.setStatsVisible(prefs.showStats);
  }

  onShading(fn: (m: ShadingMode) => void): void { this._onShading = fn; fn(prefs.shading); }
  onView(fn: (v: ViewPreset) => void): void { this._onView = fn; }
  onSafeFrame(fn: (on: boolean) => void): void { this._onSafeFrame = fn; fn(prefs.showSafeFrame); }

  setShading(mode: ShadingMode, notify = true): void {
    savePrefs({ shading: mode });
    this._bar.querySelectorAll<HTMLButtonElement>('[data-shading]').forEach(b => {
      b.classList.toggle('active', b.dataset.shading === mode);
      b.setAttribute('aria-checked', String(b.dataset.shading === mode));
    });
    if (notify) this._onShading?.(mode);
  }

  setSafeFrame(on: boolean, notify = true): void {
    savePrefs({ showSafeFrame: on });
    this._bar.querySelector('[data-toggle="safe"]')!.classList.toggle('active', on);
    if (notify) this._onSafeFrame?.(on);
  }

  setStatsVisible(on: boolean): void {
    savePrefs({ showStats: on });
    this._bar.querySelector('[data-toggle="stats"]')!.classList.toggle('active', on);
    this._stats.hidden = !on;
  }

  setStats(s: ViewportStats): void {
    if (this._stats.hidden) return;
    const tri = s.triangles >= 1e6 ? `${(s.triangles / 1e6).toFixed(2)}M` : s.triangles >= 1e3 ? `${(s.triangles / 1e3).toFixed(1)}K` : String(s.triangles);
    this._stats.innerHTML = `
      <span class="${s.fps < 30 ? 'warn' : ''}"><b>${Math.round(s.fps)}</b> fps</span>
      ${s.trace ? `<span>${s.trace}</span>` : `
      <span><b>${tri}</b> tris</span>
      <span><b>${s.drawCalls}</b> draws</span>
      <span><b>${s.textures}</b> tex</span>`}
      <span class="out">${s.outputLabel}</span>`;
  }

  setEmptyState(visible: boolean): void {
    this._empty.classList.toggle('hidden', !visible);
  }

  get helpOpen(): boolean { return !this._help.hidden; }
  showHelp(): void {
    this._help.hidden = false;
    (this._help.querySelector('[data-close]') as HTMLElement)?.focus();
  }
  hideHelp(): void { this._help.hidden = true; }
  toggleHelp(): void { if (this.helpOpen) this.hideHelp(); else this.showHelp(); }
}
