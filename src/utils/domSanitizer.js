/** @fileoverview DOM sanitization helpers for extension UI surfaces.
 * @module domSanitizer */
const HTML_ESCAPES = [];
HTML_ESCAPES[38] = '&amp;';
HTML_ESCAPES[60] = '&lt;';
HTML_ESCAPES[62] = '&gt;';
HTML_ESCAPES[34] = '&quot;';
HTML_ESCAPES[39] = '&#39;';
const HTML_SPECIAL_CHARS = ['&', '<', '>', '"', "'"];
const DENSE_SPECIAL_GAP = 24;
const DENSE_SPECIAL_WINDOW = 256;
function findNextHtmlSpecial(text, from) {
  let next = text.indexOf(HTML_SPECIAL_CHARS[0], from);
  for (let index = 1; index < HTML_SPECIAL_CHARS.length; index += 1) {
    const position = text.indexOf(HTML_SPECIAL_CHARS[index], from);
    if (position !== -1 && (next === -1 || position < next)) next = position;
  }
  return next;
}
export function escapeHtml(value) {
  const text = String(value ?? '');
  const length = text.length;
  let position = findNextHtmlSpecial(text, 0);
  if (position === -1) return text;
  let output = '';
  let last = 0;
  while (position !== -1) {
    output += text.slice(last, position);
    output += HTML_ESCAPES[text.charCodeAt(position)];
    last = position + 1;
    position = findNextHtmlSpecial(text, last);
    if (position === -1 || position - last >= DENSE_SPECIAL_GAP) continue;
    // Dense markup: a character loop avoids repeated five-way indexOf probes.
    const windowEnd = Math.min(length, last + DENSE_SPECIAL_WINDOW);
    let index = last;
    let chunkStart = last;
    while (index < windowEnd) {
      const replacement = HTML_ESCAPES[text.charCodeAt(index)];
      if (replacement !== undefined) {
        if (index > chunkStart) output += text.slice(chunkStart, index);
        output += replacement;
        chunkStart = index + 1;
      }
      index += 1;
    }
    if (chunkStart < index) output += text.slice(chunkStart, index);
    last = index;
    position = findNextHtmlSpecial(text, last);
  }
  return last < length ? output + text.slice(last) : output;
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
