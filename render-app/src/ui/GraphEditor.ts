import * as THREE from 'three';
import { appState } from '../app/state';
import { commandStack } from '../app/commands';
import { createDefaultMaterialState } from '../types/settings';
import { textureResolver } from '../textures/TextureResolver';
import {
  MaterialGraph, GraphNode, GraphLink, ParamValue, cloneGraph, connect, findNode, inputLink, nextId, pasteNodes, removeNodes, OUTPUT_TYPE,
} from '../graph/types';
import { NODE_DEFS, NODE_LIST, NodeDef, ParamDef, PinDef, defaultParams } from '../graph/nodes';
import { PRESETS, graphFromState } from '../graph/presets';
import { graphBaker, NativeTextures } from '../graph/GraphBaker';
import { flipRows } from '../graph/MaterialBall';
import { escapeHtml } from './escape';
import { icon } from './icons';
import { prefs, savePrefs } from './prefs';
import { showToast } from './toast';

export interface GraphEditorHost {
  /** The live material, for its imported textures and starting colors. */
  getMaterial(name: string): THREE.MeshPhysicalMaterial | null;
  /** Re-applies graphs to the scene. Resolves when the maps are baked. */
  apply(): Promise<void>;
  renderBall(name: string): ImageData | null;
  onVisibility(open: boolean): void;
}

const THUMB = 96;
const IMAGE_EXT = /\.(png|jpe?g|webp|bmp|tga)$/i;
const baseName = (fileId: string) => fileId.split(':')[0].split('/').pop() ?? fileId;

type Wire = { fixed: { node: string; key: string; dir: 'in' | 'out' }; x: number; y: number };

/** Node-based material editor, docked under the viewport. */
export class GraphEditor {
  readonly element: HTMLElement;
  private _canvas: HTMLElement;
  private _world: HTMLElement;
  private _svg: SVGSVGElement;
  private _menu: HTMLElement;
  private _ball: HTMLCanvasElement;
  private _material: string | null = null;
  private _selected = new Set<string>();
  private _pan = { x: 40, y: 20 };
  private _zoom = 0.8;
  private _wire: Wire | null = null;
  private _space = false;
  private _clipboard: { nodes: GraphNode[]; links: GraphLink[] } | null = null;
  private _thumbs = new Map<string, { key: string; image: ImageData }>();
  private _thumbRun = 0;
  private _applyQueued = false;
  /** Graph as it was before a slider drag started, so the whole drag is one undo step. */
  private _liveBefore: MaterialGraph | null = null;
  private _keepDom = false;
  private _pointer = { x: 0, y: 0 };
  private _menuDrop: { x: number; y: number; wire: Wire | null } = { x: 0, y: 0, wire: null };

  constructor(private _host: GraphEditorHost) {
    const el = document.createElement('section');
    el.className = 'graph-dock';
    el.hidden = true;
    el.tabIndex = -1;
    el.setAttribute('aria-label', 'Material graph editor');
    el.innerHTML = `
      <div class="graph-resizer" title="Drag to resize"></div>
      <header class="graph-head">
        ${icon('nodes', 16)}<strong class="graph-title"></strong>
        <label class="graph-enable" title="Off: the material uses its texture slots instead"><input type="checkbox" class="switch" data-g="enabled"><span>Active</span></label>
        <span class="graph-sep"></span>
        <button class="btn btn-sm" data-g="add" title="Add a node (right-click or Tab)">${icon('plus', 14)}<span>Add node</span></button>
        <select data-g="preset" title="Replace the graph with a ready-made material" aria-label="Preset">
          <option value="">Presets…</option>${PRESETS.map(p => `<option value="${p.id}">${p.label}</option>`).join('')}
          <option value="__textures">From texture slots</option>
        </select>
        <select data-g="resolution" title="Size of the baked maps" aria-label="Map size">
          ${[512, 1024, 2048, 4096].map(r => `<option value="${r}">${r} px</option>`).join('')}
        </select>
        <span class="graph-grow"></span>
        <button class="btn btn-sm btn-icon btn-ghost" data-g="frame" title="Frame graph (F)">${icon('frame', 14)}</button>
        <button class="btn btn-sm btn-icon btn-ghost" data-g="open" title="Load graph from file…">${icon('folder', 14)}</button>
        <button class="btn btn-sm btn-icon btn-ghost" data-g="save" title="Save graph to file">${icon('save', 14)}</button>
        <button class="btn btn-sm btn-icon btn-ghost" data-g="remove" title="Remove graph">${icon('trash', 14)}</button>
        <button class="btn btn-sm btn-icon btn-ghost" data-g="close" title="Close (G)">${icon('close', 14)}</button>
        <input type="file" accept=".json" hidden data-g="file">
      </header>
      <div class="graph-canvas" tabindex="0">
        <div class="graph-world"><svg class="graph-wires" aria-hidden="true"></svg><div class="graph-nodes"></div></div>
        <div class="graph-box" hidden></div>
        <canvas class="graph-ball" width="168" height="168" title="Material preview"></canvas>
        <div class="graph-start" hidden></div>
      </div>
      <div class="graph-menu" hidden><input type="search" placeholder="Search nodes…" aria-label="Search nodes"><div class="graph-menu-list"></div></div>`;
    this.element = el;
    this._canvas = el.querySelector('.graph-canvas')!;
    this._world = el.querySelector('.graph-world')!;
    this._svg = el.querySelector('.graph-wires')!;
    this._menu = el.querySelector('.graph-menu')!;
    this._ball = el.querySelector('.graph-ball')!;

    el.style.height = `${prefs.graphHeight}px`;
    this._bindHeader();
    this._bindCanvas();
    this._bindParams();
    this._bindMenu();
    this._bindKeys();
    this._bindResizer();
  }

  // ------------------------------------------------------------------ public
  get isOpen(): boolean { return !this.element.hidden; }

  setMaterial(name: string | null): void {
    if (name === this._material) return;
    this._material = name;
    this._selected.clear();
    this._thumbs.clear();
    if (this.isOpen) { this.refresh(); this.frame(); }
  }

