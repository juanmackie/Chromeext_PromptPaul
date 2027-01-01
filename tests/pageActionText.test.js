/** @fileoverview Differential tests for bounded page-action text caps and redaction. */
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
const source = readFileSync(new URL('../content_script_page_actions.js', import.meta.url), 'utf8');
function extractFunction(src, name) {
  const start = src.indexOf(`  function ${name}(`);
  if (start < 0) throw new Error(`Missing ${name}`);
  let depth = 0;
  for (let index = src.indexOf('{', start); index < src.length; index += 1) {
    if (src[index] === '{') depth += 1;
    else if (src[index] === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(start, index + 1);
    }
  }
  throw new Error(`Unclosed ${name}`);
}
const names = [
  'isCollapsibleWhitespace',
  'capText',
  'applyRedaction',
  'isRedactionSafeBoundary',
  'findSafeRedactionSliceEnd',
  'redactText',
];
const body = names.map((name) => extractFunction(source, name)).join('\n');
const { capText, redactText } = new Function(
  'MAX_TEXT_CHARS',
  `${body}; return { capText, redactText };`
)(320);
const referenceCapText = (value, maxLength = 320) =>
  String(value || '')
    .split('\u0000')
    .join('')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, maxLength);
const referenceRedactText = (value) =>
  String(value || '')
    .replace(/\b(?:\d[ -]*?){13,19}\b/gu, '[REDACTED_NUMBER]')
    .replace(/\b\d{3}[- ]?\d{2}[- ]?\d{4}\b/gu, '[REDACTED_ID]')
    .replace(/\b(?:bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}\b/giu, '[REDACTED_TOKEN]');
const atoms = [
  'abc',
  '123',
  '4111 1111 1111 1111 ',
  'Bearer ',
  'ABCDEFGHIJKLMNOP',
  ' ',
  '\n',
  '\t',
  '\u00a0',
  '中',
  '😀',
  '**',
  '<p>',
  '===',
  '\u0000',
  '\u2028',
  '123-45-6789',
  'secret-token_ABC+/=~.',
];
it('matches reference output across unicode whitespace and boundary characters', () => {
  for (let code = 0; code < 0x10000; code += 1) {
    const ch = String.fromCharCode(code);
    expect(capText(`a${ch}b`, 10)).toBe(referenceCapText(`a${ch}b`, 10));
  }
  for (const text of [
    '',
    '  a \u00a0 b\t\nc  ',
    'a\u0000b',
    '\u3000\u2003hello\u2028world\u2029',
    'x'.repeat(500),
  ])
    for (const limit of [0, 1, 5, 160, 320, 640])
      expect(capText(text, limit)).toBe(referenceCapText(text, limit));
  for (const limit of [-1, 2.5, NaN, '3', Infinity])
    expect(capText('hello world  1234567890', limit)).toBe(
      referenceCapText('hello world  1234567890', limit)
    );
});
it('matches reference for composed capText(redactText) callers with whitespace-rich text', () => {
  const samples = [
    'word  '.repeat(300),
    'This field is required.  \n'.repeat(20),
    '4111 1111 1111 1111   ' + 'tag  '.repeat(200),
    'Bearer ' + 'A'.repeat(50000) + ' tail  '.repeat(100),
  ];
  for (const sample of samples)
    for (const limit of [160, 320, 640])
      expect(capText(redactText(sample), limit)).toBe(
        referenceCapText(referenceRedactText(sample), limit)
      );
});
it('matches full redaction for bounded prefixes across the 16KB cutoff', () => {
  const base = '4111 1111 1111 1111, text '.repeat(1000);
  for (const length of [16_383, 16_384, 16_385, 16_386, 20_000]) {
    const text = base.slice(0, length);
    for (const limit of [1, 160, 320, 640, 50_000])
      expect(redactText(text, limit)).toBe(referenceRedactText(text).slice(0, limit));
  }
});
it('matches full redaction for bounded prefixes of large inputs', () => {
  let seed = 7;
  const next = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed;
  };
  for (let sample = 0; sample < 400; sample += 1) {
    let text = '';
    const count = next() % 80;
    for (let index = 0; index < count; index += 1) text += atoms[next() % atoms.length];
    for (const limit of [1, 20, 160, 320, 640])
      expect(redactText(text, limit)).toBe(referenceRedactText(text).slice(0, limit));
  }
  const large = [
    'lorem ipsum dolor '.repeat(6000) + '4111 1111 1111 1111 tail',
    '{"a":1,"b":"text"},'.repeat(2000),
    'Bearer ' + 'A'.repeat(50000) + ' tail text '.repeat(100),
    'x'.repeat(50000),
  ];
  for (const text of large)
    for (const limit of [160, 320, 640, 50000])
      expect(redactText(text, limit)).toBe(referenceRedactText(text).slice(0, limit));
});
