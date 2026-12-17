import { icon } from './icons';
import type { PathTraceProgress } from '../pathtrace/PathTraceRenderer';

const PREVIEW_MAX = 1600;

function time(ms: number): string {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

/** Render window: the picture refining live, with progress and Finish / Cancel. */
export class RenderView {
  private _el: HTMLElement;
  private _canvas: HTMLCanvasElement;
  private _start = 0;
  private _samplingStart = 0;
  private _handlers: { finish: () => void; cancel: () => void } | null = null;

  constructor() {
    this._el = document.createElement('div');
    this._el.className = 'modal-backdrop render-view';
    this._el.hidden = true;
    this._el.innerHTML = `
      <div class="modal render-window" role="dialog" aria-modal="true" aria-label="Render view">
        <div class="modal-head"><h3>Render View</h3><span class="rv-size"></span>
          <button class="btn btn-icon btn-ghost" data-act="close" title="Close (Esc)">${icon('close')}</button></div>
        <div class="rv-stage"><canvas></canvas><div class="rv-wait"><span class="spinner"></span></div></div>
        <div class="rv-bar"><div></div></div>
        <div class="rv-foot">
          <span class="rv-status" role="status"></span><span class="rv-time"></span>
          <button class="btn" data-act="finish" title="Stop now and save the image as it is">${icon('check', 14)}<span>Finish now</span></button>
          <button class="btn" data-act="cancel">${icon('stop', 14)}<span>Cancel</span></button>
        </div>
      </div>`;
    document.body.appendChild(this._el);
    this._canvas = this._el.querySelector('canvas')!;
    this._el.addEventListener('click', e => {
      const act = (e.target as HTMLElement).closest<HTMLElement>('[data-act]')?.dataset.act;
      if (act === 'finish') { this._handlers?.finish(); this._setStatus('Finishing…'); }
      if (act === 'cancel') { this._handlers?.cancel(); this._setStatus('Cancelling…'); }
      if (act === 'close') this.close();
    });
  }

  get isOpen(): boolean { return !this._el.hidden; }

  open(w: number, h: number, handlers: { finish: () => void; cancel: () => void }): void {
    this._handlers = handlers;
    this._start = performance.now();
    this._samplingStart = 0;
    const k = Math.min(1, PREVIEW_MAX / Math.max(w, h));
    this._canvas.width = Math.round(w * k);
    this._canvas.height = Math.round(h * k);
    this._el.querySelector('.rv-size')!.textContent = `${w} × ${h}`;
    (this._el.querySelector('.rv-wait') as HTMLElement).hidden = false;
    this._running(true);
    this._bar(0);
    this._setStatus('Starting…');
    this._el.hidden = false;
  }

  update(p: PathTraceProgress): void {
    this._bar(p.pct);
    this._setStatus(p.status);
    const now = performance.now();
    if (p.pct > 0 && !this._samplingStart) this._samplingStart = now;
    const run = now - this._samplingStart;
    const eta = this._samplingStart && p.pct > 0.02 && p.pct < 1 ? ` · ${time((run / p.pct) * (1 - p.pct))} left` : '';
    this._el.querySelector('.rv-time')!.textContent = `${time(now - this._start)}${eta}`;
    if (p.image) {
      const { source, block, outW, outH } = p.image;
      const kx = this._canvas.width / outW, ky = this._canvas.height / outH;
      const ctx = this._canvas.getContext('2d')!;
      ctx.clearRect(block.x * kx, block.y * ky, block.w * kx, block.h * ky);
      ctx.drawImage(source, block.x * kx, block.y * ky, block.w * kx, block.h * ky);
      (this._el.querySelector('.rv-wait') as HTMLElement).hidden = true;
    }
  }

  /** Leaves the finished picture on screen. */
  done(status: string): void {
    this._running(false);
    this._bar(1);
    this._setStatus(status);
    this._el.querySelector('.rv-time')!.textContent = time(performance.now() - this._start);
    (this._el.querySelector('[data-act="close"]') as HTMLElement).focus();
  }

  close(): void {
    if (!this._el.classList.contains('running')) this._el.hidden = true;
  }

  dismiss(): void {
    this._running(false);
    this._el.hidden = true;
  }

  private _running(on: boolean): void {
    this._el.classList.toggle('running', on);
    this._el.querySelectorAll<HTMLElement>('[data-act="finish"], [data-act="cancel"]').forEach(b => { b.hidden = !on; });
    (this._el.querySelector('[data-act="close"]') as HTMLElement).hidden = on;
  }

  private _bar(pct: number): void {
    (this._el.querySelector('.rv-bar > div') as HTMLElement).style.width = `${Math.min(1, pct) * 100}%`;
  }

  private _setStatus(s: string): void {
    this._el.querySelector('.rv-status')!.textContent = s;
  }
}
