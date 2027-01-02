/** @fileoverview Bounds streaming buffers and provider error responses.
 * @module streamSafety */
const MAX_SSE_BUFFER_BYTES = 512 * 1024;
export const MAX_PROVIDER_ERROR_BYTES = 64 * 1024;
const sseEventTooLarge = () =>
  Object.assign(new Error('Provider response event is too large.'), {
    code: 'PROVIDER_RESPONSE_TOO_LARGE',
  });
const utf8Encoder = new TextEncoder();
const UTF8_SCRATCH_BYTES = 128 * 1024;
const SURROGATE_PATTERN = /[\uD800-\uDFFF]/u;
let utf8Scratch = null;
function getUtf8Scratch() {
  if (!utf8Scratch) utf8Scratch = new Uint8Array(UTF8_SCRATCH_BYTES);
  return utf8Scratch;
}
function utf8ByteLength(value) {
  const length = value.length;
  if (length === 0) return 0;
  const encoded = utf8Encoder.encodeInto(value, getUtf8Scratch());
  if (encoded.read === length) return encoded.written;
  return utf8Encoder.encode(value).byteLength;
}
function makeWellFormed(text) {
  if (typeof text.toWellFormed === 'function') return text.toWellFormed();
  if (!SURROGATE_PATTERN.test(text)) return text;
  let output = '';
  let last = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        index += 1;
        continue;
      }
    }
    if (code >= 0xd800 && code <= 0xdfff) {
      output += `${text.slice(last, index)}\ufffd`;
      last = index + 1;
    }
  }
  return last === 0 ? text : output + text.slice(last);
}
function truncateUtf8Slow(text, maxBytes) {
  let bytes = 0;
  const length = text.length;
  let index = 0;
  while (index < length) {
    const code = text.charCodeAt(index);
    let codeBytes = 1;
    let width = 1;
    if (code >= 0x80) {
      if (code < 0x800) {
        codeBytes = 2;
      } else if (code >= 0xd800 && code <= 0xdbff && index + 1 < length) {
        const next = text.charCodeAt(index + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          codeBytes = 4;
          width = 2;
        } else {
          codeBytes = 3;
        }
      } else {
        codeBytes = 3;
      }
    }
    if (bytes + codeBytes > maxBytes) {
      if (index === 0) return maxBytes > 0 && maxBytes < 1 ? ' [truncated]' : '[truncated]';
      return `${makeWellFormed(text.slice(0, index))} [truncated]`;
    }
    bytes += codeBytes;
    index += width;
  }
  return text;
}
export function truncateUtf8(value, maxBytes) {
  const text = String(value || '');
  if (!(maxBytes >= 0)) return '[truncated]';
  const byteLimit = Math.floor(maxBytes);
  if (byteLimit === 0) {
    if (!text) return text;
    return maxBytes > 0 && maxBytes < 1 ? ' [truncated]' : '[truncated]';
  }
  if (byteLimit > UTF8_SCRATCH_BYTES) return truncateUtf8Slow(text, maxBytes);
  const encoded = utf8Encoder.encodeInto(text, getUtf8Scratch().subarray(0, byteLimit));
  if (encoded.read === text.length) return text;
  if (encoded.written === 0) return maxBytes > 0 && maxBytes < 1 ? ' [truncated]' : '[truncated]';
  return `${makeWellFormed(text.slice(0, encoded.read))} [truncated]`;
}
export function appendBoundedSseBuffer(current, chunk, maxBytes = MAX_SSE_BUFFER_BYTES) {
  const next = `${current || ''}${chunk || ''}`;
  if (next.length > maxBytes || utf8ByteLength(next) > maxBytes) throw sseEventTooLarge();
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
      if (pendingBytes + text.length > maxBytes) throw sseEventTooLarge();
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
