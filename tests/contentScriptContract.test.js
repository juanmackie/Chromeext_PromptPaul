import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { PAGE_DOM_CAPS, pageStateHash, sanitizePageActionUrl } from '../src/utils/pageDom.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CONTENT_SCRIPT_PATH = resolve(ROOT, 'content_script_page_actions.js');

function extractFunction(source, name) {
  const marker = `function ${name}(`;
  const start = source.indexOf(marker);
  if (start < 0) throw new Error(`Missing function ${name} in content_script_page_actions.js`);
  const bodyStart = source.indexOf('{', start);
  if (bodyStart < 0) throw new Error(`Missing opening brace for ${name}`);
  let depth = 0;
  let quote = null;
  let escaped = false;
  for (let index = bodyStart; index < source.length; index += 1) {
    const ch = source[index];
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, index + 1);
    }
  }
  throw new Error(`Unterminated function body for ${name}`);
}

function loadContentScriptHelpers() {
  const source = readFileSync(CONTENT_SCRIPT_PATH, 'utf8');
  const capMatch = source.match(/const MAX_URL_CHARS\s*=\s*(\d+)\s*;/);
  if (!capMatch) throw new Error('Missing MAX_URL_CHARS in content_script_page_actions.js');
  const sanitizeUrlSource = extractFunction(source, 'sanitizeUrl');
  const pageStateHashSource = extractFunction(source, 'pageStateHash');
  const sandbox = { URL };
  vm.runInNewContext(
    `${capMatch[0]}\n${sanitizeUrlSource}\n${pageStateHashSource}\n` +
      'globalThis.helpers = { MAX_URL_CHARS, sanitizeUrl, pageStateHash };',
    sandbox,
    { filename: 'content_script_page_actions.js', timeout: 1_000 }
  );
  return sandbox.helpers;
}

const csHelpers = loadContentScriptHelpers();

describe('content_script_page_actions.js / pageDom.js drift guard', () => {
  it('keeps MAX_URL_CHARS aligned with PAGE_DOM_CAPS.maxUrlChars', () => {
    expect(csHelpers.MAX_URL_CHARS).toBe(PAGE_DOM_CAPS.maxUrlChars);
  });

  it('produces identical pageStateHash outputs across edge cases', () => {
    const inputs = [
      '',
      null,
      undefined,
      'hello',
      'https://example.com/path?a=1#frag',
      'héllo 🌍 日本語 café',
      'line1\nline2\tline3\u0000\u001f\u007f',
      'a'.repeat(50_000),
      JSON.stringify(['tab', 0, 'ok', '\u001f', '\u001e']),
      '𝕳𝖊𝖑𝖑𝖔',
    ];
    for (const input of inputs) {
      expect(csHelpers.pageStateHash(input)).toBe(pageStateHash(input));
    }
  });

  it('produces identical sanitizeUrl / sanitizePageActionUrl outputs across edge cases', () => {
    const inputs = [
      '',
      null,
      undefined,
      'https://example.com',
      'https://example.com/',
      'https://example.com/path/to/page?token=secret&a=1#section',
      'https://user:pass@example.com:8443/private?x=1#top',
      'https://example.com/café/日本語/path?q=🚀#frag',
      `https://example.com/${'a'.repeat(PAGE_DOM_CAPS.maxUrlChars + 200)}?k=v#h`,
      `https://example.com/ok?${'q'.repeat(PAGE_DOM_CAPS.maxUrlChars + 200)}`,
      'chrome://settings/privacy?foo=1#bar',
      'data:text/plain;base64,SGVsbG8=#frag',
      'about:blank#top',
      '/relative/path?secret=1#hash',
      'not a valid url?query=1#fragment',
      'http://[invalid?x=1#y',
      `${'x'.repeat(PAGE_DOM_CAPS.maxUrlChars + 100)}?secret=1`,
    ];
    for (const input of inputs) {
      expect(csHelpers.sanitizeUrl(input)).toBe(sanitizePageActionUrl(input));
    }
  });
});
