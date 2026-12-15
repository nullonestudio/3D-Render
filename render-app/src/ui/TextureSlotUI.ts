import * as THREE from 'three';
import { MaterialTextureState, SlotName, TextureRef, createDefaultMaterialState } from '../types/settings';
import { appState } from '../app/state';
import { commandStack } from '../app/commands';
import { textureLibrary } from '../textures/TextureLibrary';
import { textureResolver } from '../textures/TextureResolver';
import { applyTextureStateToMaterial, syncAllMaterials } from '../textures/TextureSlots';
import { classifyTextureFileName, ClassifiedSlot } from '../textures/TextureNaming';
import { showToast } from './toast';
import { escapeHtml } from './escape';

const ALL_SLOTS: { key: SlotName; label: string }[] = [
  { key: 'baseColor', label: 'Base Color' },
  { key: 'normal', label: 'Normal' },
  { key: 'roughness', label: 'Roughness' },
  { key: 'metalness', label: 'Metalness' },
  { key: 'ao', label: 'Ambient Occlusion' },
  { key: 'emissive', label: 'Emissive' },
  { key: 'opacity', label: 'Opacity / Alpha' },
  { key: 'height', label: 'Height / Bump' },
];

export class TextureSlotUI {
  private _container: HTMLElement;
  private _selectedMaterialName: string | null = null;
  private _sceneRoot: THREE.Object3D | null = null;
  private _gearOpenSlots: Set<string> = new Set();

  constructor(container: HTMLElement) {
    this._container = container;
  }

  setSceneRoot(root: THREE.Object3D | null): void {
    this._sceneRoot = root;
  }

  setSelectedMaterial(name: string | null): void {
    this._selectedMaterialName = name;
    this.render();
  }

