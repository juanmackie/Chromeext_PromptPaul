import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../loadingManager.js', () => ({ loadingManager: { showToast: vi.fn() } }));
import {
  MAX_HIGHLIGHT_BLOCK_CHARS,
  MAX_HIGHLIGHT_MESSAGE_CHARS,
  postProcessRenderedContent,
} from '../src/chat/ChatClipboard.js';
import { FakeElement } from './helpers/fakeDom.js';

class ChatCodeElement extends FakeElement {
  constructor(tagName, className = '') {
    super(tagName);
    this.className = className;
    this.dataset = {};
    this.parentElement = null;
    this.classList = {
      contains: (name) => this.className.split(/\s+/).includes(name),
    };
  }
  get parentNode() {
    return this.parentElement;
  }
  appendChild(child) {
    if (child.parentElement) {
      child.parentElement.children = child.parentElement.children.filter((node) => node !== child);
    }
    child.parentElement = this;
    child.parent = this;
    this.children.push(child);
    return child;
  }
  insertBefore(child, reference) {
    if (child.parentElement) {
      child.parentElement.children = child.parentElement.children.filter((node) => node !== child);
    }
    const index = this.children.indexOf(reference);
    child.parentElement = this;
    child.parent = this;
    if (index === -1) this.children.push(child);
    else this.children.splice(index, 0, child);
    return child;
  }
  async click() {
    for (const listener of this.listeners.click || []) {
      await listener({ type: 'click', stopPropagation() {} });
    }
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

function makeContainer(blocks, extraText = '') {
  const container = new ChatCodeElement('div');
  if (extraText) {
    const prose = new ChatCodeElement('p');
    prose.textContent = extraText;
    container.appendChild(prose);
  }
  for (const { className = '', preClassName = '', text = '', highlighted = false } of blocks) {
    const pre = new ChatCodeElement('pre', preClassName);
    const code = new ChatCodeElement('code', className);
    code.textContent = text;
    if (highlighted) code.dataset.highlighted = 'yes';
    pre.appendChild(code);
    container.appendChild(pre);
  }
  return container;
}

const highlightedCodeBlocks = (container) => container.querySelectorAll('pre code');
const wrappersOf = (container) =>
  container.children.filter((child) => child.className === 'code-block-wrapper');
const copyLabels = (container) =>
  wrappersOf(container).map((wrapper) => wrapper.children[1].children[0].textContent);
function highlightElementSpy() {
  return vi.fn((block) => {
    block.dataset.highlighted = 'yes';
    block.className = block.className ? `${block.className} hljs` : 'hljs';
  });
}
function assertWorkWithinBudget(highlightElement) {
  const highlightedBlocks = highlightElement.mock.calls.map(([block]) => block);
  const chars = highlightedBlocks.map((block) => block.textContent.length);
  expect(chars.every((length) => length <= MAX_HIGHLIGHT_BLOCK_CHARS)).toBe(true);
  expect(chars.reduce((total, length) => total + length, 0)).toBeLessThanOrEqual(
    MAX_HIGHLIGHT_MESSAGE_CHARS
  );
}

beforeEach(() => {
  globalThis.document = { createElement: (tagName) => new ChatCodeElement(tagName) };
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  delete globalThis.document;
  delete globalThis.hljs;
});

describe('postProcessRenderedContent highlighting budget', () => {
  it('highlights normal labelled blocks and wraps them with copy buttons', () => {
    const highlightElement = highlightElementSpy();
    globalThis.hljs = { highlightElement };
    const container = makeContainer(
      [
        { className: 'language-js', text: 'const x = 1;' },
        { className: 'language-python', text: 'def f(): pass' },
      ],
      'Before text'
    );
    postProcessRenderedContent(container);
    expect(highlightElement).toHaveBeenCalledTimes(2);
    expect(highlightElement.mock.calls.map(([block]) => block.className)).toEqual([
      'language-js hljs',
      'language-python hljs',
    ]);
    expect(wrappersOf(container)).toHaveLength(2);
    expect(copyLabels(container)).toEqual(['Copy', 'Copy']);
    expect(container.children[0].textContent).toBe('Before text');
    expect(highlightedCodeBlocks(container).map((block) => block.textContent)).toEqual([
      'const x = 1;',
      'def f(): pass',
    ]);
    assertWorkWithinBudget(highlightElement);
  });

  it('highlights a block at the per-block threshold and skips one character over', () => {
    const highlightElement = highlightElementSpy();
    globalThis.hljs = { highlightElement };
    const atLimit = 'a'.repeat(MAX_HIGHLIGHT_BLOCK_CHARS);
    const overLimit = 'b'.repeat(MAX_HIGHLIGHT_BLOCK_CHARS + 1);
    const container = makeContainer([
      { className: 'language-js', text: atLimit },
      { className: 'language-js', text: overLimit },
    ]);
    postProcessRenderedContent(container);
    expect(highlightElement).toHaveBeenCalledTimes(1);
    expect(highlightElement.mock.calls[0][0].textContent).toBe(atLimit);
    const [atBlock, overBlock] = highlightedCodeBlocks(container);
    expect(atBlock.dataset.highlighted).toBe('yes');
    expect(overBlock.dataset.highlighted).toBeUndefined();
    expect(overBlock.className).toBe('language-js');
    expect(overBlock.textContent).toBe(overLimit);
    expect(wrappersOf(container)).toHaveLength(2);
    assertWorkWithinBudget(highlightElement);
  });

  it('skips a single oversized block without consuming the message budget', () => {
    const highlightElement = highlightElementSpy();
    globalThis.hljs = { highlightElement };
    const huge = 'x'.repeat(MAX_HIGHLIGHT_BLOCK_CHARS + 1);
    const container = makeContainer([
      { className: 'language-js', text: 'before();' },
      { className: 'language-javascript', text: huge },
      { className: 'language-js', text: 'after();' },
    ]);
    postProcessRenderedContent(container);
    expect(highlightElement).toHaveBeenCalledTimes(2);
    expect(highlightElement.mock.calls.map(([block]) => block.textContent)).toEqual([
      'before();',
      'after();',
    ]);
    const [before, skipped, after] = highlightedCodeBlocks(container);
    expect(before.dataset.highlighted).toBe('yes');
    expect(after.dataset.highlighted).toBe('yes');
    expect(skipped.dataset.highlighted).toBeUndefined();
    expect(skipped.className).toBe('language-javascript');
    expect(skipped.textContent).toBe(huge);
    expect(wrappersOf(container)).toHaveLength(3);
    expect(copyLabels(container)).toEqual(['Copy', 'Copy', 'Copy']);
    assertWorkWithinBudget(highlightElement);
  });

  it('skips blocks that exceed the remaining budget but still highlights smaller later blocks', () => {
    const highlightElement = highlightElementSpy();
    globalThis.hljs = { highlightElement };
    const blockChars = 60_000;
    const container = makeContainer([
      { className: 'language-js', text: 'a'.repeat(blockChars) },
      { className: 'language-js', text: 'b'.repeat(blockChars) },
      { className: 'language-js', text: 'c'.repeat(blockChars) },
      { className: 'language-js', text: 'd'.repeat(blockChars) },
      { className: 'language-js', text: 'tail();' },
    ]);
    postProcessRenderedContent(container);
    expect(highlightElement).toHaveBeenCalledTimes(4);
    expect(highlightElement.mock.calls.map(([block]) => block.textContent.slice(0, 6))).toEqual([
      'aaaaaa',
      'bbbbbb',
      'cccccc',
      'tail()',
    ]);
    const blocks = highlightedCodeBlocks(container);
    expect(blocks.slice(0, 3).every((block) => block.dataset.highlighted === 'yes')).toBe(true);
    expect(blocks[3].dataset.highlighted).toBeUndefined();
    expect(blocks[3].dataset.highlightSkipped).toBe('yes');
    expect(blocks[4].dataset.highlighted).toBe('yes');
    expect(blocks[4].textContent).toBe('tail();');
    expect(wrappersOf(container)).toHaveLength(5);
    assertWorkWithinBudget(highlightElement);
  });
  it('keeps skipped blocks skipped when the same container is post-processed again', () => {
    const highlightElement = highlightElementSpy();
    globalThis.hljs = { highlightElement };
    const container = makeContainer(
      Array.from({ length: 10 }, (_, index) => ({
        className: 'language-js',
        text: `${index}`.padEnd(30_000, 'x'),
      }))
    );
    postProcessRenderedContent(container);
    expect(highlightElement).toHaveBeenCalledTimes(6);
    postProcessRenderedContent(container);
    expect(highlightElement).toHaveBeenCalledTimes(6);
    expect(
      highlightElement.mock.calls.reduce((sum, [block]) => sum + block.textContent.length, 0)
    ).toBe(180_000);
    assertWorkWithinBudget(highlightElement);
  });

  it('highlights many small blocks that fit inside the message budget', () => {
    const highlightElement = highlightElementSpy();
    globalThis.hljs = { highlightElement };
    const blocks = Array.from({ length: 120 }, (_, index) => ({
      className: 'language-js',
      text: `const v${index} = ${index};`,
    }));
    const totalChars = blocks.reduce((sum, block) => sum + block.text.length, 0);
    expect(totalChars).toBeLessThanOrEqual(MAX_HIGHLIGHT_MESSAGE_CHARS);
    const container = makeContainer(blocks);
    postProcessRenderedContent(container);
    expect(highlightElement).toHaveBeenCalledTimes(120);
    expect(highlightedCodeBlocks(container)).toHaveLength(120);
    expect(
      highlightedCodeBlocks(container).every((block) => block.dataset.highlighted === 'yes')
    ).toBe(true);
    expect(wrappersOf(container)).toHaveLength(120);
    expect(copyLabels(container).every((label) => label === 'Copy')).toBe(true);
    assertWorkWithinBudget(highlightElement);
  });

  it('skips an oversized unlabelled block and copies its text while preserving prose', async () => {
    vi.useFakeTimers();
    const writeText = vi.fn(() => Promise.resolve());
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    const highlightElement = highlightElementSpy();
    globalThis.hljs = { highlightElement };
    const huge = 'plain text\n'.repeat(Math.ceil((MAX_HIGHLIGHT_BLOCK_CHARS + 1) / 11));
    const container = makeContainer([{ text: huge }], 'Surrounding answer text');
    postProcessRenderedContent(container);
    expect(highlightElement).not.toHaveBeenCalled();
    const skipped = highlightedCodeBlocks(container)[0];
    expect(skipped.dataset.highlighted).toBeUndefined();
    expect(skipped.textContent).toBe(huge);
    expect(wrappersOf(container)).toHaveLength(1);
    const copyButton = wrappersOf(container)[0].children[1];
    expect(copyButton.className).toBe('copy-code-btn');
    expect(copyButton.children[0].textContent).toBe('Copy');
    await copyButton.click();
    expect(writeText).toHaveBeenCalledWith(huge);
    expect(copyButton.children[0].textContent).toBe('Copied!');
    expect(container.children[0].textContent).toBe('Surrounding answer text');
  });

  it('skips highlight auto-detection for unlabelled blocks but keeps copy wrappers', () => {
    const highlightElement = highlightElementSpy();
    globalThis.hljs = { highlightElement };
    const container = makeContainer([
      { className: '', text: 'auto detected code' },
      { className: 'hljs', text: 'already auto detected' },
    ]);
    postProcessRenderedContent(container);
    expect(highlightElement).not.toHaveBeenCalled();
    expect(wrappersOf(container)).toHaveLength(2);
    expect(copyLabels(container)).toEqual(['Copy', 'Copy']);
    expect(highlightedCodeBlocks(container).map((block) => block.dataset.highlighted)).toEqual([
      undefined,
      undefined,
    ]);
  });

  it('highlights blocks with an explicit language class and keeps that class', () => {
    const highlightElement = highlightElementSpy();
    globalThis.hljs = { highlightElement };
    const container = makeContainer([
      { className: 'language-js', text: 'const a = 1;' },
      { className: 'extra lang-python', text: 'def f(): pass' },
      { preClassName: 'language-bash', text: 'echo hi' },
    ]);
    postProcessRenderedContent(container);
    expect(highlightElement.mock.calls.map(([block]) => block.className)).toEqual([
      'language-js hljs',
      'extra lang-python hljs',
      'hljs',
    ]);
    expect(wrappersOf(container).map((wrapper) => wrapper.children[0].className)).toEqual([
      '',
      '',
      'language-bash',
    ]);
    expect(wrappersOf(container)).toHaveLength(3);
  });

  it('skips punctuation-only language labels and still highlights real language tokens', () => {
    const highlightElement = highlightElementSpy();
    globalThis.hljs = { highlightElement };
    const container = makeContainer([
      { className: 'language--', text: 'a' },
      { className: 'language-{', text: 'b' },
      { className: 'language-c++', text: 'int main() {}' },
      { className: 'Language-JS', text: 'const c = 2;' },
    ]);
    postProcessRenderedContent(container);
    expect(highlightElement.mock.calls.map(([block]) => block.className)).toEqual([
      'language-c++ hljs',
      'Language-JS hljs',
    ]);
    expect(wrappersOf(container)).toHaveLength(4);
  });

  it('keeps wrapping labeled blocks when highlight.js is unavailable', () => {
    delete globalThis.hljs;
    const container = makeContainer([{ className: 'language-js', text: 'const x = 1;' }]);
    expect(() => postProcessRenderedContent(container)).not.toThrow();
    expect(highlightedCodeBlocks(container)[0].className).toBe('language-js');
    expect(wrappersOf(container)).toHaveLength(1);
  });

  it('does not re-highlight already highlighted blocks or duplicate wrappers', () => {
    const highlightElement = highlightElementSpy();
    globalThis.hljs = { highlightElement };
    const container = makeContainer([
      { className: 'language-js', text: 'already();', highlighted: true },
      { className: 'language-js', text: 'fresh();' },
    ]);
    postProcessRenderedContent(container);
    postProcessRenderedContent(container);
    expect(highlightElement).toHaveBeenCalledTimes(1);
    expect(highlightElement.mock.calls[0][0].textContent).toBe('fresh();');
    expect(wrappersOf(container)).toHaveLength(2);
    expect(copyLabels(container)).toEqual(['Copy', 'Copy']);
  });
});
