import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { PAGE_DOM_CAPS, pageStateHash, sanitizePageActionUrl } from '../src/utils/pageDom.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CONTENT_SCRIPT_PATH = resolve(ROOT, 'content_script_page_actions.js');

function extractFunction(source, name) {
  const marker = source.includes(`function ${name}(`) ? `function ${name}(` : `function* ${name}(`;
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

function loadPopupHelpers() {
  const source = readFileSync(CONTENT_SCRIPT_PATH, 'utf8');
  const constants = ['POPUP_SELECTOR', 'IGNORE_SELECTOR'].map((name) => {
    const match = source.match(new RegExp(`const ${name}\\s*=\\s*[^;]+;`));
    if (!match) throw new Error(`Missing ${name} in content_script_page_actions.js`);
    return match[0];
  });
  const cacheMatch = source.match(/const shadowRootsByDocument\s*=\s*new WeakMap\(\);/);
  if (!cacheMatch)
    throw new Error('Missing shadowRootsByDocument in content_script_page_actions.js');
  const functions = [
    'findAncestor',
    'hasAncestor',
    'isIgnored',
    'getSnapshotRect',
    'computeVisibleState',
    'isVisible',
    'isPopup',
    'rememberShadowRoot',
    'refreshShadowRootCache',
    'popupScopes',
    'collectVisiblePopups',
    'hasNewVisiblePopup',
  ].map((name) => extractFunction(source, name));
  const sandbox = {
    Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 },
    window: { getComputedStyle: () => ({ display: 'block', visibility: 'visible' }) },
    document: { body: null },
  };
  vm.runInNewContext(
    `${constants.join('\n')}\n${cacheMatch[0]}\nlet activeSnapshotCache = null;\n` +
      `${functions.join('\n')}\n` +
      'globalThis.helpers = { collectVisiblePopups, hasNewVisiblePopup, rememberShadowRoot, refreshShadowRootCache };',
    sandbox,
    { filename: 'content_script_page_actions.js', timeout: 1_000 }
  );
  return { document: sandbox.document, helpers: sandbox.helpers };
}

function matchesSimpleSelector(element, selector) {
  const part = selector.trim();
  if (!part) return false;
  if (part === '*') return true;
  const tagMatch = part.match(/^[a-z][a-z0-9-]*/i);
  if (tagMatch && element.tagName.toLowerCase() !== tagMatch[0].toLowerCase()) return false;
  const attrPattern = /\[([^\]=]+)(?:="([^"]*)")?\]/g;
  let count = 0;
  let match;
  while ((match = attrPattern.exec(part))) {
    count += 1;
    if (!element.attributes.has(match[1])) return false;
    if (match[2] !== undefined && element.attributes.get(match[1]) !== match[2]) return false;
  }
  return Boolean(tagMatch || count);
}

function queryDescendants(root, selector) {
  const found = [];
  const visit = (node) => {
    for (const child of node.children || []) {
      if (child.matches(selector)) found.push(child);
      visit(child);
    }
  };
  visit(root);
  return found;
}

function makeFakeElement(tag, attrs = {}, options = {}) {
  const element = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    attributes: new Map(Object.entries(attrs)),
    children: [],
    parentElement: options.parentElement || null,
    root: options.root || null,
    shadowRoot: null,
    isConnected: options.isConnected !== false,
    visible: options.visible !== false,
    getAttribute(name) {
      return this.attributes.has(name) ? this.attributes.get(name) : null;
    },
    getRootNode() {
      return this.root;
    },
    checkVisibility() {
      return this.visible;
    },
    getBoundingClientRect() {
      return { left: 0, top: 0, right: 10, bottom: 10, width: 10, height: 10 };
    },
    matches(selectorList) {
      return String(selectorList)
        .split(',')
        .some((selector) => matchesSimpleSelector(this, selector));
    },
    querySelectorAll(selector) {
      return queryDescendants(this, selector);
    },
  };
  return element;
}

function appendLight(parent, child) {
  child.parentElement = parent;
  parent.children.push(child);
  return child;
}

function attachFakeShadow(host) {
  const shadowRoot = {
    host,
    children: [],
    querySelectorAll(selector) {
      return queryDescendants(this, selector);
    },
  };
  host.shadowRoot = shadowRoot;
  return shadowRoot;
}

function appendShadow(shadowRoot, child) {
  child.parentElement = null;
  child.root = shadowRoot;
  shadowRoot.children.push(child);
  return child;
}