  render(): void {
    if (!this._selectedMaterialName) {
      this._container.innerHTML = `<div class="tex-empty-hint">Select a material above to edit texture maps.</div>`;
      return;
    }

    const matName = this._selectedMaterialName;
    const state = appState.settings.textures.byMaterial[matName] || createDefaultMaterialState();

    const hasRoughMap = Boolean(state.packedORM || state.slots.roughness);
    const hasMetalMap = Boolean(state.packedORM || state.slots.metalness);

    this._container.innerHTML = `
      <div class="texture-slots-view">
        <!-- Packed ORM toggle -->
        <div class="orm-toggle-row">
          <label class="checkbox-label" title="Single texture driving Ambient Occlusion (R), Roughness (G), and Metalness (B)">
            <input type="checkbox" id="chk-use-orm" ${state.packedORM ? 'checked' : ''}>
            <strong>Packed ORM / ARM Map</strong>
          </label>
        </div>

        ${
          state.packedORM
            ? this._buildSlotHtml('packedORM', 'Packed ORM (R:AO, G:Rough, B:Metal)', state.packedORM, true)
            : ''
        }

        <div class="slots-list">
          ${ALL_SLOTS.filter(s => !state.packedORM || (s.key !== 'ao' && s.key !== 'roughness' && s.key !== 'metalness'))
            .map(s => this._buildSlotHtml(s.key, s.label, state.slots[s.key], false))
            .join('')}
        </div>

        <!-- Material Level Settings -->
        <div class="mat-level-settings">
          <div class="settings-title">Material Map Controls</div>

          <!-- Tiling & Offset -->
          <div class="field-grid">
            <label>Repeat X<input type="number" id="m-rep-x" value="${state.repeat[0]}" step="0.5" min="0.1"></label>
            <label>Repeat Y<input type="number" id="m-rep-y" value="${state.repeat[1]}" step="0.5" min="0.1"></label>
            <label>Offset X<input type="number" id="m-off-x" value="${state.offset[0]}" step="0.1"></label>
            <label>Offset Y<input type="number" id="m-off-y" value="${state.offset[1]}" step="0.1"></label>
          </div>

          <div class="field-grid">
            <label>Rotation<input type="range" id="m-rot" min="0" max="360" step="5" value="${Math.round((state.rotation * 180) / Math.PI)}"><span id="v-m-rot">${Math.round((state.rotation * 180) / Math.PI)}°</span></label>
            <label>Wrap Mode<select id="m-wrap">
              <option value="repeat" ${state.wrap === 'repeat' ? 'selected' : ''}>Repeat</option>
              <option value="mirror" ${state.wrap === 'mirror' ? 'selected' : ''}>Mirror</option>
              <option value="clamp" ${state.wrap === 'clamp' ? 'selected' : ''}>Clamp</option>
            </select></label>
          </div>

          <!-- Strengths -->
          <label>Normal Scale<input type="range" id="m-normal-scale" min="0" max="3" step="0.05" value="${state.normalScale}"><span id="v-m-norm">${state.normalScale.toFixed(2)}</span></label>
          <label class="checkbox-label" title="DirectX format inverts green Y channel">
            <input type="checkbox" id="m-flip-normal-y" ${state.flipNormalY ? 'checked' : ''}> Flip Normal Y (DirectX)
          </label>

          <label>AO Intensity<input type="range" id="m-ao-intensity" min="0" max="3" step="0.1" value="${state.aoIntensity}"><span id="v-m-ao">${state.aoIntensity.toFixed(1)}</span></label>
          <label>Emissive Intensity<input type="range" id="m-emissive-intensity" min="0" max="5" step="0.1" value="${state.emissiveIntensity}"><span id="v-m-emi">${state.emissiveIntensity.toFixed(1)}</span></label>
          <label>Bump Scale<input type="range" id="m-bump-scale" min="0" max="0.5" step="0.01" value="${state.bumpScale}"><span id="v-m-bump">${state.bumpScale.toFixed(2)}</span></label>

          <!-- Roughness / Metalness Multipliers when maps are present -->
          ${
            hasRoughMap
              ? `<label><span class="badge map-badge">Map Controlled</span> Roughness Multiplier
                  <input type="range" id="m-rough-mult" min="0" max="2" step="0.05" value="${state.roughnessMultiplier}">
                  <span id="v-m-rough-mult">${state.roughnessMultiplier.toFixed(2)}</span>
                 </label>`
              : ''
          }
          ${
            hasMetalMap
              ? `<label><span class="badge map-badge">Map Controlled</span> Metalness Multiplier
                  <input type="range" id="m-metal-mult" min="0" max="2" step="0.05" value="${state.metalnessMultiplier}">
                  <span id="v-m-metal-mult">${state.metalnessMultiplier.toFixed(2)}</span>
                 </label>`
              : ''
          }

          <!-- Alpha Mode -->
          <div class="field-grid">
            <label>Alpha Mode<select id="m-alpha-mode">
              <option value="opaque" ${state.alphaMode === 'opaque' ? 'selected' : ''}>Opaque</option>
              <option value="cutout" ${state.alphaMode === 'cutout' ? 'selected' : ''}>Cutout (Mask)</option>
              <option value="blend" ${state.alphaMode === 'blend' ? 'selected' : ''}>Blend (Transparent)</option>
            </select></label>
            ${
              state.alphaMode === 'cutout'
                ? `<label>Cutoff<input type="range" id="m-alpha-cutoff" min="0.01" max="0.99" step="0.05" value="${state.alphaCutoff}"><span id="v-m-cutoff">${state.alphaCutoff.toFixed(2)}</span></label>`
                : ''
            }
          </div>
        </div>
      </div>
    `;

    this._bindEvents();
  }

  private _buildSlotHtml(
    key: string,
    label: string,
    ref: TextureRef | undefined,
    isORM: boolean
  ): string {
    const isGearOpen = this._gearOpenSlots.has(key);
    const hasTexture = Boolean(ref);
    const dimText = hasTexture ? `${ref!.width}×${ref!.height}` : 'None';
    const nameText = hasTexture ? ref!.fileName : 'Drop texture or click Load';

    return `
      <div class="slot-row ${hasTexture ? 'has-texture' : 'empty-slot'}" data-slot="${key}">
        <div class="slot-thumbnail" id="thumb-${key}">
          ${hasTexture ? '🖼️' : '—'}
        </div>
        <div class="slot-info">
          <div class="slot-label">${label}</div>
          <div class="slot-filename" title="${escapeHtml(nameText)}">${escapeHtml(nameText)}</div>
          <div class="slot-dim">${dimText}</div>
        </div>
        <div class="slot-actions">
          <input type="file" id="slot-file-${key}" accept=".png,.jpg,.jpeg,.webp,.bmp,.tga" style="display:none">
          <button class="btn-slot-load" data-slot="${key}" title="Load texture">Load</button>
          ${hasTexture ? `<button class="btn-slot-clear" data-slot="${key}" title="Clear slot">✕</button>` : ''}
          <button class="btn-slot-gear ${isGearOpen ? 'active' : ''}" data-slot="${key}" title="Slot settings">⚙</button>
        </div>
      </div>
      ${
        isGearOpen
          ? `
        <div class="slot-gear-panel" data-slot="${key}">
          <label class="checkbox-label">
            <input type="checkbox" class="chk-slot-invert" data-slot="${key}" ${ref?.invert ? 'checked' : ''}> Invert Values (Roughness / AO)
          </label>
          ${
            key === 'ao'
              ? `<label>UV Set<select class="sel-slot-uv" data-slot="${key}">
                  <option value="0" ${ref?.uvSet === 0 ? 'selected' : ''}>UV 0 (Default)</option>
                  <option value="1" ${ref?.uvSet === 1 ? 'selected' : ''}>UV 1 (Lightmap UV)</option>
                </select></label>`
              : ''
          }
        </div>
      `
          : ''
      }
    `;
  }

