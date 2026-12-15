/**
 * Escapes a string for safe interpolation into innerHTML templates.
 * File names and material names come from user-supplied FBX/texture files,
 * so they must never be inserted into markup unescaped.
 */
export function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
