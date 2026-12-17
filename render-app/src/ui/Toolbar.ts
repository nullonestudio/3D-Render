import { icon } from './icons';
import { commandStack } from '../app/commands';
import { escapeHtml } from './escape';

type Mode = 'translate' | 'rotate' | 'scale';

export class Toolbar {
  private _el: HTMLElement;
  private _onImportFiles?: (files: File[]) => void;
  private _onImportFolder?: (files: File[]) => void;
  private _onAddTextures?: (files: File[]) => void;
  private _onRender?: () => void;
  private _onModeChange?: (mode: Mode) => void;
  private _onFrame?: () => void;
  private _onSpaceToggle?: (space: 'local' | 'world') => void;
  private _onHelp?: () => void;
  private _onTogglePanel?: () => void;
  private _onOutputClick?: () => void;
  private _onToggleGraph?: () => void;
  private _fileInput: HTMLInputElement;
  private _folderInput: HTMLInputElement;
  private _texturesInput: HTMLInputElement;
  private _modeButtons: { mode: string; btn: HTMLButtonElement }[] = [];
  private _renderBtn: HTMLButtonElement;
  private _spaceToggle: HTMLButtonElement;
  private _currentSpace: 'local' | 'world' = 'world';
  private _menu: HTMLElement;
  private _menuBtn: HTMLButtonElement;
  private _undoBtn: HTMLButtonElement;
  private _redoBtn: HTMLButtonElement;

  constructor() {
    this._el = document.createElement('header');
    this._el.id = 'toolbar';
    this._el.innerHTML = `
      <div class="brand" title="3D Render App">${icon('cube', 18)}<span>Render</span></div>

      <div class="menu-wrap">
        <button id="btn-import-menu" class="tb-btn" aria-haspopup="menu" aria-expanded="false" title="Import (Ctrl+O)">
          ${icon('import')}<span>Import</span>${icon('chevron', 12)}
        </button>
        <div class="menu" id="import-menu" role="menu" hidden>
          <button role="menuitem" id="btn-import">${icon('file')}<span>Model + textures…</span><kbd>Ctrl O</kbd></button>
          <button role="menuitem" id="btn-import-folder">${icon('folder')}<span>Folder…</span></button>
          <div class="menu-sep"></div>
          <button role="menuitem" id="btn-add-textures" disabled>${icon('image')}<span>Add textures to model…</span></button>
          <div class="menu-hint">Tip: drag files or a folder onto the viewport</div>
        </div>
      </div>

      <span class="sep"></span>
      <button id="btn-undo" class="tb-btn icon-only" disabled>${icon('undo')}</button>
      <button id="btn-redo" class="tb-btn icon-only" disabled>${icon('redo')}</button>
      <span class="sep"></span>

      <div class="seg-group" role="radiogroup" aria-label="Transform tool">
        <button class="tb-btn gizmo-btn" data-mode="translate" title="Move (W)">${icon('move')}<span class="lbl">Move</span><kbd>W</kbd></button>
        <button class="tb-btn gizmo-btn" data-mode="rotate" title="Rotate (E)">${icon('rotate')}<span class="lbl">Rotate</span><kbd>E</kbd></button>
        <button class="tb-btn gizmo-btn" data-mode="scale" title="Scale (R)">${icon('scale')}<span class="lbl">Scale</span><kbd>R</kbd></button>
      </div>
      <button id="btn-space" class="tb-btn" title="Toggle world / local space (Q)">${icon('globe')}<span class="lbl">World</span></button>
      <button id="btn-frame" class="tb-btn" title="Frame model (F)">${icon('frame')}<span class="lbl">Frame</span></button>

      <span class="flex-spacer"></span>

      <button id="btn-graph" class="tb-btn" aria-pressed="false" title="Material graph editor (G)">${icon('nodes')}<span class="lbl">Graph</span></button>
      <button id="btn-output" class="output-chip" title="Output settings"></button>
      <button id="btn-help" class="tb-btn icon-only" title="Keyboard shortcuts (?)">${icon('help')}</button>
      <button id="btn-panel" class="tb-btn icon-only" title="Toggle properties panel (N)">${icon('panel')}</button>
      <button id="btn-render" class="render-btn" title="Render image (Ctrl+Enter)">${icon('play')}<span>Render</span></button>

      <input type="file" id="file-input" multiple accept=".fbx,.png,.jpg,.jpeg,.webp,.bmp,.tga" hidden>
      <input type="file" id="folder-input" webkitdirectory hidden>
      <input type="file" id="textures-input" multiple accept=".png,.jpg,.jpeg,.webp,.bmp,.tga" hidden>
    `;
    document.body.prepend(this._el);

    const q = <T extends HTMLElement>(sel: string) => this._el.querySelector(sel) as T;
    this._fileInput = q('#file-input');
    this._folderInput = q('#folder-input');
    this._texturesInput = q('#textures-input');
    this._renderBtn = q('#btn-render');
    this._spaceToggle = q('#btn-space');
    this._menu = q('#import-menu');
    this._menuBtn = q('#btn-import-menu');
    this._undoBtn = q('#btn-undo');
    this._redoBtn = q('#btn-redo');

    // Import menu
    this._menuBtn.addEventListener('click', e => {
      e.stopPropagation();
      this._setMenuOpen(this._menu.hidden);
    });
    document.addEventListener('pointerdown', e => {
      if (!this._menu.hidden && !this._menu.parentElement!.contains(e.target as Node)) this._setMenuOpen(false);
    });
    this._menu.addEventListener('keydown', e => {
      if (e.key === 'Escape') { this._setMenuOpen(false); this._menuBtn.focus(); }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const items = [...this._menu.querySelectorAll<HTMLButtonElement>('button:not([disabled])')];
        const i = items.indexOf(document.activeElement as HTMLButtonElement);
        items[(i + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length]?.focus();
      }
    });

    q('#btn-import').addEventListener('click', () => { this._setMenuOpen(false); this.triggerImport(); });
    q('#btn-import-folder').addEventListener('click', () => { this._setMenuOpen(false); this._folderInput.click(); });
    q('#btn-add-textures').addEventListener('click', () => { this._setMenuOpen(false); this.triggerAddTextures(); });

    const pipe = (input: HTMLInputElement, fn: () => ((files: File[]) => void) | undefined) => {
      input.addEventListener('change', () => {
        const files = input.files ? Array.from(input.files) : [];
        if (files.length > 0) fn()?.(files);
        input.value = '';
      });
    };
    pipe(this._fileInput, () => this._onImportFiles);
    pipe(this._folderInput, () => this._onImportFolder);
    pipe(this._texturesInput, () => this._onAddTextures);

    // Undo / redo
    this._undoBtn.addEventListener('click', () => commandStack.undo());
    this._redoBtn.addEventListener('click', () => commandStack.redo());
    commandStack.onChange(() => this._refreshHistory());
    this._refreshHistory();

    // Tools
    this._el.querySelectorAll<HTMLButtonElement>('.gizmo-btn').forEach(b => {
      this._modeButtons.push({ mode: b.dataset.mode!, btn: b });
      b.addEventListener('click', () => {
        const mode = b.dataset.mode as Mode;
        this.setActiveMode(mode);
        this._onModeChange?.(mode);
      });
    });
    this._spaceToggle.addEventListener('click', () => this.toggleSpace());
    q('#btn-frame').addEventListener('click', () => this._onFrame?.());

    q('#btn-graph').addEventListener('click', () => this._onToggleGraph?.());
    q('#btn-output').addEventListener('click', () => this._onOutputClick?.());
    q('#btn-help').addEventListener('click', () => this._onHelp?.());
    q('#btn-panel').addEventListener('click', () => this._onTogglePanel?.());
    this._renderBtn.addEventListener('click', () => this._onRender?.());
    this.setActiveMode('translate');
  }