  private _bindEvents(): void {
    const matName = this._selectedMaterialName;
    if (!matName) return;

    // Packed ORM checkbox
    this._container.querySelector('#chk-use-orm')?.addEventListener('change', e => {
      const checked = (e.target as HTMLInputElement).checked;
      this._mutateState(s => {
        if (!checked) {
          s.packedORM = undefined;
        } else if (!s.packedORM) {
          s.packedORM = {
            fileId: '',
            fileName: 'No file',
            width: 2048,
            height: 2048,
            invert: false,
            uvSet: 0,
          };
        }
      }, 'Toggle Packed ORM');
    });

    // Slot action buttons (Load, Clear, Gear)
    this._container.querySelectorAll('.btn-slot-load').forEach(btn => {
      btn.addEventListener('click', () => {
        const slotKey = (btn as HTMLElement).dataset.slot!;
        const input = this._container.querySelector(`#slot-file-${slotKey}`) as HTMLInputElement;
        input?.click();
      });
    });

    this._container.querySelectorAll('input[type="file"][id^="slot-file-"]').forEach(input => {
      input.addEventListener('change', async e => {
        const slotKey = (e.target as HTMLElement).id.replace('slot-file-', '');
        const file = (e.target as HTMLInputElement).files?.[0];
        if (file) {
          await this._assignFileToSlot(slotKey, file);
        }
      });
    });

    this._container.querySelectorAll('.btn-slot-clear').forEach(btn => {
      btn.addEventListener('click', () => {
        const slotKey = (btn as HTMLElement).dataset.slot!;
        this._mutateState(s => {
          if (slotKey === 'packedORM') {
            s.packedORM = undefined;
          } else {
            delete s.slots[slotKey as SlotName];
          }
        }, `Clear ${slotKey} map`);
      });
    });

    this._container.querySelectorAll('.btn-slot-gear').forEach(btn => {
      btn.addEventListener('click', () => {
        const slotKey = (btn as HTMLElement).dataset.slot!;
        if (this._gearOpenSlots.has(slotKey)) {
          this._gearOpenSlots.delete(slotKey);
        } else {
          this._gearOpenSlots.add(slotKey);
        }
        this.render();
      });
    });

    this._container.querySelectorAll('.chk-slot-invert').forEach(chk => {
      chk.addEventListener('change', e => {
        const slotKey = (chk as HTMLElement).dataset.slot!;
        const checked = (e.target as HTMLInputElement).checked;
        this._mutateState(s => {
          const target = slotKey === 'packedORM' ? s.packedORM : s.slots[slotKey as SlotName];
          if (target) target.invert = checked;
        }, `Invert ${slotKey}`);
      });
    });

    this._container.querySelectorAll('.sel-slot-uv').forEach(sel => {
      sel.addEventListener('change', e => {
        const slotKey = (sel as HTMLElement).dataset.slot!;
        const val = parseInt((e.target as HTMLSelectElement).value, 10) as 0 | 1;
        this._mutateState(s => {
          const target = slotKey === 'packedORM' ? s.packedORM : s.slots[slotKey as SlotName];
          if (target) target.uvSet = val;
        }, `Change UV Set ${slotKey}`);
      });
    });

    // Material-level controls
    const bindNum = (id: string, updater: (s: MaterialTextureState, val: number) => void, desc: string) => {
      this._container.querySelector(id)?.addEventListener('change', e => {
        const val = parseFloat((e.target as HTMLInputElement).value);
        this._mutateState(s => updater(s, val), desc);
      });
    };

    const bindRange = (
      id: string,
      valId: string,
      updater: (s: MaterialTextureState, val: number) => void,
      formatter: (v: number) => string,
      desc: string
    ) => {
      const el = this._container.querySelector(id) as HTMLInputElement;
      const display = this._container.querySelector(valId);
      el?.addEventListener('input', () => {
        const val = parseFloat(el.value);
        if (display) display.textContent = formatter(val);
      });
      el?.addEventListener('change', () => {
        const val = parseFloat(el.value);
        this._mutateState(s => updater(s, val), desc);
      });
    };

    bindNum('#m-rep-x', (s, v) => { s.repeat[0] = v; }, 'Repeat X');
    bindNum('#m-rep-y', (s, v) => { s.repeat[1] = v; }, 'Repeat Y');
    bindNum('#m-off-x', (s, v) => { s.offset[0] = v; }, 'Offset X');
    bindNum('#m-off-y', (s, v) => { s.offset[1] = v; }, 'Offset Y');

    bindRange('#m-rot', '#v-m-rot', (s, v) => { s.rotation = (v * Math.PI) / 180; }, v => `${v}°`, 'Rotation');
    bindRange('#m-normal-scale', '#v-m-norm', (s, v) => { s.normalScale = v; }, v => v.toFixed(2), 'Normal Scale');
    bindRange('#m-ao-intensity', '#v-m-ao', (s, v) => { s.aoIntensity = v; }, v => v.toFixed(1), 'AO Intensity');
    bindRange('#m-emissive-intensity', '#v-m-emi', (s, v) => { s.emissiveIntensity = v; }, v => v.toFixed(1), 'Emissive Intensity');
    bindRange('#m-bump-scale', '#v-m-bump', (s, v) => { s.bumpScale = v; }, v => v.toFixed(2), 'Bump Scale');
    bindRange('#m-rough-mult', '#v-m-rough-mult', (s, v) => { s.roughnessMultiplier = v; }, v => v.toFixed(2), 'Roughness Multiplier');
    bindRange('#m-metal-mult', '#v-m-metal-mult', (s, v) => { s.metalnessMultiplier = v; }, v => v.toFixed(2), 'Metalness Multiplier');

    this._container.querySelector('#m-flip-normal-y')?.addEventListener('change', e => {
      const checked = (e.target as HTMLInputElement).checked;
      this._mutateState(s => { s.flipNormalY = checked; }, 'Flip Normal Y');
    });

    this._container.querySelector('#m-wrap')?.addEventListener('change', e => {
      const val = (e.target as HTMLSelectElement).value as any;
      this._mutateState(s => { s.wrap = val; }, 'Wrap Mode');
    });

    this._container.querySelector('#m-alpha-mode')?.addEventListener('change', e => {
      const val = (e.target as HTMLSelectElement).value as any;
      this._mutateState(s => { s.alphaMode = val; }, 'Alpha Mode');
    });

    bindRange('#m-alpha-cutoff', '#v-m-cutoff', (s, v) => { s.alphaCutoff = v; }, v => v.toFixed(2), 'Alpha Cutoff');

    // Drag-and-drop onto slots
    this._container.querySelectorAll('.slot-row').forEach(row => {
      const slotKey = (row as HTMLElement).dataset.slot!;
      row.addEventListener('dragover', e => {
        e.preventDefault();
        row.classList.add('drag-hover');
      });
      row.addEventListener('dragleave', () => {
        row.classList.remove('drag-hover');
      });
      row.addEventListener('drop', (e: Event) => {
        const dragEvent = e as DragEvent;
        dragEvent.preventDefault();
        row.classList.remove('drag-hover');
        const files = dragEvent.dataTransfer?.files;
        if (!files || files.length === 0) return;

        if (files.length === 1) {
          this._assignFileToSlot(slotKey, files[0]);
        } else {
          // Multi-file drop: show chooser/preview dialog
          this._handleMultiFileDrop(Array.from(files));
        }
      });
    });
  }

