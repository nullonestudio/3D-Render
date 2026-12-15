import { icon } from './icons';

const ICONS = { info: 'info', error: 'alert', success: 'check' } as const;
const MAX_TOASTS = 4;

export function showToast(
  msg: string,
  type: 'info' | 'error' | 'success' = 'info',
  duration = 4000
): void {
  let container = document.getElementById('toast-container');
  if (!container) {
    container = document.createElement('div');
    container.id = 'toast-container';
    container.setAttribute('role', 'status');
    container.setAttribute('aria-live', 'polite');
    document.body.appendChild(container);
  }

  // Collapse an identical toast that is already showing instead of stacking duplicates
  for (const existing of Array.from(container.children) as HTMLElement[]) {
    if (existing.dataset.msg === msg) existing.remove();
  }
  while (container.children.length >= MAX_TOASTS) container.firstElementChild?.remove();

  const toast = document.createElement('div');
  toast.className = `toast ${type}`;
  toast.dataset.msg = msg;
  toast.innerHTML = `<span class="toast-icon">${icon(ICONS[type], 16)}</span><span class="toast-msg"></span>
    <button class="toast-close" title="Dismiss">${icon('close', 13)}</button>`;
  (toast.querySelector('.toast-msg') as HTMLElement).textContent = msg;
  container.appendChild(toast);

  let timer = 0;
  const dismiss = () => {
    window.clearTimeout(timer);
    toast.classList.add('leaving');
    setTimeout(() => toast.remove(), 180);
  };
  const arm = () => { timer = window.setTimeout(dismiss, type === 'error' ? Math.max(duration, 7000) : duration); };
  toast.querySelector('.toast-close')!.addEventListener('click', dismiss);
  // Hovering keeps it open so long messages can be read
  toast.addEventListener('mouseenter', () => window.clearTimeout(timer));
  toast.addEventListener('mouseleave', arm);
  arm();
}
