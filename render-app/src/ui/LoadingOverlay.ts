export class LoadingOverlay {
  private _el: HTMLElement;
  private _bar: HTMLElement;
  private _status: HTMLElement;
  private _pct: HTMLElement;
  private _elapsed: HTMLElement;
  private _cancelBtn: HTMLButtonElement;
  private _onCancel?: () => void;
  private _startTime = 0;
  private _timer = 0;
  private _lastPct = 0;

  constructor() {
    this._el = document.createElement('div');
    this._el.id = 'loading-overlay';
    this._el.innerHTML = `
      <div class="loading-box" role="progressbar" aria-valuemin="0" aria-valuemax="100">
        <div class="loading-head">
          <div class="loading-title">Loading</div>
          <div class="loading-pct">0%</div>
        </div>
        <div class="loading-bar-wrap"><div class="loading-bar-fill"></div></div>
        <div class="loading-foot">
          <div class="loading-status">Starting…</div>
          <div class="loading-elapsed"></div>
        </div>
        <button class="btn cancel-btn" hidden>Cancel <kbd>Esc</kbd></button>
      </div>
    `;
    document.body.appendChild(this._el);
    this._bar = this._el.querySelector('.loading-bar-fill')!;
    this._status = this._el.querySelector('.loading-status')!;
    this._pct = this._el.querySelector('.loading-pct')!;
    this._elapsed = this._el.querySelector('.loading-elapsed')!;
    this._cancelBtn = this._el.querySelector('.cancel-btn')!;
    this._cancelBtn.addEventListener('click', () => this._onCancel?.());
    document.addEventListener('keydown', e => {
      if (e.key === 'Escape' && this.visible && this._onCancel) this._onCancel();
    });
    this.hide();
  }

  get visible(): boolean {
    return this._el.style.display !== 'none';
  }

  show(title = 'Loading', showCancel = false, onCancel?: () => void): void {
    this._el.querySelector('.loading-title')!.textContent = title;
    this._el.style.display = 'flex';
    this._onCancel = showCancel ? onCancel : undefined;
    this._cancelBtn.hidden = !showCancel;
    this._startTime = performance.now();
    this._lastPct = 0;
    window.clearInterval(this._timer);
    this._timer = window.setInterval(() => this._tickElapsed(), 500);
    this.update(0, 'Starting…');
  }

  update(pct: number, status: string): void {
    const p = Math.max(0, Math.min(1, pct));
    this._lastPct = p;
    this._bar.style.width = `${p * 100}%`;
    this._pct.textContent = `${Math.round(p * 100)}%`;
    this._el.querySelector('.loading-box')!.setAttribute('aria-valuenow', String(Math.round(p * 100)));
    this._status.textContent = status;
    this._tickElapsed();
  }

  /** Changes the status line without moving the progress bar. */
  setStatus(status: string): void {
    this._status.textContent = status;
  }

  /** Elapsed time plus a rough ETA once progress is meaningful. */
  private _tickElapsed(): void {
    const sec = (performance.now() - this._startTime) / 1000;
    if (sec < 1.5) { this._elapsed.textContent = ''; return; }
    let text = `${Math.round(sec)}s`;
    if (this._lastPct > 0.05 && this._lastPct < 1) {
      const remaining = sec * (1 - this._lastPct) / this._lastPct;
      text += ` · ~${remaining < 60 ? `${Math.ceil(remaining)}s` : `${Math.ceil(remaining / 60)}m`} left`;
    }
    this._elapsed.textContent = text;
  }

  hide(): void {
    this._el.style.display = 'none';
    this._onCancel = undefined;
    window.clearInterval(this._timer);
  }
}