  private async _assignFileToSlot(slotKey: string, file: File): Promise<void> {
    const matName = this._selectedMaterialName;
    if (!matName) return;

    textureResolver.addFiles([file]);
    const fileId = textureResolver.getIdForFile(file) || textureResolver.generateFileId(file);

    // Decode size
    let width = 2048;
    let height = 2048;
    try {
      const img = new Image();
      const url = URL.createObjectURL(file);
      await new Promise((res, rej) => {
        img.onload = () => {
          width = img.naturalWidth || 2048;
          height = img.naturalHeight || 2048;
          res(null);
        };
        img.onerror = rej;
        img.src = url;
      });
      URL.revokeObjectURL(url);
    } catch { /* use fallback 2048 */ }

    const ref: TextureRef = {
      fileId,
      fileName: file.name,
      width,
      height,
      invert: false,
      uvSet: 0,
    };

    this._mutateState(s => {
      if (slotKey === 'packedORM') {
        s.packedORM = ref;
      } else {
        s.slots[slotKey as SlotName] = ref;
      }
    }, `Assign ${file.name} to ${slotKey}`);

    showToast(`Assigned ${file.name} to ${slotKey}`, 'success');
  }

  /**
   * Displays preview modal for multi-file drop assignment.
   */
  private _handleMultiFileDrop(files: File[]): void {
    const matName = this._selectedMaterialName;
    if (!matName) return;

    const assignments: { file: File; slot: ClassifiedSlot | null; flipNormalY?: boolean }[] = [];

    for (const file of files) {
      const cl = classifyTextureFileName(file.name, [matName]);
      assignments.push({ file, slot: cl.slot, flipNormalY: cl.flipNormalY });
    }

    // Create modal dialog
    const modal = document.createElement('div');
    modal.className = 'tex-preview-modal-backdrop';
    modal.innerHTML = `
      <div class="tex-preview-modal">
        <h3>Assign Textures to Material "${escapeHtml(matName)}"</h3>
        <p>Review the automatic slot assignment before applying:</p>
        <div class="assignment-rows">
          ${assignments.map((a, i) => `
            <div class="assign-row" data-idx="${i}">
              <span class="file-name" title="${escapeHtml(a.file.name)}">📄 ${escapeHtml(a.file.name)}</span>
              <span class="arrow">➔</span>
              <select class="sel-assign-slot" data-idx="${i}">
                <option value="none">-- Skip --</option>
                <option value="packedORM" ${a.slot === 'packedORM' ? 'selected' : ''}>Packed ORM</option>
                ${ALL_SLOTS.map(s => `
                  <option value="${s.key}" ${a.slot === s.key ? 'selected' : ''}>${s.label}</option>
                `).join('')}
              </select>
            </div>
          `).join('')}
        </div>
        <div class="modal-buttons">
          <button id="btn-cancel-assign" class="btn-cancel">Cancel</button>
          <button id="btn-apply-assign" class="btn-primary">Apply Assignment</button>
        </div>
      </div>
    `;

    document.body.appendChild(modal);

    modal.querySelector('#btn-cancel-assign')?.addEventListener('click', () => {
      modal.remove();
    });

    modal.querySelector('#btn-apply-assign')?.addEventListener('click', async () => {
      modal.remove();

      // Read current selections from modal
      const selects = modal.querySelectorAll('.sel-assign-slot') as NodeListOf<HTMLSelectElement>;
      for (const sel of Array.from(selects)) {
        const idx = parseInt(sel.dataset.idx!, 10);
        const slotChoice = sel.value;
        if (slotChoice !== 'none') {
          await this._assignFileToSlot(slotChoice, assignments[idx].file);
          if (assignments[idx].flipNormalY) {
            this._mutateState(s => { s.flipNormalY = true; }, 'Flip Normal Y');
          }
        }
      }
    });
  }

  private _mutateState(updater: (state: MaterialTextureState) => void, desc: string): void {
    const matName = this._selectedMaterialName;
    if (!matName) return;

    const prevState = JSON.parse(
      JSON.stringify(appState.settings.textures.byMaterial[matName] || createDefaultMaterialState())
    );

    const execute = () => {
      appState.update(s => {
        if (!s.textures.byMaterial[matName]) {
          s.textures.byMaterial[matName] = createDefaultMaterialState();
        }
        updater(s.textures.byMaterial[matName]);
      });
      this.render();
      if (this._sceneRoot) {
        syncAllMaterials(this._sceneRoot, appState.settings.textures.viewportMaxSize);
      }
    };

    const undo = () => {
      appState.update(s => {
        s.textures.byMaterial[matName] = JSON.parse(JSON.stringify(prevState));
      });
      this.render();
      if (this._sceneRoot) {
        syncAllMaterials(this._sceneRoot, appState.settings.textures.viewportMaxSize);
      }
    };

    commandStack.execute({
      execute,
      undo,
      description: `${desc} on ${matName}`,
    });
  }
}
