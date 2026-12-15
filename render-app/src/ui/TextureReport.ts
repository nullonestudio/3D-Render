import { TextureReportData, textureResolver } from '../textures/TextureResolver';
import { formatBytes } from '../textures/TextureProcessing';
import { escapeHtml } from './escape';

export interface TextureReportCallbacks {
  onLocateFiles: () => void;
  onIgnore?: () => void;
}

export class TextureReport {
  private _el: HTMLElement;
  private _callbacks?: TextureReportCallbacks;
  private _currentData: TextureReportData | null = null;

  constructor() {
    this._el = document.createElement('div');
    this._el.id = 'texture-report-banner';
    this._el.className = 'texture-report-banner hidden';
    document.body.appendChild(this._el);
  }

  setCallbacks(callbacks: TextureReportCallbacks): void {
    this._callbacks = callbacks;
  }

  show(data: TextureReportData): void {
    this._currentData = data;
    this._render();
    this._el.classList.remove('hidden');
  }

  hide(): void {
    this._el.classList.add('hidden');
  }

  private _render(): void {
    if (!this._currentData) return;
    const { requestedCount, resolvedCount, missingFiles, unsupportedFiles, totalMemoryBytes } =
      this._currentData;

    const isWarnMem = totalMemoryBytes > 1.5 * 1024 * 1024 * 1024;
    const memStr = formatBytes(totalMemoryBytes);

    let statusClass = 'status-ok';
    let statusText = `Textures: ${resolvedCount} found`;
    if (missingFiles.length > 0) {
      statusClass = 'status-warn';
      statusText = `Textures: ${resolvedCount} found, ${missingFiles.length} missing`;
    }

    const missingListHtml =
      missingFiles.length > 0
        ? `<div class="missing-list-tag" title="${escapeHtml(missingFiles.join(', '))}">Missing: ${missingFiles.slice(0, 3).map(escapeHtml).join(', ')}${missingFiles.length > 3 ? ` +${missingFiles.length - 3} more` : ''}</div>`
        : '';

    const unsupportedHtml =
      unsupportedFiles.length > 0
        ? `<div class="unsupported-tag">Unsupported format: ${unsupportedFiles.map(escapeHtml).join(', ')}</div>`
        : '';

    this._el.innerHTML = `
      <div class="report-content ${statusClass}">
        <div class="report-main">
          <span class="report-title">📦 ${statusText}</span>
          <span class="report-sep">|</span>
          <span class="report-mem ${isWarnMem ? 'mem-warn' : ''}">Est. GPU: ${memStr}${isWarnMem ? ' ⚠️ High GPU Memory' : ''}</span>
          ${missingListHtml}
          ${unsupportedHtml}
        </div>
        <div class="report-actions">
          ${
            missingFiles.length > 0
              ? `<button id="btn-report-locate" class="btn-locate">Locate files...</button>`
              : ''
          }
          <button id="btn-report-ignore" class="btn-ignore" title="Dismiss">✕</button>
        </div>
      </div>
    `;

    this._el.querySelector('#btn-report-locate')?.addEventListener('click', () => {
      this._callbacks?.onLocateFiles();
    });

    this._el.querySelector('#btn-report-ignore')?.addEventListener('click', () => {
      this.hide();
      this._callbacks?.onIgnore?.();
    });
  }
}