  open(): void {
    if (this.isOpen) return;
    this.element.hidden = false;
    this._host.onVisibility(true);
    this.refresh();
    this.frame();
    this._canvas.focus({ preventScroll: true });
  }

  close(): void {
    this.element.hidden = true;
    this._closeMenu();
    this._host.onVisibility(false);
  }

  toggle(): void { if (this.isOpen) this.close(); else this.open(); }

  /** Rebuilds the view from the stored graph. */
  refresh(): void {
    if (!this.isOpen) return;
    const g = this._graph;
    const q = (s: string) => this.element.querySelector(s) as HTMLElement;
    q('.graph-title').textContent = this._material ?? 'No material';
    const state = this._state;
    (q('[data-g="enabled"]') as HTMLInputElement).checked = state?.graphEnabled !== false;
    for (const k of ['enabled', 'add', 'resolution', 'save', 'remove', 'frame']) (q(`[data-g="${k}"]`) as HTMLInputElement).disabled = !g;
    for (const k of ['preset', 'open']) (q(`[data-g="${k}"]`) as HTMLInputElement).disabled = !this._material;
    if (g) (q('[data-g="resolution"]') as HTMLSelectElement).value = String(g.resolution);
    this._world.hidden = !g;
    this._ball.hidden = !g;
    q('.graph-start').hidden = !!g;
    if (!g) { this._renderStart(q('.graph-start')); return; }

    for (const id of [...this._selected]) if (!findNode(g, id)) this._selected.delete(id);
    q('.graph-nodes').innerHTML = g.nodes.map(n => this._nodeHtml(g, n)).join('');
    this._paintSelection();
    this._paintRanges();
    this._paintThumbs();
    this._transform();
    this._drawWires();
    this._updateThumbs();
    this._updateBall();
  }

  /** Called after maps were re-baked for another reason (new environment, textures added). */
  refreshBall(): void { if (this.isOpen && this._graph) this._updateBall(); }

