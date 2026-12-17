/** UI-only preferences (panel width, active tab, open sections, ...) persisted in localStorage. */
const KEY = 'render-app:ui-prefs:v1';

export interface UIPrefs {
  panelWidth: number;
  panelCollapsed: boolean;
  activeTab: string;
  closedSections: string[];
  shading: 'lit' | 'clay' | 'wire' | 'uv' | 'path';
  graphHeight: number;
  showSafeFrame: boolean;
  showStats: boolean;
}

const DEFAULTS: UIPrefs = {
  panelWidth: 320,
  panelCollapsed: false,
  activeTab: 'scene',
  closedSections: [],
  shading: 'lit',
  graphHeight: 360,
  showSafeFrame: true,
  showStats: true,
};

function load(): UIPrefs {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) return { ...DEFAULTS, ...JSON.parse(raw) };
  } catch { /* private mode / corrupted */ }
  return { ...DEFAULTS };
}

export const prefs: UIPrefs = load();

export function savePrefs(patch: Partial<UIPrefs> = {}): void {
  Object.assign(prefs, patch);
  try {
    localStorage.setItem(KEY, JSON.stringify(prefs));
  } catch { /* ignore */ }
}
