/** @fileoverview Bounds streaming buffers and provider error responses.
 * @module streamSafety */
const MAX_SSE_BUFFER_BYTES = 512 * 1024;
export const MAX_PROVIDER_ERROR_BYTES = 64 * 1024;
const textEncoder = new TextEncoder();
const fatalTextDecoder = new TextDecoder('utf-8', { fatal: true });
const sseEventTooLarge = () =>
  Object.assign(new Error('Provider response event is too large.'), {
    code: 'PROVIDER_RESPONSE_TOO_LARGE',
  });
const utf8ByteLength = (value) => (value ? textEncoder.encode(value).byteLength : 0);
export function appendBoundedSseBuffer(current, chunk, maxBytes = MAX_SSE_BUFFER_BYTES) {
  const next = `${current || ''}${chunk || ''}`;
  if (utf8ByteLength(next) > maxBytes) throw sseEventTooLarge();
  return next;
}
/**
 * Incremental bounded SSE line buffer: each appended chunk is scanned once and only
 * newly decoded text is UTF-8 encoded for the cap check. Unterminated line text is
 * carried as a separate fragment so growth never re-flattens or re-scans the whole
 * pending buffer. The cap applies to pending plus chunk bytes, as with
 * appendBoundedSseBuffer.
 *
 * Chunks must be well-formed UTF-16 (for example TextDecoder output); splitting a
 * surrogate pair across append() calls over-counts the cap by one byte pair. Use
 * append() once per chunk, drain with nextLine() until it returns null, and call
 * remaining() only at EOF; a later append() discards undrained lines.
 */
export function createBoundedSseBuffer(maxBytes = MAX_SSE_BUFFER_BYTES) {
  let pending = '';
  let pendingBytes = 0;
  let chunkText = null;
  let chunkBytes = 0;
  let cursor = 0;
  return {
    append(chunk) {
      const text = chunk || '';
      const addedBytes = utf8ByteLength(text);
      if (pendingBytes + addedBytes > maxBytes) throw sseEventTooLarge();
      chunkText = text || null;
      chunkBytes = addedBytes;
      cursor = 0;
    },
    nextLine() {
      if (chunkText === null) return null;
      const newline = chunkText.indexOf('\n', cursor);
      if (newline >= 0) {
        const segment = chunkText.slice(cursor, newline);
        const line = pending ? pending + segment : segment;
        pending = '';
        pendingBytes = 0;
        cursor = newline + 1;
        return line;
      }
      if (cursor === 0) {
        pending += chunkText;
        pendingBytes += chunkBytes;
      } else {
        pending = chunkText.slice(cursor);
        pendingBytes = utf8ByteLength(pending);
      }
      chunkText = null;
      return null;
    },
    remaining() {
      const rest = pending;
      pending = '';
      pendingBytes = 0;
      return rest;
    },
  };
}
export function truncateUtf8(value, maxBytes) {
  const text = String(value || '');
  const bytes = textEncoder.encode(text);
  if (bytes.byteLength <= maxBytes) return text;
  let end = Math.max(0, maxBytes);
  while (end > 0) {
    try {
      return `${fatalTextDecoder.decode(bytes.slice(0, end))} [truncated]`;
    } catch (_) {
      end -= 1;
    }
  }
  return '[truncated]';
}
export async function readBoundedResponseText(response, maxBytes = MAX_PROVIDER_ERROR_BYTES) {
  const reader = response?.body?.getReader?.();
  if (reader) {
    const decoder = new TextDecoder();
    let text = '';
    let totalBytes = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        text += decoder.decode();
        return text;
      }
      const bytes = value instanceof Uint8Array ? value : new Uint8Array(value || []);
      if (totalBytes + bytes.byteLength > maxBytes) {
        await reader.cancel?.();
        return `${text} [truncated]`;
      }
      totalBytes += bytes.byteLength;
      text += decoder.decode(bytes, { stream: true });
    }
  }
  if (typeof response?.text === 'function') return truncateUtf8(await response.text(), maxBytes);
  if (typeof response?.json === 'function') {
    return truncateUtf8(JSON.stringify(await response.json()), maxBytes);
  }
  return '';
}
