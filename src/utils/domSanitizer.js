/** @fileoverview DOM sanitization helpers for extension UI surfaces.
 * @module domSanitizer */
export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
export function sanitizeHtml(html) {
  const rawHtml = String(html ?? '');
  if (typeof DOMPurify !== 'undefined' && DOMPurify.sanitize) {
    return DOMPurify.sanitize(rawHtml, { USE_PROFILES: { html: true } });
  }
  return escapeHtml(rawHtml);
}
let missingMarkedWarned = false;
export function renderMarkdown(markdown) {
  if (typeof marked !== 'undefined' && marked.parse) {
    return sanitizeHtml(marked.parse(markdown || ''));
  }
  if (!missingMarkedWarned) {
    missingMarkedWarned = true;
    console.error(
      'Prompt Paul: libs/marked.min.js did not load, so responses render as plain text. Run npm install or npm run build:dev.'
    );
  }
  return escapeHtml(markdown || '');
}
