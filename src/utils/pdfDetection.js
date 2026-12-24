/** @fileoverview Detects PDF documents from URL hints and response metadata.
 * @module pdfDetection */
const PDF_MAGIC_BYTES = [0x25, 0x50, 0x44, 0x46, 0x2d];
const CHROME_PDF_VIEWER_ID = 'mhjfbmdgcfjbbpaeojofohoefgiehjai';
export function getPdfSourceUrl(url) {
  const rawUrl = String(url || '');
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'chrome-extension:') return rawUrl;
    if (parsed.hostname !== CHROME_PDF_VIEWER_ID) return '';
    const source = new URL(parsed.searchParams.get('file') || '');
    return /^(?:https?:|file:)$/.test(source.protocol) ? source.href : '';
  } catch (_) {
    return '';
  }
}
function isPdfName(value) {
  try {
    return /\.pdf(?:$|[\s)#?&])/i.test(decodeURIComponent(String(value)));
  } catch (_) {
    return /\.pdf(?:$|[\s)#?&])/i.test(String(value));
  }
}
export function isLikelyPdfUrl(url, title = '') {
  const sourceUrl = getPdfSourceUrl(url);
  try {
    if (new URL(String(url || '')).protocol === 'chrome-extension:' && !sourceUrl) return false;
    // eslint-disable-next-line no-empty
  } catch (_) {}
  const candidates = [String(title || '')];
  try {
    const parsed = new URL(String(url || ''));
    candidates.push(parsed.pathname, ...parsed.searchParams.values(), parsed.hash);
  } catch (_) {
    candidates.push(String(url || ''));
  }
  if (sourceUrl && sourceUrl !== String(url || '')) candidates.push(sourceUrl);
  return candidates.some(isPdfName);
}
export function isPdfContentType(contentType) {
  return /^application\/pdf(?:\s*;|$)/i.test(String(contentType || '').trim());
}
export function hasPdfResponseHeaders(headers) {
  const getHeader = (name) => {
    if (!headers) return '';
    if (typeof headers.get === 'function') return headers.get(name) || '';
    return headers[name] || headers[name.toLowerCase()] || '';
  };
  return (
    isPdfContentType(getHeader('content-type')) ||
    /\.pdf(?:["';]|$)/i.test(String(getHeader('content-disposition')))
  );
}
const hasPdfMagicBytes = (bytes) => PDF_MAGIC_BYTES.every((value, index) => bytes[index] === value);
async function responseStartsWithPdfMagic(response) {
  const reader = response?.body?.getReader?.();
  if (!reader) return false;
  const bytes = [];
  try {
    while (bytes.length < PDF_MAGIC_BYTES.length) {
      const { done, value } = await reader.read();
      if (done) break;
      for (const byte of value || []) {
        bytes.push(byte);
        if (bytes.length >= PDF_MAGIC_BYTES.length) break;
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return hasPdfMagicBytes(bytes);
}
export async function probePdfUrl(url, { fetchImpl = globalThis.fetch, timeoutMs = 4000 } = {}) {
  const sourceUrl = getPdfSourceUrl(url);
  const likely = isLikelyPdfUrl(sourceUrl || url);
  if (likely || typeof fetchImpl !== 'function') return likely;
  let parsed;
  try {
    parsed = new URL(sourceUrl || String(url || ''));
  } catch (_) {
    return false;
  }
  if (!/^https?:$/.test(parsed.protocol)) return false;
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timeoutId = setTimeout(() => controller?.abort(), timeoutMs);
  const requestOptions = {
    redirect: 'follow',
    ...(controller ? { signal: controller.signal } : {}),
  };
  try {
    const headResponse = await fetchImpl(parsed.href, { ...requestOptions, method: 'HEAD' });
    if (hasPdfResponseHeaders(headResponse?.headers)) return true;
    const rangeResponse = await fetchImpl(parsed.href, {
      ...requestOptions,
      method: 'GET',
      headers: { Range: 'bytes=0-4' },
    });
    if (hasPdfResponseHeaders(rangeResponse?.headers)) return true;
    return await responseStartsWithPdfMagic(rangeResponse);
  } catch (_) {
    return false;
  } finally {
    clearTimeout(timeoutId);
  }
}
