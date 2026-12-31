import { afterEach, beforeEach, expect, it, vi } from 'vitest';
vi.mock('../loadingManager.js', () => ({ loadingManager: { showToast: vi.fn() } }));
import { postProcessRenderedContent } from '../src/chat/ChatClipboard.js';
import { eq, same } from './helpers/assertions.js';
class FakeElement {
  constructor(tagName, className = '') {
    this.tagName = tagName.toUpperCase();
    this.className = className;
    this.dataset = {};
    this.children = [];
    this.parentElement = null;
    this.listeners = {};
    this.textContent = '';
    this.classList = { contains: (name) => this.className.split(/\s+/).includes(name) };
  }
  get parentNode() {
    return this.parentElement;
  }
  appendChild(child) {
    if (child.parentElement) {
      child.parentElement.children = child.parentElement.children.filter((node) => node !== child);
    }
    child.parentElement = this;
    this.children.push(child);
    return child;
  }
  insertBefore(child, reference) {
    if (child.parentElement) {
      child.parentElement.children = child.parentElement.children.filter((node) => node !== child);
    }
    const index = this.children.indexOf(reference);
    child.parentElement = this;
    if (index === -1) this.children.push(child);
    else this.children.splice(index, 0, child);
    return child;
  }
  addEventListener(type, listener) {
    (this.listeners[type] ||= []).push(listener);
  }
  querySelectorAll(selector) {
    const parts = selector.split(/\s+/).map((part) => part.toUpperCase());
    const matches = (node, index) => {
      if (node.tagName !== parts[index]) return false;
      if (index === 0) return true;
      let ancestor = node.parentElement;
      while (ancestor) {
        if (matches(ancestor, index - 1)) return true;
        ancestor = ancestor.parentElement;
      }
      return false;
    };
    const results = [];
    const walk = (node) => {
      for (const child of node.children) {
        if (matches(child, parts.length - 1)) results.push(child);
        walk(child);
      }
    };
    walk(this);
    return results;
  }
}
function makeContainer(codeBlocks) {
  const container = new FakeElement('div');
  for (const { className = '', preClassName = '', highlighted = false } of codeBlocks) {
    const pre = new FakeElement('pre', preClassName);
    const code = new FakeElement('code', className);
    if (highlighted) code.dataset.highlighted = 'yes';
    pre.appendChild(code);
    container.appendChild(pre);
  }
  return container;
}
const wrappersOf = (container) =>
  container.children.filter((child) => child.className === 'code-block-wrapper');
const wrapperPreClasses = (container) =>
  wrappersOf(container).map((wrapper) => wrapper.children[0].className);
function highlightElementSpy() {
  return vi.fn((block) => {
    block.dataset.highlighted = 'yes';
  });
}
beforeEach(() => {
  globalThis.document = { createElement: (tagName) => new FakeElement(tagName) };
});
afterEach(() => {
  delete globalThis.document;
  delete globalThis.hljs;
});
it('skips highlight auto-detection for unlabeled code blocks but keeps copy wrappers', () => {
  globalThis.hljs = { highlightElement: highlightElementSpy() };
  const container = makeContainer([{ className: '' }, { className: 'hljs' }]);
  postProcessRenderedContent(container);
  eq(globalThis.hljs.highlightElement.mock.calls.length, 0);
  const wrappers = wrappersOf(container);
  eq(wrappers.length, 2);
  same(
    wrappers.map((wrapper) => wrapper.children[0].tagName),
    ['PRE', 'PRE']
  );
  same(
    wrappers.map((wrapper) => wrapper.children[1].children[0].textContent),
    ['Copy', 'Copy']
  );
  same(
    wrappers.map((wrapper) => wrapper.children[1].className),
    ['copy-code-btn', 'copy-code-btn']
  );
});
it('highlights blocks with an explicit language class and keeps that class', () => {
  globalThis.hljs = { highlightElement: highlightElementSpy() };
  const container = makeContainer([
    { className: 'language-js' },
    { className: 'extra lang-python' },
    { preClassName: 'language-bash' },
  ]);
  postProcessRenderedContent(container);
  const highlighted = globalThis.hljs.highlightElement.mock.calls.map(([block]) => block);
  same(
    highlighted.map((block) => block.className),
    ['language-js', 'extra lang-python', '']
  );
  same(wrapperPreClasses(container), ['', '', 'language-bash']);
  same(
    wrappersOf(container).map((wrapper) => wrapper.children[0].children[0].className),
    ['language-js', 'extra lang-python', '']
  );
  eq(wrappersOf(container).length, 3);
});
it('skips punctuation-only language labels and still highlights real language tokens', () => {
  globalThis.hljs = { highlightElement: highlightElementSpy() };
  const container = makeContainer([
    { className: 'language--' },
    { className: 'language-{' },
    { className: 'language-c++' },
    { className: 'Language-JS' },
  ]);
  postProcessRenderedContent(container);
  same(
    globalThis.hljs.highlightElement.mock.calls.map(([block]) => block.className),
    ['language-c++', 'Language-JS']
  );
  eq(wrappersOf(container).length, 4);
});
it('does not re-highlight blocks that are already marked highlighted', () => {
  globalThis.hljs = { highlightElement: highlightElementSpy() };
  const container = makeContainer([{ className: 'language-js', highlighted: true }]);
  postProcessRenderedContent(container);
  eq(globalThis.hljs.highlightElement.mock.calls.length, 0);
  eq(container.querySelectorAll('pre code')[0].dataset.highlighted, 'yes');
  eq(wrappersOf(container).length, 1);
});
it('keeps wrapping labeled blocks when highlight.js is unavailable', () => {
  delete globalThis.hljs;
  const container = makeContainer([{ className: 'language-js' }]);
  expect(() => postProcessRenderedContent(container)).not.toThrow();
  eq(container.querySelectorAll('pre code')[0].className, 'language-js');
  eq(wrappersOf(container).length, 1);
});
it('handles multiple blocks in one pass without duplicating wrappers', () => {
  globalThis.hljs = { highlightElement: highlightElementSpy() };
  const container = makeContainer([
    { className: 'language-js' },
    { className: '' },
    { className: 'lang-bash' },
    { className: 'hljs' },
  ]);
  postProcessRenderedContent(container);
  eq(globalThis.hljs.highlightElement.mock.calls.length, 2);
  eq(wrappersOf(container).length, 4);
  postProcessRenderedContent(container);
  eq(globalThis.hljs.highlightElement.mock.calls.length, 2);
  eq(wrappersOf(container).length, 4);
});
