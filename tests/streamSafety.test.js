import { expect, it } from 'vitest';
import {
  appendBoundedSseBuffer,
  createBoundedSseBuffer,
  MAX_PROVIDER_ERROR_BYTES,
  readBoundedResponseText,
  truncateUtf8,
} from '../src/utils/streamSafety.js';
it('rejects an unterminated SSE buffer over the configured byte cap', () => {
  expect(() => appendBoundedSseBuffer('', '12345', 4)).toThrow(
    'Provider response event is too large.'
  );
});
const drainSse = (buffer, chunk) => {
  buffer.append(chunk);
  const lines = [];
  for (let line; (line = buffer.nextLine()) !== null;) lines.push(line);
  return lines;
};
it('enforces the incremental SSE byte cap at exact multi-byte boundaries', () => {
  const buffer = createBoundedSseBuffer(5);
  expect(drainSse(buffer, 'é')).toEqual([]); // 2 bytes
  expect(drainSse(buffer, 'é')).toEqual([]); // 4 bytes (cap - 1)
  expect(drainSse(buffer, 'a')).toEqual([]); // 5 bytes (at cap)
  expect(() => drainSse(buffer, 'b')).toThrow(
    expect.objectContaining({
      message: 'Provider response event is too large.',
      code: 'PROVIDER_RESPONSE_TOO_LARGE',
    })
  );
  const replacement = createBoundedSseBuffer(3);
  expect(drainSse(replacement, '\ufffd')).toEqual([]); // replacement encodes as 3 bytes
  expect(() => drainSse(replacement, 'a')).toThrow('Provider response event is too large.');
});
it('counts only the pending line after completing a line releases its bytes', () => {
  const buffer = createBoundedSseBuffer(6);
  expect(drainSse(buffer, 'ééa\n')).toEqual(['ééa']); // 6 bytes at cap
  expect(drainSse(buffer, 'bbbb')).toEqual([]); // completed line bytes no longer count
  expect(buffer.remaining()).toBe('bbbb');
});
it('cancels an oversized response body before retaining it', async () => {
  let cancelled = false;
  const response = {
    body: {
      getReader() {
        return {
          async read() {
            return { done: false, value: new TextEncoder().encode('too large') };
          },
          async cancel() {
            cancelled = true;
          },
        };
      },
    },
  };
  await expect(readBoundedResponseText(response, 4)).resolves.toBe(' [truncated]');
  expect(cancelled).toBe(true);
});
it('counts surrogate pairs and lone surrogates like TextEncoder', () => {
  expect(drainSse(createBoundedSseBuffer(4), '😀')).toEqual([]); // 4 bytes
  expect(() => drainSse(createBoundedSseBuffer(4), '😀a')).toThrow(
    'Provider response event is too large.'
  );
  expect(drainSse(createBoundedSseBuffer(3), '\ud800')).toEqual([]); // lone surrogate: 3 bytes
  expect(() => drainSse(createBoundedSseBuffer(2), '\ud800')).toThrow(
    'Provider response event is too large.'
  );
});
it('truncates on UTF-8 code point boundaries and normalizes lone surrogates', () => {
  expect(truncateUtf8('é😀x', 2)).toBe('é [truncated]');
  expect(truncateUtf8('é😀x', 5)).toBe('é [truncated]');
  expect(truncateUtf8('😀', 3)).toBe('[truncated]');
  expect(truncateUtf8('😀', 4)).toBe('😀');
  expect(truncateUtf8('a\ud800b', 4)).toBe('a\ufffd [truncated]');
  expect(truncateUtf8('a\ud800b', 3)).toBe('a [truncated]');
});
it('bounds text-only response doubles for test and fallback implementations', async () => {
  const text = 'x'.repeat(MAX_PROVIDER_ERROR_BYTES + 10);
  await expect(readBoundedResponseText({ text: async () => text })).resolves.toContain(
    '[truncated]'
  );
  expect(truncateUtf8('ééé', 3)).toBe('é [truncated]');
});
