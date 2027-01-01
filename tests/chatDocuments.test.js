import { afterEach, describe, expect, it } from 'vitest';
import {
  MAX_DOCUMENT_CHARS,
  MAX_DOCUMENT_READ_BYTES,
  getDocumentExtension,
  isDocumentFile,
  prepareDroppedFile,
  readFileAsDocumentText,
  validateDroppedFile,
} from '../src/chat/ChatMedia.js';
import { same } from './helpers/assertions.js';
function makeFile(overrides = {}) {
  return { name: 'file.txt', type: 'text/plain', size: 10, ...overrides };
}
describe('chat document attachments', () => {
  it('returns the lowercase extension', () => {
    expect(getDocumentExtension('Notes.MD')).toBe('.md');
    expect(getDocumentExtension('data.export.json')).toBe('.json');
  });
  it('returns empty for files without an extension or with junk names', () => {
    expect([getDocumentExtension('noext'), getDocumentExtension('')]).toEqual(['', '']);
    expect(getDocumentExtension(null)).toBe('');
  });
  it('accepts the documented allowlist regardless of MIME type', () => {
    for (const name of ['a.txt', 'b.md', 'c.markdown', 'd.csv', 'e.json']) {
      expect(isDocumentFile(makeFile({ name, type: '' }))).toBe(true);
    }
  });
  it('rejects non-allowlisted and binary files even with empty MIME', () => {
    expect(isDocumentFile(makeFile({ name: 'virus.exe' }))).toBe(false);
    expect(isDocumentFile(makeFile({ name: 'archive.zip' }))).toBe(false);
    expect(isDocumentFile({})).toBe(false);
  });
  it('accepts documents within the size ceiling', () => {
    same(validateDroppedFile(makeFile({ name: 'notes.md', size: 100 })), { valid: true });
  });
  it('rejects oversized documents with a readable error', () => {
    const result = validateDroppedFile(makeFile({ name: 'big.csv', size: 21 * 1024 * 1024 }));
    expect(result.valid).toBe(false);
    for (const expected of ['big.csv', 'max 20 MB']) expect(result.error).toContain(expected);
  });
  it('still accepts media by MIME prefix', () => {
    expect(validateDroppedFile(makeFile({ name: 'shot.png', type: 'image/png' }))).toEqual({
      valid: true,
    });
  });
  it('rejects unsupported binaries with updated guidance', () => {
    const result = validateDroppedFile(makeFile({ name: 'app.exe', type: '' }));
    expect(result.valid).toBe(false);
    expect(result.error).toContain('.txt/.md/.csv/.json');
  });
  describe('readFileAsDocumentText', () => {
    const originalFileReader = globalThis.FileReader;
    afterEach(() => {
      globalThis.FileReader = originalFileReader;
    });
    function stubFileReader(result) {
      globalThis.FileReader = class {
        readAsText() {
          this.result = result;
          this.onload();
        }
      };
    }
    it('normalizes CRLF, strips NUL bytes, and reports file metadata', async () => {
      stubFileReader('line1\r\nline2\u0000\n');
      const doc = await readFileAsDocumentText(makeFile({ name: 'notes.txt', size: 15 }));
      expect([doc.text, doc.name, doc.size]).toEqual(['line1\nline2', 'notes.txt', 15]);
      expect(doc.truncated).toBe(false);
    });
    it('hard-truncates beyond MAX_DOCUMENT_CHARS with a marker', async () => {
      stubFileReader('x'.repeat(MAX_DOCUMENT_CHARS + 500));
      const doc = await readFileAsDocumentText(makeFile());
      expect(doc.truncated).toBe(true);
      expect(doc.text.length).toBe(MAX_DOCUMENT_CHARS);
      expect(doc.text.endsWith('… [truncated]')).toBe(true);
    });
    it('rejects on reader errors with the file name', async () => {
      globalThis.FileReader = class {
        readAsText() {
          this.onerror();
        }
      };
      await expect(readFileAsDocumentText(makeFile({ name: 'bad.csv' }))).rejects.toThrow(
        'bad.csv'
      );
    });
  });
  describe('bounded document reads', () => {
    const referenceDocument = async (file) => {
      const raw = await file.text();
      let text = String(raw || '')
        .replace(/\u0000/g, '') // eslint-disable-line no-control-regex
        .replace(/\r\n/g, '\n');
      let truncated = false;
      if (text.length > MAX_DOCUMENT_CHARS) {
        text = `${text.slice(0, MAX_DOCUMENT_CHARS - 13)}… [truncated]`;
        truncated = true;
      }
      const trimmed = text.trim();
      return { text: trimmed, truncated, lineCount: trimmed.split('\n').length };
    };
    const compareWithWholeFile = async (file) => {
      const doc = await readFileAsDocumentText(file);
      const actual = {
        text: doc.text,
        truncated: doc.truncated,
        lineCount: doc.text.split('\n').length,
      };
      expect(actual).toEqual(await referenceDocument(file));
    };
    const makeTextFile = (content, name = 'fixture.txt') =>
      new File([content], name, { type: 'text/plain' });
    const makeBytesFile = (bytes, name = 'fixture.txt') =>
      new File([bytes], name, { type: 'text/plain' });
    const encodeRepeated = (token, targetBytes) => {
      const text = token.repeat(Math.floor(targetBytes / new TextEncoder().encode(token).length));
      return new TextEncoder().encode(text);
    };
    const MAX_FILE_BYTES = 20 * 1024 * 1024;

    it('matches whole-file sanitization for tiny, boundary, CRLF, NUL, and malformed UTF-8 files', async () => {
      const files = [
        makeTextFile(''),
        makeTextFile('line1\r\nline2\u0000\n'),
        makeTextFile('x'.repeat(MAX_DOCUMENT_CHARS)),
        makeTextFile(`${'x'.repeat(MAX_DOCUMENT_CHARS)}\r\n`),
        makeTextFile('x'.repeat(MAX_DOCUMENT_CHARS + 1)),
        makeTextFile('a\rb\rc'),
        makeTextFile('\u0000a\u0000b\u0000'),
        makeBytesFile(new Uint8Array(MAX_DOCUMENT_READ_BYTES), 'nul-boundary.txt'),
        makeBytesFile(new Uint8Array([0x61, 0xff, 0xe2, 0x82, 0x61, 0x0d, 0x0a, 0xc3])),
        makeBytesFile(new Uint8Array(MAX_DOCUMENT_READ_BYTES + 1).fill(0x80), 'malformed.txt'),
      ];
      for (const file of files) await compareWithWholeFile(file);
    });

    it('matches whole-file output for a 20MB ASCII document', async () => {
      const bytes = new Uint8Array(MAX_FILE_BYTES).fill(0x61);
      await compareWithWholeFile(makeBytesFile(bytes, 'ascii.txt'));
    });

    it('matches whole-file output for a 20MB CJK document', async () => {
      const bytes = encodeRepeated('中', MAX_FILE_BYTES);
      await compareWithWholeFile(makeBytesFile(bytes, 'cjk.txt'));
    });

    it('matches whole-file output for a 20MB emoji document', async () => {
      const bytes = encodeRepeated('😀', MAX_FILE_BYTES);
      await compareWithWholeFile(makeBytesFile(bytes, 'emoji.txt'));
    });

    it('matches whole-file output for a 20MB NUL-heavy document', async () => {
      const bytes = new Uint8Array(MAX_FILE_BYTES);
      for (let index = 0; index < bytes.length; index += 2) bytes[index] = 0x61;
      await compareWithWholeFile(makeBytesFile(bytes, 'nul-heavy.txt'));
    }, 30_000);

    it('matches whole-file output when a mostly-NUL prefix hides later document text', async () => {
      const withTrailing = (count, name) => {
        const bytes = new Uint8Array(MAX_DOCUMENT_READ_BYTES + count);
        bytes.fill(0x61, MAX_DOCUMENT_READ_BYTES);
        return makeBytesFile(bytes, name);
      };
      await compareWithWholeFile(withTrailing(1, 'nul-tail-1.txt'));
      await compareWithWholeFile(withTrailing(300_000, 'nul-tail-300k.txt'));
      const partial = new Uint8Array(MAX_DOCUMENT_READ_BYTES + 300_000);
      partial.fill(0x61, 799_000, MAX_DOCUMENT_READ_BYTES);
      partial.fill(0x61, MAX_DOCUMENT_READ_BYTES);
      await compareWithWholeFile(makeBytesFile(partial, 'nul-tail-partial.txt'));
    }, 30_000);

    it('reads at most MAX_DOCUMENT_READ_BYTES from a large file', async () => {
      const backing = makeBytesFile(new Uint8Array(MAX_FILE_BYTES).fill(0x61), 'work-bound.txt');
      const sliceCalls = [];
      let bytesRead = 0;
      const instrumented = {
        name: backing.name,
        type: backing.type,
        size: backing.size,
        slice(start, end) {
          sliceCalls.push([start, end]);
          const part = backing.slice(start, end);
          return {
            size: part.size,
            async text() {
              bytesRead += part.size;
              return part.text();
            },
          };
        },
        async text() {
          bytesRead += backing.size;
          return backing.text();
        },
      };
      const doc = await readFileAsDocumentText(instrumented);
      expect(sliceCalls).toEqual([[0, MAX_DOCUMENT_READ_BYTES]]);
      expect(bytesRead).toBeLessThanOrEqual(MAX_DOCUMENT_READ_BYTES);
      expect(doc.truncated).toBe(true);
      expect(doc.text.length).toBe(MAX_DOCUMENT_CHARS);
    });
  });
  describe('prepareDroppedFile', () => {
    const originalFileReader = globalThis.FileReader;
    afterEach(() => {
      globalThis.FileReader = originalFileReader;
    });
    function stubDataReader(result) {
      globalThis.FileReader = class {
        readAsDataURL() {
          this.result = `data:image/png;base64,${result}`;
          this.onload();
        }
      };
    }
    it('returns an invalid plan with the validation error', async () => {
      const plan = await prepareDroppedFile(makeFile({ name: 'app.exe', type: '' }));
      expect(plan.kind).toBe('invalid');
      expect(plan.error).toContain('.txt/.md/.csv/.json');
    });
    it('plans documents as bounded text context without base64 data', async () => {
      globalThis.FileReader = class {
        readAsText() {
          this.result = 'a,b\r\n1,2';
          this.onload();
        }
      };
      const plan = await prepareDroppedFile(makeFile({ name: 'data.csv', size: 8 }));
      expect([plan.kind, plan.text]).toEqual(['document', 'a,b\n1,2']);
      expect(plan.instruction).toBe('Analyze this attached document.');
      expect(plan.preview).toMatchObject({ type: 'text', name: 'data.csv', lineCount: 2 });
      expect(JSON.stringify(plan)).not.toContain('base64');
    });
    it('rejects empty documents', async () => {
      globalThis.FileReader = class {
        readAsText() {
          this.result = '   ';
          this.onload();
        }
      };
      const plan = await prepareDroppedFile(makeFile({ name: 'empty.txt' }));
      expect(plan.kind).toBe('invalid');
      expect(plan.error).toContain('empty.txt');
    });
    it('keeps media files on the base64 pipeline', async () => {
      stubDataReader('abc');
      const plan = await prepareDroppedFile(makeFile({ name: 'shot.png', type: 'image/png' }));
      expect(plan.kind).toBe('media');
      expect(plan.mediaData).toMatchObject({ type: 'image', mimeType: 'image/png' });
      expect(plan.instruction).toBe('Analyze this Image.');
      expect(plan.mediaData.textPrompt).toBe('Analyze this Image.');
    });
  });
});