describe('content_script_page_actions.js popup queries', () => {
  it('finds visible light-DOM and cached shadow-root popups without scanning hidden or detached roots', () => {
    const { document, helpers } = loadPopupHelpers();
    const body = makeFakeElement('body');
    const bodyDialog = appendLight(body, makeFakeElement('div', { role: 'dialog' }));
    const hiddenMenu = appendLight(
      body,
      makeFakeElement('div', { role: 'menu' }, { visible: false })
    );
    const host = appendLight(body, makeFakeElement('div'));
    const shadowRoot = attachFakeShadow(host);
    const shadowDialog = appendShadow(shadowRoot, makeFakeElement('dialog', { open: '' }));
    const detachedHost = appendLight(body, makeFakeElement('div', {}, { isConnected: false }));
    const detachedRoot = attachFakeShadow(detachedHost);
    const detachedDialog = appendShadow(detachedRoot, makeFakeElement('div', { role: 'dialog' }));
    helpers.rememberShadowRoot(shadowRoot);
    helpers.rememberShadowRoot(detachedRoot);
    document.body = body;

    const popups = helpers.collectVisiblePopups();
    expect([...popups]).toEqual(expect.arrayContaining([bodyDialog, shadowDialog]));
    expect(popups.size).toBe(2);
    expect(popups.has(hiddenMenu)).toBe(false);
    expect(popups.has(detachedDialog)).toBe(false);
  });

  it('detects only newly visible popups across retained, hidden, closed and shadow states', () => {
    const { document, helpers } = loadPopupHelpers();
    const body = makeFakeElement('body');
    const retainedDialog = appendLight(body, makeFakeElement('div', { role: 'dialog' }));
    const host = appendLight(body, makeFakeElement('div'));
    const shadowRoot = attachFakeShadow(host);
    const shadowMenu = appendShadow(
      shadowRoot,
      makeFakeElement('div', { role: 'menu' }, { visible: false })
    );
    const detachedHost = appendLight(body, makeFakeElement('div', {}, { isConnected: false }));
    const detachedRoot = attachFakeShadow(detachedHost);
    helpers.rememberShadowRoot(shadowRoot);
    helpers.rememberShadowRoot(detachedRoot);
    document.body = body;

    const before = helpers.collectVisiblePopups();
    expect(helpers.hasNewVisiblePopup(before)).toBe(false);

    const newMenu = appendLight(body, makeFakeElement('div', { role: 'menu' }));
    expect(helpers.hasNewVisiblePopup(before)).toBe(true);
    newMenu.visible = false;
    expect(helpers.hasNewVisiblePopup(before)).toBe(false);
    body.children = body.children.filter((child) => child !== newMenu);

    shadowMenu.visible = true;
    expect(helpers.hasNewVisiblePopup(before)).toBe(true);
    shadowMenu.visible = false;

    const detachedPopup = appendShadow(detachedRoot, makeFakeElement('div', { role: 'dialog' }));
    expect(helpers.hasNewVisiblePopup(before)).toBe(false);
    detachedPopup.visible = false;

    body.children = body.children.filter((child) => child !== retainedDialog);
    expect(helpers.hasNewVisiblePopup(before)).toBe(false);
  });

  it('refreshes newly mounted and many shadow roots before popup capture and evicts stale roots', () => {
    const { document, helpers } = loadPopupHelpers();
    const body = makeFakeElement('body');
    document.body = body;
    helpers.refreshShadowRootCache();
    // Mount a shadow host after the previous scan, with a pre-existing visible menu.
    const host = appendLight(body, makeFakeElement('div'));
    const shadowRoot = attachFakeShadow(host);
    const retainedMenu = appendShadow(shadowRoot, makeFakeElement('div', { role: 'menu' }));
    // Cached before set is stale until the click-time refresh.
    const staleBefore = helpers.collectVisiblePopups();
    expect(staleBefore.size).toBe(0);
    helpers.refreshShadowRootCache();
    const refreshedBefore = helpers.collectVisiblePopups();
    expect(refreshedBefore.has(retainedMenu)).toBe(true);
    expect(helpers.hasNewVisiblePopup(refreshedBefore)).toBe(false);
    // More than 64 live shadow roots are all considered; detached roots are evicted.
    const many = [];
    for (let index = 0; index < 70; index += 1) {
      const nextHost = appendLight(body, makeFakeElement('div'));
      const nextRoot = attachFakeShadow(nextHost);
      const popup = appendShadow(nextRoot, makeFakeElement('div', { role: 'dialog' }));
      many.push({ nextHost, nextRoot, popup });
    }
    helpers.refreshShadowRootCache();
    const popups = helpers.collectVisiblePopups();
    expect(popups.has(many.at(-1).popup)).toBe(true);
    expect(popups.size).toBe(71);
    for (const entry of many) entry.nextHost.isConnected = false;
    expect([...helpers.collectVisiblePopups()].length).toBe(1);
  });
});