  private _setMenuOpen(open: boolean): void {
    this._menu.hidden = !open;
    this._menuBtn.setAttribute('aria-expanded', String(open));
    this._menuBtn.classList.toggle('active', open);
    if (open) (this._menu.querySelector('button:not([disabled])') as HTMLElement | null)?.focus();
  }

  private _refreshHistory(): void {
    const u = commandStack.undoLabel;
    const r = commandStack.redoLabel;
    this._undoBtn.disabled = !u;
    this._redoBtn.disabled = !r;
    this._undoBtn.title = u ? `Undo ${u} (Ctrl+Z)` : 'Nothing to undo';
    this._redoBtn.title = r ? `Redo ${r} (Ctrl+Shift+Z)` : 'Nothing to redo';
  }

  triggerImport(): void { this._fileInput.click(); }
  triggerAddTextures(): void { this._texturesInput.click(); }

  toggleSpace(): void {
    this._currentSpace = this._currentSpace === 'world' ? 'local' : 'world';
    this._spaceToggle.innerHTML = this._currentSpace === 'world'
      ? `${icon('globe')}<span class="lbl">World</span>`
      : `${icon('cube')}<span class="lbl">Local</span>`;
    this._onSpaceToggle?.(this._currentSpace);
  }

  setActiveMode(mode: string): void {
    this._modeButtons.forEach(({ mode: m, btn }) => {
      btn.classList.toggle('active', m === mode);
      btn.setAttribute('aria-checked', String(m === mode));
    });
  }

  setRenderState(rendering: boolean): void {
    this._renderBtn.innerHTML = rendering ? `${icon('stop')}<span>Cancel</span>` : `${icon('play')}<span>Render</span>`;
    this._renderBtn.classList.toggle('rendering', rendering);
  }

  setHasModel(hasModel: boolean): void {
    (this._el.querySelector('#btn-add-textures') as HTMLButtonElement).disabled = !hasModel;
  }

  setOutputSummary(text: string): void {
    (this._el.querySelector('#btn-output') as HTMLElement).innerHTML = `${icon('frame', 14)}<span>${escapeHtml(text)}</span>`;
  }

  setGraphOpen(open: boolean): void {
    const b = this._el.querySelector('#btn-graph') as HTMLElement;
    b.classList.toggle('active', open);
    b.setAttribute('aria-pressed', String(open));
  }

  onToggleGraph(fn: () => void): void { this._onToggleGraph = fn; }
  onImportFiles(fn: (files: File[]) => void): void { this._onImportFiles = fn; }
  onImportFolder(fn: (files: File[]) => void): void { this._onImportFolder = fn; }
  onAddTextures(fn: (files: File[]) => void): void { this._onAddTextures = fn; }
  onRender(fn: () => void): void { this._onRender = fn; }
  onModeChange(fn: (mode: Mode) => void): void { this._onModeChange = fn; }
  onFrame(fn: () => void): void { this._onFrame = fn; }
  onSpaceToggle(fn: (space: 'local' | 'world') => void): void { this._onSpaceToggle = fn; }
  onHelp(fn: () => void): void { this._onHelp = fn; }
  onTogglePanel(fn: () => void): void { this._onTogglePanel = fn; }
  onOutputClick(fn: () => void): void { this._onOutputClick = fn; }

  get element(): HTMLElement { return this._el; }
}