  frame(): void {
    const g = this._graph;
    if (!g || !this.isOpen) return;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const n of g.nodes) {
      const el = this._nodeEl(n.id);
      x0 = Math.min(x0, n.x); y0 = Math.min(y0, n.y);
      x1 = Math.max(x1, n.x + (el?.offsetWidth ?? 200)); y1 = Math.max(y1, n.y + (el?.offsetHeight ?? 150));
    }
    const w = this._canvas.clientWidth, h = this._canvas.clientHeight;
    this._zoom = Math.min(1, Math.max(0.35, Math.min((w - 80) / (x1 - x0), (h - 40) / (y1 - y0))));
    this._pan.x = (w - (x1 - x0) * this._zoom) / 2 - x0 * this._zoom;
    // A tall graph can't fit a short dock at a readable size: align to its top instead
    const tall = (y1 - y0) * this._zoom > h - 30;
    this._pan.y = tall ? 16 - y0 * this._zoom : (h - (y1 - y0) * this._zoom) / 2 - y0 * this._zoom;
    this._transform();
  }

  // ------------------------------------------------------------------ data
  private get _state() { return this._material ? appState.settings.textures.byMaterial[this._material] : undefined; }
  private get _graph(): MaterialGraph | undefined { return this._state?.graph; }
  private get _native(): NativeTextures {
    return (this._material && this._host.getMaterial(this._material)?.userData.nativeMaps) || {};
  }

  private _write(name: string, graph: MaterialGraph | undefined, enabled = true): void {
    appState.update(s => {
      const st = (s.textures.byMaterial[name] ??= createDefaultMaterialState());
      st.graph = graph && cloneGraph(graph);
      st.graphEnabled = enabled;
    });
    if (name === this._material && !this._keepDom) this.refresh();
    this._queueApply();
  }

  /** One undoable change. Return false from `fn` to abandon it. */
  private _edit(description: string, fn: (g: MaterialGraph) => void | boolean, keepDom = false): void {
    const name = this._material, before = this._graph && cloneGraph(this._graph);
    if (!name || !before) return;
    const after = cloneGraph(before);
    if (fn(after) === false) return;
    this._commit(name, before, after, description, keepDom);
  }

  private _commit(name: string, before: MaterialGraph | undefined, after: MaterialGraph | undefined, description: string, keepDom = false): void {
    const was = appState.settings.textures.byMaterial[name]?.graphEnabled !== false;
    this._keepDom = keepDom;
    commandStack.execute({
      description: `${description} (${name})`,
      execute: () => this._write(name, after, before ? was : true),
      undo: () => this._write(name, before, was),
    });
    this._keepDom = false;
  }

  private _queueApply(): void {
    if (this._applyQueued) return;
    this._applyQueued = true;
    requestAnimationFrame(async () => {
      this._applyQueued = false;
      await this._host.apply();
      if (!this.isOpen || !this._graph) return;
      this._updateBall();
      this._updateThumbs();
    });
  }

  private _setGraph(g: MaterialGraph, description: string): void {
    if (!this._material) return;
    this._commit(this._material, this._graph && cloneGraph(this._graph), g, description);
    this._selected.clear();
    this.refresh();
    this.frame();
  }

  private _fromTextures(): MaterialGraph {
    const mat = this._material ? this._host.getMaterial(this._material) : null;
    const native = this._native;
    const base = (mat?.userData.graphBase ?? mat) as { color: THREE.Color } | null;
    return graphFromState(
      this._state ?? createDefaultMaterialState(),
      Object.keys(native).filter(k => native[k]),
      {
        color: `#${(base?.color ?? new THREE.Color(0xb4b4b4)).getHexString()}`,
        roughness: appState.settings.material.roughness,
        metalness: appState.settings.material.metalness,
      },
    );
  }

  // ------------------------------------------------------------------ markup
  private _renderStart(el: HTMLElement): void {
    if (!this._material) {
      el.innerHTML = '<p>Select a material to edit its graph.</p>';
      return;
    }
    el.innerHTML = `
      <h4>Build “${escapeHtml(this._material)}” with nodes</h4>
      <p>Start from what it looks like now, or from a ready-made material.</p>
      <button class="btn btn-primary" data-start="__textures">${icon('nodes', 14)}<span>Use current textures</span></button>
      <div class="graph-presets">${PRESETS.map(p => `<button class="btn btn-sm" data-start="${p.id}">${p.label}</button>`).join('')}</div>`;
  }

  private _nodeHtml(g: MaterialGraph, n: GraphNode): string {
    const def = NODE_DEFS.get(n.type);
    if (!def) return '';
    const outs = def.outputs.map(o => `<div class="g-row g-out"><span>${o.label || 'Result'}</span>${this._pinHtml(n.id, o.key, 'out', o.type, g.links.some(l => l.from === n.id && l.out === o.key))}</div>`).join('');
    const ins = def.inputs.map(i => {
      const linked = !!inputLink(g, n.id, i.key);
      return `<div class="g-row g-in">${this._pinHtml(n.id, i.key, 'in', i.type, linked)}${!linked && i.default !== undefined ? this._inputControl(n, i) : `<span class="g-label">${i.label}</span>`}</div>`;
    }).join('');
    const row = (p: ParamDef) => `<div class="g-row g-param">${this._paramControl(n, p)}</div>`;
    const adv = def.params.filter(p => p.advanced);
    return `
      <div class="g-node" data-node="${n.id}" data-cat="${def.category.toLowerCase()}" style="left:${n.x}px;top:${n.y}px">
        <div class="g-head" ${def.hint ? `title="${escapeHtml(def.hint)}"` : ''}>${def.label}</div>
        ${def.preview ? `<canvas class="g-thumb" width="${THUMB}" height="${THUMB}"></canvas>` : ''}
        ${outs}${ins}${def.params.filter(p => !p.advanced).map(row).join('')}
        ${adv.length ? `<details class="g-adv"><summary>Shading options</summary>${adv.map(row).join('')}</details>` : ''}
      </div>`;
  }

  private _pinHtml(node: string, key: string, dir: 'in' | 'out', type: string, linked: boolean): string {
    return `<span class="g-pin ${linked ? 'linked' : ''}" data-pin="${dir}" data-node="${node}" data-key="${key}" data-type="${type}"></span>`;
  }

  private _inputControl(n: GraphNode, i: PinDef): string {
    return typeof i.default === 'string'
      ? this._colorHtml(i.key, i.label, String(n.params[i.key] ?? i.default))
      : this._sliderHtml(i.key, i.label, Number(n.params[i.key] ?? i.default), i.min ?? 0, i.max ?? 1, i.step ?? 0.01);
  }

  private _paramControl(n: GraphNode, p: ParamDef): string {
    const v = n.params[p.key] ?? p.default;
    switch (p.kind) {
      case 'slider': return this._sliderHtml(p.key, p.label, Number(v), p.min ?? 0, p.max ?? 1, p.step ?? 0.01);
      case 'color': return this._colorHtml(p.key, p.label, String(v));
      case 'toggle': return `<label class="g-toggle"><span class="g-label">${p.label}</span><input type="checkbox" class="switch" data-param="${p.key}" ${v ? 'checked' : ''}></label>`;
      case 'select': return `<span class="g-label">${p.label}</span><select data-param="${p.key}" aria-label="${p.label}">${p.options!.map(([o, l]) => `<option value="${o}" ${o === v ? 'selected' : ''}>${l}</option>`).join('')}</select>`;
      case 'texture': return this._textureHtml(p.key, String(v));
    }
  }

  private _sliderHtml(key: string, label: string, v: number, min: number, max: number, step: number): string {
    const text = String(+v.toFixed(3));
    // Unbounded math inputs get a number box; a slider from -10 to 10 is useless
    if (max - min >= 20 && min < 0) return `<span class="g-label">${label}</span><input type="number" data-param="${key}" value="${text}" step="0.1" aria-label="${label}">`;
    return `<span class="g-label">${label}</span><input type="range" data-param="${key}" min="${min}" max="${max}" step="${step}" value="${v}" aria-label="${label}"><input type="number" class="g-num" data-param="${key}" min="${min}" max="${max}" step="${step}" value="${text}" aria-label="${label} value">`;
  }

  private _colorHtml(key: string, label: string, v: string): string {
    return `<span class="g-label">${label}</span><input type="color" data-param="${key}" value="${escapeHtml(v)}" aria-label="${label}">`;
  }

  private _textureHtml(key: string, v: string): string {
    const files = textureResolver.getAllRegisteredFiles().filter(f => IMAGE_EXT.test(f.name))
      .map(f => [textureResolver.getIdForFile(f) ?? '', f.name] as const).filter(([id]) => id);
    const known = files.some(([id]) => id === v);
    return `<select data-param="${key}" aria-label="Image">
        <option value="">Choose image…</option>
        ${v && !known ? `<option value="${escapeHtml(v)}" selected>${escapeHtml(baseName(v))} (missing)</option>` : ''}
        ${files.map(([id, name]) => `<option value="${escapeHtml(id)}" ${id === v ? 'selected' : ''}>${escapeHtml(name)}</option>`).join('')}
      </select><button class="btn btn-sm btn-icon" data-load title="Load an image file…">${icon('folder', 13)}</button>`;
  }

  // ------------------------------------------------------------------ painting
  private _nodeEl(id: string): HTMLElement | null {
    return this._world.querySelector(`.g-node[data-node="${id}"]`);
  }

  private _transform(): void {
    this._world.style.transform = `translate(${this._pan.x}px, ${this._pan.y}px) scale(${this._zoom})`;
    const step = 24 * this._zoom;
    this._canvas.style.backgroundSize = `${step}px ${step}px`;
    this._canvas.style.backgroundPosition = `${this._pan.x}px ${this._pan.y}px`;
  }

  private _toWorld(clientX: number, clientY: number): { x: number; y: number } {
    const r = this._canvas.getBoundingClientRect();
    return { x: (clientX - r.left - this._pan.x) / this._zoom, y: (clientY - r.top - this._pan.y) / this._zoom };
  }

  private _pinPos(node: string, key: string, dir: 'in' | 'out'): { x: number; y: number } | null {
    const pin = this._world.querySelector(`.g-pin[data-node="${node}"][data-key="${key}"][data-pin="${dir}"]`);
    if (!pin) return null;
    const r = pin.getBoundingClientRect();
    return this._toWorld(r.left + r.width / 2, r.top + r.height / 2);
  }

  private _drawWires(): void {
    const g = this._graph;
    if (!g) return;
    const curve = (a: { x: number; y: number }, b: { x: number; y: number }) => {
      const d = Math.max(40, Math.abs(b.x - a.x) * 0.5);
      return `M${a.x},${a.y} C${a.x + d},${a.y} ${b.x - d},${b.y} ${b.x},${b.y}`;
    };
    let html = '';
    for (const l of g.links) {
      const a = this._pinPos(l.from, l.out, 'out'), b = this._pinPos(l.to, l.in, 'in');
      if (!a || !b) continue;
      const type = NODE_DEFS.get(findNode(g, l.from)!.type)?.outputs.find(o => o.key === l.out)?.type ?? 'any';
      const hot = this._selected.has(l.from) || this._selected.has(l.to);
      html += `<path class="g-wire ${hot ? 'hot' : ''}" data-type="${type}" d="${curve(a, b)}"/>`;
    }
    if (this._wire) {
      const f = this._wire.fixed, p = this._pinPos(f.node, f.key, f.dir);
      if (p) html += `<path class="g-wire live" d="${f.dir === 'out' ? curve(p, this._wire) : curve(this._wire, p)}"/>`;
    }
    this._svg.innerHTML = html;
  }

  private _paintSelection(): void {
    this._world.querySelectorAll<HTMLElement>('.g-node').forEach(el => el.classList.toggle('selected', this._selected.has(el.dataset.node!)));
  }

  private _paintRanges(root: ParentNode = this._world): void {
    root.querySelectorAll<HTMLInputElement>('input[type="range"]').forEach(r => {
      r.style.setProperty('--pct', `${((+r.value - +r.min) / (+r.max - +r.min)) * 100}%`);
    });
  }

  private _paintThumbs(): void {
    this._thumbs.forEach((t, id) => {
      (this._nodeEl(id)?.querySelector('.g-thumb') as HTMLCanvasElement | null)?.getContext('2d')!.putImageData(t.image, 0, 0);
    });
  }

  /** Redraws thumbnails whose upstream nodes changed, a few per frame. */
  private async _updateThumbs(): Promise<void> {
    const g = this._graph;
    if (!g) return;
    const run = ++this._thumbRun;
    for (const n of g.nodes) {
      if (!NODE_DEFS.get(n.type)?.preview) continue;
      const key = this._upstreamKey(g, n.id);
      if (this._thumbs.get(n.id)?.key === key) continue;
      try {
        const px = await graphBaker.preview(g, n.id, THUMB, this._native);
        if (run !== this._thumbRun) return; // a newer update took over
        if (px) {
          const image = flipRows(px, THUMB);
          this._thumbs.set(n.id, { key, image });
          (this._nodeEl(n.id)?.querySelector('.g-thumb') as HTMLCanvasElement | null)?.getContext('2d')!.putImageData(image, 0, 0);
        }
      } catch (err) {
        console.warn('Node preview failed:', err);
      }
      await new Promise(r => requestAnimationFrame(r));
      if (run !== this._thumbRun) return;
    }
  }

  private _upstreamKey(g: MaterialGraph, id: string): string {
    const seen = new Set<string>();
    const visit = (x: string): void => {
      if (seen.has(x)) return;
      seen.add(x);
      g.links.forEach(l => { if (l.to === x) visit(l.from); });
    };
    visit(id);
    return JSON.stringify([g.nodes.filter(n => seen.has(n.id)).map(n => [n.id, n.type, n.params]), g.links.filter(l => seen.has(l.to))]);
  }

  private _updateBall(): void {
    if (!this._material) return;
    const img = this._host.renderBall(this._material);
    if (img) this._ball.getContext('2d')!.putImageData(img, 0, 0);
  }

  // ------------------------------------------------------------------ header
  private _bindHeader(): void {
    const q = <T extends HTMLElement>(k: string) => this.element.querySelector(`[data-g="${k}"]`) as T;
    q('add').addEventListener('click', () => {
      const r = this._canvas.getBoundingClientRect();
      this._openMenu(r.left + 60, r.top + 20);
    });
    q('frame').addEventListener('click', () => this.frame());
    q('close').addEventListener('click', () => this.close());
    q('remove').addEventListener('click', () => {
      if (!this._material || !this._graph) return;
      this._commit(this._material, cloneGraph(this._graph), undefined, 'Remove graph');
      showToast('Graph removed. Ctrl+Z brings it back.', 'info');
    });
    q<HTMLInputElement>('enabled').addEventListener('change', e => {
      const name = this._material, on = (e.target as HTMLInputElement).checked;
      if (!name || !this._graph) return;
      const set = (v: boolean) => this._write(name, appState.settings.textures.byMaterial[name]?.graph, v);
      commandStack.execute({ description: `${on ? 'Enable' : 'Disable'} graph (${name})`, execute: () => set(on), undo: () => set(!on) });
    });
    q<HTMLSelectElement>('resolution').addEventListener('change', e => {
      const v = parseInt((e.target as HTMLSelectElement).value, 10);
      this._edit('Change map size', g => { g.resolution = v; });
    });
    q<HTMLSelectElement>('preset').addEventListener('change', e => {
      const sel = e.target as HTMLSelectElement;
      this._applyPreset(sel.value);
      sel.value = '';
    });
    this.element.querySelector('.graph-start')!.addEventListener('click', e => {
      const b = (e.target as HTMLElement).closest<HTMLElement>('[data-start]');
      if (b) this._applyPreset(b.dataset.start!);
    });
    q('save').addEventListener('click', () => {
      if (!this._graph) return;
      const url = URL.createObjectURL(new Blob([JSON.stringify(this._graph, null, 2)], { type: 'application/json' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = `${(this._material ?? 'material').replace(/[^\w.-]+/g, '_')}.matgraph.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
    });
    const file = q<HTMLInputElement>('file');
    q('open').addEventListener('click', () => file.click());
    file.addEventListener('change', async () => {
      const f = file.files?.[0];
      file.value = '';
      if (!f) return;
      try {
        this._setGraph(parseGraph(await f.text()), 'Load graph');
      } catch (err) {
        showToast(`Could not load ${f.name}: ${(err as Error).message}`, 'error');
      }
    });
  }

  private _applyPreset(id: string): void {
    if (!id) return;
    const p = PRESETS.find(x => x.id === id);
    this._setGraph(p ? p.make() : this._fromTextures(), p ? `Preset: ${p.label}` : 'Graph from textures');
  }

  // ------------------------------------------------------------------ canvas interaction
  private _bindCanvas(): void {
    const c = this._canvas;
    c.addEventListener('contextmenu', e => e.preventDefault());
    c.addEventListener('wheel', e => {
      if (!this._graph) return;
      e.preventDefault();
      const r = c.getBoundingClientRect(), mx = e.clientX - r.left, my = e.clientY - r.top;
      const z = Math.min(2, Math.max(0.2, this._zoom * Math.exp(-e.deltaY * 0.0012)));
      this._pan.x = mx - ((mx - this._pan.x) * z) / this._zoom;
      this._pan.y = my - ((my - this._pan.y) * z) / this._zoom;
      this._zoom = z;
      this._transform();
    }, { passive: false });
    c.addEventListener('pointermove', e => { this._pointer = { x: e.clientX, y: e.clientY }; });

    c.addEventListener('pointerdown', e => {
      const t = e.target as HTMLElement;
      this._closeMenu();
      if (!this._graph) return;
      const control = t.closest('input, select, button, summary, label');
      if (!control) c.focus({ preventScroll: true });
      if (e.button === 1 || e.button === 2 || (e.button === 0 && this._space)) return this._startPan(e);
      if (e.button !== 0 || control) return;
      const pin = t.closest<HTMLElement>('.g-pin');
      if (pin) return this._startWire(e, pin);
      const node = t.closest<HTMLElement>('.g-node');
      if (node) return this._startDrag(e, node.dataset.node!);
      this._startBox(e);
    });
    c.addEventListener('dblclick', e => {
      if (this._graph && !(e.target as HTMLElement).closest('.g-node')) this._openMenu(e.clientX, e.clientY);
    });
    this._world.addEventListener('toggle', () => this._drawWires(), true); // <details> changes node height

    c.addEventListener('dragover', e => { if (this._graph) e.preventDefault(); });
    c.addEventListener('drop', e => {
      const files = [...(e.dataTransfer?.files ?? [])].filter(f => IMAGE_EXT.test(f.name));
      if (!this._graph || !files.length) return;
      e.preventDefault();
      const p = this._toWorld(e.clientX, e.clientY);
      this._addImages(files, p.x, p.y);
    });
  }

  /** Runs `move` while the pointer is held and `up` once on release. */
  private _track(e: PointerEvent, move: (e: PointerEvent) => void, up: (e: PointerEvent) => void): void {
    e.preventDefault();
    const onMove = (ev: PointerEvent) => { if (ev.pointerId === e.pointerId) move(ev); };
    const onUp = (ev: PointerEvent) => {
      if (ev.pointerId !== e.pointerId) return;
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      up(ev);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  }

  private _startPan(e: PointerEvent): void {
    const x0 = e.clientX, y0 = e.clientY, p0 = { ...this._pan };
    let moved = false;
    this._canvas.classList.add('panning');
    this._track(e, ev => {
      if (Math.hypot(ev.clientX - x0, ev.clientY - y0) > 4) moved = true;
      this._pan = { x: p0.x + ev.clientX - x0, y: p0.y + ev.clientY - y0 };
      this._transform();
    }, ev => {
      this._canvas.classList.remove('panning');
      if (!moved && e.button === 2) this._openMenu(ev.clientX, ev.clientY);
    });
  }

  private _startDrag(e: PointerEvent, id: string): void {
    if (e.shiftKey || e.ctrlKey || e.metaKey) {
      if (this._selected.has(id)) this._selected.delete(id); else this._selected.add(id);
    } else if (!this._selected.has(id)) {
      this._selected = new Set([id]);
    }
    this._paintSelection();
    this._drawWires();
    const g = this._graph!;
    const items = g.nodes.filter(n => this._selected.has(n.id)).map(n => ({ id: n.id, x: n.x, y: n.y, el: this._nodeEl(n.id)! }));
    let dx = 0, dy = 0;
    this._track(e, ev => {
      dx = Math.round((ev.clientX - e.clientX) / this._zoom);
      dy = Math.round((ev.clientY - e.clientY) / this._zoom);
      for (const it of items) { it.el.style.left = `${it.x + dx}px`; it.el.style.top = `${it.y + dy}px`; }
      this._drawWires();
    }, () => {
      if (!dx && !dy) return;
      this._edit('Move nodes', gr => {
        for (const it of items) { const n = findNode(gr, it.id); if (n) { n.x = it.x + dx; n.y = it.y + dy; } }
      });
    });
  }

  private _startBox(e: PointerEvent): void {
    const box = this.element.querySelector('.graph-box') as HTMLElement;
    const r = this._canvas.getBoundingClientRect();
    const base = e.shiftKey ? new Set(this._selected) : new Set<string>();
    this._selected = new Set(base);
    this._paintSelection();
    this._drawWires();
    this._track(e, ev => {
      const x0 = Math.min(e.clientX, ev.clientX), x1 = Math.max(e.clientX, ev.clientX);
      const y0 = Math.min(e.clientY, ev.clientY), y1 = Math.max(e.clientY, ev.clientY);
      box.hidden = false;
      Object.assign(box.style, { left: `${x0 - r.left}px`, top: `${y0 - r.top}px`, width: `${x1 - x0}px`, height: `${y1 - y0}px` });
      this._selected = new Set(base);
      this._world.querySelectorAll<HTMLElement>('.g-node').forEach(el => {
        const b = el.getBoundingClientRect();
        if (b.left < x1 && b.right > x0 && b.top < y1 && b.bottom > y0) this._selected.add(el.dataset.node!);
      });
      this._paintSelection();
    }, () => { box.hidden = true; this._drawWires(); });
  }

  private _startWire(e: PointerEvent, pin: HTMLElement): void {
    const g = this._graph!;
    const node = pin.dataset.node!, key = pin.dataset.key!, dir = pin.dataset.pin as 'in' | 'out';
    if (e.altKey) {
      e.preventDefault();
      this._edit('Disconnect', gr => {
        gr.links = gr.links.filter(l => (dir === 'in' ? !(l.to === node && l.in === key) : !(l.from === node && l.out === key)));
      });
      return;
    }
    // Dragging from a connected input picks that wire up
    const picked = dir === 'in' ? inputLink(g, node, key) : undefined;
    const fixed: Wire['fixed'] = picked ? { node: picked.from, key: picked.out, dir: 'out' } : { node, key, dir };
    const detach = (gr: MaterialGraph) => {
      if (picked) gr.links = gr.links.filter(l => !(l.to === picked.to && l.in === picked.in));
    };
    const at = (ev: PointerEvent) => {
      const p = this._toWorld(ev.clientX, ev.clientY);
      this._wire = { fixed, x: p.x, y: p.y };
      this._drawWires();
    };
    at(e);
    this._canvas.classList.add('wiring');
    this._track(e, at, ev => {
      this._canvas.classList.remove('wiring');
      const wire = this._wire!;
      this._wire = null;
      const hit = document.elementFromPoint(ev.clientX, ev.clientY) as HTMLElement | null;
      const target = this._dropPin(hit, fixed.dir);
      if (target) {
        const link: GraphLink = fixed.dir === 'out'
          ? { from: fixed.node, out: fixed.key, to: target.node, in: target.key }
          : { from: target.node, out: target.key, to: fixed.node, in: fixed.key };
        if (picked && link.to === picked.to && link.in === picked.in) { this._drawWires(); return; }
        let ok = true;
        this._edit('Connect', gr => { detach(gr); ok = connect(gr, link); return ok; });
        if (!ok) showToast('That would make a loop: a node can’t feed itself.', 'info');
      } else if (picked) {
        this._edit('Disconnect', detach);
      } else if (hit && this._canvas.contains(hit) && !hit.closest('.g-node')) {
        this._openMenu(ev.clientX, ev.clientY, wire);
      }
      this._drawWires();
    });
  }

  /** The pin under the pointer, or the row it belongs to: pins alone are a small target. */
  private _dropPin(hit: HTMLElement | null, from: 'in' | 'out'): { node: string; key: string } | null {
    const want = from === 'out' ? 'in' : 'out';
    const pin = (hit?.closest('.g-pin') ?? hit?.closest('.g-row')?.querySelector('.g-pin')) as HTMLElement | null;
    return pin?.dataset.pin === want ? { node: pin.dataset.node!, key: pin.dataset.key! } : null;
  }

  // ------------------------------------------------------------------ parameters
  private _bindParams(): void {
    const read = (el: HTMLInputElement | HTMLSelectElement): ParamValue | null => {
      if (el instanceof HTMLInputElement) {
        if (el.type === 'checkbox') return el.checked;
        if (el.type === 'range' || el.type === 'number') {
          let v = parseFloat(el.value);
          if (!Number.isFinite(v)) return null;
          if (el.min) v = Math.max(+el.min, v);
          if (el.max) v = Math.min(+el.max, v);
          return v;
        }
      }
      return el.value;
    };
    const locate = (t: EventTarget | null) => {
      const el = t as HTMLInputElement | HTMLSelectElement;
      const key = el?.dataset?.param, node = el?.closest?.('.g-node') as HTMLElement | null;
      return key && node ? { el, key, node, id: node.dataset.node! } : null;
    };

    // While dragging: write straight into the graph, without undo entries or a rebuild
    this._world.addEventListener('input', e => {
      const hit = locate(e.target);
      if (!hit || !(hit.el instanceof HTMLInputElement) || !['range', 'color'].includes(hit.el.type)) return;
      const n = this._graph && findNode(this._graph, hit.id);
      const v = read(hit.el);
      if (!n || v === null) return;
      this._liveBefore ??= cloneGraph(this._graph!);
      n.params[hit.key] = v;
      const box = hit.node.querySelector<HTMLInputElement>(`.g-num[data-param="${hit.key}"]`);
      if (box) box.value = String(v);
      this._paintRanges(hit.node);
      this._queueApply();
    });
    this._world.addEventListener('change', e => {
      const hit = locate(e.target);
      const g = this._graph;
      if (!hit || !g || !this._material) return;
      const v = read(hit.el);
      const before = this._liveBefore ?? cloneGraph(g);
      this._liveBefore = null;
      if (v === null) { this.refresh(); return; }
      const after = cloneGraph(g);
      findNode(after, hit.id)!.params[hit.key] = v;
      const def = NODE_DEFS.get(findNode(g, hit.id)!.type)!;
      const label = [...def.params, ...def.inputs].find(p => p.key === hit.key)?.label ?? hit.key;
      this._commit(this._material, before, after, `${def.label}: ${label}`, true);
      hit.node.querySelectorAll<HTMLInputElement>(`[data-param="${hit.key}"]`).forEach(x => {
        if (x.type !== 'checkbox' && x !== hit.el) x.value = String(v);
      });
      if (hit.el instanceof HTMLInputElement && hit.el.type === 'number') hit.el.value = String(v);
      this._paintRanges(hit.node);
    });
    this._world.addEventListener('dblclick', e => {
      const hit = locate(e.target);
      const n = hit && this._graph && findNode(this._graph, hit.id);
      if (!hit || !n || !(hit.el instanceof HTMLInputElement) || hit.el.type !== 'range') return;
      this._edit('Reset value', g => { findNode(g, hit.id)!.params[hit.key] = defaultParams(NODE_DEFS.get(n.type)!)[hit.key]; });
    });
    this._world.addEventListener('click', e => {
      const btn = (e.target as HTMLElement).closest('[data-load]');
      const id = (btn?.closest('.g-node') as HTMLElement | null)?.dataset.node;
      if (!id) return;
      const input = document.createElement('input');
      input.type = 'file';
      input.accept = '.png,.jpg,.jpeg,.webp,.bmp,.tga';
      input.addEventListener('change', () => {
        const f = input.files?.[0];
        if (!f) return;
        textureResolver.addFiles([f]);
        const fileId = textureResolver.getIdForFile(f) || textureResolver.generateFileId(f);
        this._edit('Set image', g => { findNode(g, id)!.params.file = fileId; });
      });
      input.click();
    });
  }

  private _addImages(files: File[], x: number, y: number): void {
    textureResolver.addFiles(files);
    this._edit('Add images', g => {
      files.forEach((f, i) => {
        const data = /(normal|nrm|rough|metal|ao|occlusion|height|bump|disp|orm|arm|mask|opacity)/i.test(f.name);
        g.nodes.push({
          id: nextId(g), type: 'texture', x: x + i * 30, y: y + i * 30,
          params: { ...defaultParams(NODE_DEFS.get('texture')!), file: textureResolver.getIdForFile(f) || textureResolver.generateFileId(f), space: data ? 'linear' : 'srgb' },
        });
      });
    });
  }

  // ------------------------------------------------------------------ add-node menu
  private _openMenu(x: number, y: number, wire: Wire | null = null): void {
    if (!this._graph) return;
    const host = this.element.getBoundingClientRect();
    const p = this._toWorld(x, y);
    this._menuDrop = { x: p.x, y: p.y, wire };
    this._menu.hidden = false;
    const w = this._menu.offsetWidth, h = this._menu.offsetHeight;
    this._menu.style.left = `${Math.max(4, Math.min(x - host.left, host.width - w - 6))}px`;
    this._menu.style.top = `${Math.max(4, Math.min(y - host.top, host.height - h - 6))}px`;
    const input = this._menu.querySelector('input')!;
    input.value = '';
    this._fillMenu('');
    input.focus();
  }

  private _closeMenu(): void { this._menu.hidden = true; }

  private _fillMenu(query: string): void {
    const q = query.trim().toLowerCase();
    const dir = this._menuDrop.wire?.fixed.dir;
    const fits = (d: NodeDef) => d.type !== OUTPUT_TYPE && (dir === 'out' ? d.inputs.length > 0 : dir === 'in' ? d.outputs.length > 0 : true)
      && (!q || `${d.label} ${d.category} ${d.hint ?? ''}`.toLowerCase().includes(q));
    const list = NODE_LIST.filter(fits);
    // Names starting with the query first, so "add" finds Add before Gradient
    if (q) list.sort((a, b) => Number(b.label.toLowerCase().startsWith(q)) - Number(a.label.toLowerCase().startsWith(q)));
    let cat = '', html = '';
    for (const d of list) {
      if (!q && d.category !== cat) { cat = d.category; html += `<div class="graph-menu-cat">${cat}</div>`; }
      html += `<button type="button" data-add="${d.type}" title="${escapeHtml(d.hint ?? '')}">${d.label}</button>`;
    }
    const el = this._menu.querySelector('.graph-menu-list')!;
    el.innerHTML = html || '<div class="graph-menu-cat">No matching node</div>';
    el.querySelector('button')?.classList.add('active');
  }

  private _bindMenu(): void {
    const input = this._menu.querySelector('input')!;
    const list = this._menu.querySelector('.graph-menu-list')!;
    input.addEventListener('input', () => this._fillMenu(input.value));
    list.addEventListener('click', e => {
      const b = (e.target as HTMLElement).closest<HTMLElement>('[data-add]');
      if (b) this._addNode(b.dataset.add!);
    });
    this._menu.addEventListener('keydown', e => {
      e.stopPropagation();
      const items = [...list.querySelectorAll<HTMLElement>('[data-add]')];
      const i = items.findIndex(b => b.classList.contains('active'));
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        items[i]?.classList.remove('active');
        const n = items[(i + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length];
        n?.classList.add('active');
        n?.scrollIntoView({ block: 'nearest' });
      } else if (e.key === 'Enter' && items[i]) {
        e.preventDefault();
        this._addNode(items[i].dataset.add!);
      } else if (e.key === 'Escape') {
        this._closeMenu();
        this._canvas.focus({ preventScroll: true });
      }
    });
    document.addEventListener('pointerdown', e => {
      if (!this._menu.hidden && !this.element.contains(e.target as Node)) this._closeMenu();
    });
  }

  private _addNode(type: string): void {
    const def = NODE_DEFS.get(type);
    if (!def) return;
    const { x, y, wire } = this._menuDrop;
    this._closeMenu();
    let id = '';
    this._edit(`Add ${def.label}`, g => {
      id = nextId(g);
      g.nodes.push({ id, type, x: Math.round(wire?.fixed.dir === 'in' ? x - 200 : x), y: Math.round(y - 20), params: defaultParams(def) });
      if (wire?.fixed.dir === 'out') {
        // Prefer a data input over UV, unless the wire carries UVs
        const src = NODE_DEFS.get(findNode(g, wire.fixed.node)!.type)!.outputs.find(o => o.key === wire.fixed.key);
        const pin = (src?.type === 'vec2' ? def.inputs.find(i => i.uv) : undefined) ?? def.inputs.find(i => !i.uv) ?? def.inputs[0];
        if (pin) connect(g, { from: wire.fixed.node, out: wire.fixed.key, to: id, in: pin.key });
      } else if (wire) {
        connect(g, { from: id, out: def.outputs[0].key, to: wire.fixed.node, in: wire.fixed.key });
      }
    });
    this._selected = new Set([id]);
    this._paintSelection();
    this._drawWires();
    this._canvas.focus({ preventScroll: true });
  }

  // ------------------------------------------------------------------ keyboard
  private _bindKeys(): void {
    this.element.addEventListener('keyup', e => { if (e.code === 'Space') this._space = false; });
    this.element.addEventListener('keydown', e => {
      const t = e.target as HTMLElement;
      if (t instanceof HTMLInputElement || t instanceof HTMLSelectElement) {
        if (e.key === 'Enter' && t instanceof HTMLInputElement) t.blur();
        return;
      }
      const g = this._graph;
      const mod = e.ctrlKey || e.metaKey, key = e.key.toLowerCase();
      // App-wide commands pass through; viewport hotkeys (W, E, R, 4-8...) must not fire from here
      if ((mod && ['z', 'y', 'o', 'enter'].includes(key)) || (!mod && (key === 'g' || key === '?'))) return;
      e.stopPropagation();
      if (!g) return;
      const copy = () => ({
        nodes: g.nodes.filter(n => this._selected.has(n.id) && n.type !== OUTPUT_TYPE).map(n => ({ ...n, params: { ...n.params } })),
        links: g.links.filter(l => this._selected.has(l.from) && this._selected.has(l.to)).map(l => ({ ...l })),
      });
      const paste = (clip: { nodes: GraphNode[]; links: GraphLink[] }, dx: number, dy: number, what: string) => {
        if (!clip.nodes.length) return;
        let ids: string[] = [];
        this._edit(what, gr => { ids = pasteNodes(gr, clip.nodes, clip.links, dx, dy); });
        this._selected = new Set(ids);
        this._paintSelection();
        this._drawWires();
      };

      if (e.code === 'Space') { e.preventDefault(); this._space = true; return; }
      if (mod) {
        if (key === 'a') { e.preventDefault(); this._selected = new Set(g.nodes.map(n => n.id)); this._paintSelection(); this._drawWires(); }
        if (key === 'c') this._clipboard = copy();
        if (key === 'v' && this._clipboard?.nodes.length) {
          const p = this._toWorld(this._pointer.x, this._pointer.y), c = this._clipboard;
          paste(c, Math.round(p.x - Math.min(...c.nodes.map(n => n.x))), Math.round(p.y - Math.min(...c.nodes.map(n => n.y))), 'Paste nodes');
        }
        if (key === 'd') { e.preventDefault(); paste(copy(), 40, 40, 'Duplicate nodes'); }
        return;
      }
      if (e.key === 'Delete' || e.key === 'Backspace') {
        const ids = [...this._selected].filter(id => findNode(g, id)?.type !== OUTPUT_TYPE);
        if (ids.length) this._edit('Delete nodes', gr => removeNodes(gr, ids));
      } else if (e.key === 'Tab') {
        e.preventDefault();
        const r = this._canvas.getBoundingClientRect(), p = this._pointer;
        const inside = p.x > r.left && p.x < r.right && p.y > r.top && p.y < r.bottom;
        this._openMenu(inside ? p.x : r.left + 60, inside ? p.y : r.top + 20);
      } else if (key === 'f') {
        this.frame();
      } else if (e.key === 'Escape') {
        this._selected.clear();
        this._paintSelection();
        this._drawWires();
      }
    });
  }

  private _bindResizer(): void {
    const handle = this.element.querySelector('.graph-resizer') as HTMLElement;
    handle.addEventListener('pointerdown', e => {
      const h0 = this.element.offsetHeight;
      const max = (this.element.parentElement?.clientHeight ?? 800) - 160;
      this._track(e, ev => {
        this.element.style.height = `${Math.round(Math.max(180, Math.min(max, h0 + e.clientY - ev.clientY)))}px`;
      }, () => savePrefs({ graphHeight: this.element.offsetHeight }));
    });
  }
}

/** Reads a saved graph, rejecting anything the editor could not handle. */
export function parseGraph(text: string): MaterialGraph {
  const raw = JSON.parse(text);
  if (raw?.version !== 1 || !Array.isArray(raw.nodes) || !Array.isArray(raw.links)) throw new Error('not a material graph file');
  const g: MaterialGraph = { version: 1, resolution: [512, 1024, 2048, 4096].includes(raw.resolution) ? raw.resolution : 1024, nodes: [], links: [] };
  for (const n of raw.nodes) {
    const def = NODE_DEFS.get(n?.type);
    if (!def || !/^n\d+$/.test(n.id) || findNode(g, n.id)) throw new Error(`unknown or invalid node "${n?.type}"`);
    const params = defaultParams(def);
    for (const k of Object.keys(params)) if (typeof n.params?.[k] === typeof params[k]) params[k] = n.params[k];
    if (def.type === 'texture' && params.file) {
      // The same image may have been loaded from another folder or on another day
      const file = textureResolver.getAllRegisteredFiles().find(f => f.name.toLowerCase() === baseName(String(params.file)).toLowerCase());
      if (file) params.file = textureResolver.getIdForFile(file) ?? params.file;
    }
    g.nodes.push({ id: n.id, type: def.type, x: Number(n.x) || 0, y: Number(n.y) || 0, params });
  }
  if (g.nodes.filter(n => n.type === OUTPUT_TYPE).length !== 1) throw new Error('it needs exactly one Material Output node');
  for (const l of raw.links) {
    const from = findNode(g, l?.from), to = findNode(g, l?.to);
    const ok = from && to && NODE_DEFS.get(from.type)!.outputs.some(o => o.key === l.out) && NODE_DEFS.get(to.type)!.inputs.some(i => i.key === l.in);
    if (ok) connect(g, { from: l.from, out: l.out, to: l.to, in: l.in });
  }
  return g;
}
