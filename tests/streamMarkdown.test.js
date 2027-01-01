import { expect, it } from 'vitest';
import {
  advanceStreamingMarkdown,
  canReuseStreamedMarkdownDom,
  createStreamingMarkdownState,
  renderStreamingMarkdownDelta,
  STREAM_MARKDOWN_MAX_TAIL_CHARS,
} from '../src/utils/streamMarkdown.js';
class FakeElement {
  constructor(tagName = 'div') {
    this.tagName = tagName.toUpperCase();
    this.children = [];
    this.style = {};
    this.parentElement = null;
  }
  appendChild(child) {
    this.children.push(child);
    child.parentElement = this;
    return child;
  }
  replaceChildren() {
    this.children = [];
  }
  remove() {
    if (!this.parentElement) return;
    this.parentElement.children = this.parentElement.children.filter((child) => child !== this);
    this.parentElement = null;
  }
}
function fakeDocument() {
  return {
    createElement: (tagName) => new FakeElement(tagName),
    createDocumentFragment: () => new FakeElement('fragment'),
    createTextNode: (textContent) => ({ textContent, parentElement: null }),
    importNode: (node) => node,
  };
}
it('commits complete paragraphs and retains an incomplete tail', () => {
  const state = createStreamingMarkdownState();
  expect(advanceStreamingMarkdown(state, 'First paragraph.\n\nSecond')).toMatchObject({
    committed: 'First paragraph.\n\n',
    tail: 'Second',
    inFence: false,
  });
});
it.each([
  ['```js\nconst x = 1;\n```\n\nnext', '```js\nconst x = 1;\n```\n\n', 'next'],
  ['~~~\ncode\n~~~\nrest', '~~~\ncode\n~~~\n', 'rest'],
  ['```js\r\ncode\r\n```\r\nnext', '```js\r\ncode\r\n```\r\n', 'next'],
])('does not commit code before the fence closes', (input, expectedCommitted, expectedTail) => {
  const state = createStreamingMarkdownState();
  expect(advanceStreamingMarkdown(state, input)).toMatchObject({
    committed: expectedCommitted,
    tail: expectedTail,
    inFence: false,
    fenceClosed: true,
  });
});
it('does not rescan the retained opening fence from the post-fence state', () => {
  const state = createStreamingMarkdownState();
  expect(advanceStreamingMarkdown(state, '```\ncode').inFence).toBe(true);
  const result = advanceStreamingMarkdown(state, '\nmore');
  expect(result).toMatchObject({ committed: '', tail: '```\ncode\nmore', inFence: true });
});
it('does not duplicate the unfinished tail after a hidden-render recovery', () => {
  const state = createStreamingMarkdownState();
  const element = new FakeElement();
  const input = {
    element,
    state,
    renderMarkdown: (markdown) => (markdown ? `<p>${markdown}</p>` : ''),
    documentRef: fakeDocument(),
    DOMParserCtor: class {
      parseFromString() {
        return { body: { childNodes: [] } };
      }
    },
  };
  renderStreamingMarkdownDelta({ ...input, delta: 'abc', accumulatedText: 'abc', hidden: true });
  renderStreamingMarkdownDelta({ ...input, delta: '', accumulatedText: 'abc' });
  renderStreamingMarkdownDelta({ ...input, delta: 'd', accumulatedText: 'abcd' });
  expect(element.children).toHaveLength(1);
  expect(element.children[0].innerHTML).toBe('<p>abcd</p>');
});
it('keeps text after a closed fence in the unfinished tail', () => {
  const state = createStreamingMarkdownState();
  expect(advanceStreamingMarkdown(state, '```\ncode\n```\nnext\nmore')).toMatchObject({
    committed: '```\ncode\n```\n',
    tail: 'next\nmore',
    inFence: false,
    fenceClosed: true,
  });
});
it('does not treat a different fence marker as a close', () => {
  const state = createStreamingMarkdownState();
  const result = advanceStreamingMarkdown(state, '```\ncode\n~~~\nmore');
  expect([result.inFence, result.committed]).toEqual([true, '']);
});
it('bounds long newline-delimited tails without cutting a line', () => {
  const state = createStreamingMarkdownState();
  const result = advanceStreamingMarkdown(state, `${'line\n'.repeat(800)}tail`);
  expect(result.committed.length).toBeGreaterThan(0);
  expect(result.tail.length).toBeLessThanOrEqual(STREAM_MARKDOWN_MAX_TAIL_CHARS);
  expect(result.committed.endsWith('\n')).toBe(true);
});
it('keeps an open code fence literal instead of splitting it at the tail limit', () => {
  const state = createStreamingMarkdownState();
  const result = advanceStreamingMarkdown(state, '```js\n' + 'code line\n'.repeat(300));
  expect([result.inFence, result.committed]).toEqual([true, '']);
  expect(result.tail.length).toBeGreaterThan(STREAM_MARKDOWN_MAX_TAIL_CHARS);
});
it('bounds cumulative parse work for a long paragraph stream', () => {
  const state = createStreamingMarkdownState();
  const element = new FakeElement();
  const documentRef = fakeDocument();
  const DOMParserCtor = class {
    parseFromString() {
      return { body: { childNodes: [] } };
    }
  };
  const answer = Array.from(
    { length: 400 },
    (_, index) => `Paragraph ${index}: ${'x'.repeat(72)}\n\n`
  ).join('');
  let accumulatedText = '';
  let parsedChars = 0;
  for (let offset = 0; offset < answer.length; offset += 128) {
    const delta = answer.slice(offset, offset + 128);
    accumulatedText += delta;
    renderStreamingMarkdownDelta({
      element,
      delta,
      state,
      accumulatedText,
      renderMarkdown: (text) => {
        parsedChars += text.length;
        return text;
      },
      documentRef,
      DOMParserCtor,
    });
  }
  expect(parsedChars).toBeLessThan(answer.length * 3);
  expect(state.tail.length).toBeLessThanOrEqual(STREAM_MARKDOWN_MAX_TAIL_CHARS);
});
it('does not parse an open code fence while it streams', () => {
  const state = createStreamingMarkdownState();
  const element = new FakeElement();
  let parsedChars = 0;
  const text = '```js\n' + 'const value = 1;\n'.repeat(200);
  renderStreamingMarkdownDelta({
    element,
    delta: text,
    state,
    accumulatedText: text,
    renderMarkdown: (markdown) => {
      parsedChars += markdown.length;
      return markdown;
    },
    documentRef: fakeDocument(),
    DOMParserCtor: class {
      parseFromString() {
        return { body: { childNodes: [] } };
      }
    },
  });
  expect([parsedChars, state.inFence]).toEqual([0, true]);
});
it.each([
  ['<details>\n\n**bold**\n\n</details>\n'],
  ['<div>\n\ntext\n'],
  ['<table>\n\n<tr><td>x</td></tr>\n\n</table>\n'],
  ['<?php\n\nx\n\n?>\n'],
  ['See [foo].\n\n[foo]:\n/url\n'],
  ['See [foo].\n\n- [foo]: /url\n'],
  ['See [foo].\n\n> [foo]: /url\n'],
  ['> ```js\n> const x = 1;\n> ```\n'],
  ['> > > > > [foo]: /url\n\nsee [foo]\n'],
  ['See [foo bar].\n\n[foo\nbar]: https://example.com/multi\n'],
  ['See [foo bar].\n\n> [foo\n> bar]: /url\n'],
  ['A <span>open\n\nclose</span>\n'],
  ['Text <div>open\n\nclose</div>\n'],
  ['-\n\n- item\n'],
  ['1.\n\n2. item\n'],
  ['See [x].\n\n```js`bad\n\n[x]: https://example.com/x\n'],
  ['| a | b |\n|---|---|\n| 1 | 2 |\n\t\n| 3 | 4 |\n'],
  ['\t- item\n\n\t  continuation\n'],
  ['First\n\u00a0\nSecond\n'],
  ['Para\r\rPara\n\nTail\n'],
  ['text\r```js\ncode\n\nmore\n'],
])('does not reuse incrementally rendered DOM for cross-block hazard %#', (markdown) => {
  const state = createStreamingMarkdownState();
  state.renderedElement = new FakeElement();
  state.tailElement = new FakeElement('div');
  state.tailElement.parentElement = state.renderedElement;
  expect(canReuseStreamedMarkdownDom(state, markdown)).toBe(false);
});
it('allows reuse for plain prose without cross-block hazards', () => {
  const state = createStreamingMarkdownState();
  state.renderedElement = new FakeElement();
  expect(canReuseStreamedMarkdownDom(state, 'Plain paragraph\n\nSecond paragraph')).toBe(true);
});
it('allows reuse for fenced code containing html-like text and reference markers', () => {
  const state = createStreamingMarkdownState();
  state.renderedElement = new FakeElement();
  state.tailElement = new FakeElement('div');
  state.tailElement.parentElement = state.renderedElement;
  const markdown =
    'Intro paragraph.\n\n```html\n<div>\n[x]: /url\n</div>\n```\n\nOutro paragraph.\n';
  expect(canReuseStreamedMarkdownDom(state, markdown)).toBe(true);
});
it('does not treat a backtick fence with a backtick info string as a fence', () => {
  const state = createStreamingMarkdownState();
  expect(advanceStreamingMarkdown(state, '```js`bad\n\nnext')).toMatchObject({
    committed: '```js`bad\n\n',
    tail: 'next',
    inFence: false,
  });
});
it('does not commit on whitespace-only lines containing tabs or unicode spaces', () => {
  const tabState = createStreamingMarkdownState();
  expect(advanceStreamingMarkdown(tabState, 'First\n\t\nSecond\n\nThird')).toMatchObject({
    committed: 'First\n\t\nSecond\n\n',
    tail: 'Third',
  });
  const unicodeState = createStreamingMarkdownState();
  expect(advanceStreamingMarkdown(unicodeState, 'First\n\u00a0\nSecond\n\nThird')).toMatchObject({
    committed: 'First\n\u00a0\nSecond\n\n',
    tail: 'Third',
  });
});
it('supports empty input without changing state', () => {
  const state = createStreamingMarkdownState();
  expect(advanceStreamingMarkdown(state, '')).toEqual({
    committed: '',
    tail: '',
    inFence: false,
    fenceClosed: false,
  });
});
it('streams a long unclosed fence chunk by chunk and commits it when it closes', () => {
  const state = createStreamingMarkdownState();
  const element = new FakeElement();
  const parsedBlocks = [];
  const input = {
    element,
    state,
    renderMarkdown: (markdown) => markdown,
    documentRef: fakeDocument(),
    DOMParserCtor: class {
      parseFromString(html) {
        parsedBlocks.push(html);
        return { body: { childNodes: [] } };
      }
    },
  };
  const body = Array.from(
    { length: 400 },
    (_, index) => `const value${index} = compute(${index}); // ${'é'.repeat(3)}`
  ).join('\n');
  const openFence = '```js\n' + body + '\n';
  let accumulatedText = '';
  for (let offset = 0; offset < openFence.length; offset += 37) {
    const delta = openFence.slice(offset, offset + 37);
    accumulatedText += delta;
    renderStreamingMarkdownDelta({ ...input, delta, accumulatedText });
  }
  expect(state.inFence).toBe(true);
  expect(state.tail).toBe(openFence);
  expect(parsedBlocks).toEqual([]);
  const pre = element.children.find((child) => child.tagName === 'PRE');
  expect(pre).toBeTruthy();
  expect(pre.children.map((child) => child.textContent).join('')).toBe(openFence);
  const rest = '```\n\nNext paragraph.\n\nDone';
  for (let offset = 0; offset < rest.length; offset += 5) {
    const delta = rest.slice(offset, offset + 5);
    accumulatedText += delta;
    renderStreamingMarkdownDelta({ ...input, delta, accumulatedText });
  }
  expect(parsedBlocks[0]).toBe(openFence + '```\n\n');
  expect(parsedBlocks.join('')).toContain('Next paragraph.');
  expect(state.inFence).toBe(false);
  expect(state.tail).toBe('Done');
});
it('streams mixed prose, fences, and unicode chunks without loss or duplication', () => {
  const sample = [
    '# Título 🚀\n\nPrimeiro parágrafo com **negrito** e [link](https://example.com).\n\n',
    '```js\nconst saudação = "olá";\nconsole.log(saudação);\n```\n\n',
    'Outro parágrafo — “citações” e emoji 🎉.\n\n',
    '~~~\nbloco til\ncontinua\n',
    '~~~\n\nFim.',
  ].join('');
  for (const chunkSize of [3, 17, 64, 500]) {
    const state = createStreamingMarkdownState();
    const element = new FakeElement();
    const parsedBlocks = [];
    const input = {
      element,
      state,
      renderMarkdown: (markdown) => markdown,
      documentRef: fakeDocument(),
      DOMParserCtor: class {
        parseFromString(html) {
          parsedBlocks.push(html);
          return { body: { childNodes: [] } };
        }
      },
    };
    let accumulatedText = '';
    for (let offset = 0; offset < sample.length; offset += chunkSize) {
      const delta = sample.slice(offset, offset + chunkSize);
      accumulatedText += delta;
      renderStreamingMarkdownDelta({ ...input, delta, accumulatedText });
    }
    const tailText =
      state.tailElement?.tagName === 'PRE'
        ? state.tailElement.children.map((child) => child.textContent).join('')
        : state.tailElement?.innerHTML || '';
    expect(parsedBlocks.join('') + tailText).toBe(sample);
    expect(state.tail.trim()).toBe('Fim.');
    expect(state.inFence).toBe(false);
  }
});
it('resolves a cross-block reference link when streamed reasoning finalizes', async () => {
  const { marked } = await import('marked');
  const { StreamStateManager } = await import('../src/chat/ChatStream.js');
  const reasoning = 'See [docs][d].\n\n[d]: https://example.com';
  const originalGlobals = {
    document: globalThis.document,
    DOMParser: globalThis.DOMParser,
    marked: globalThis.marked,
    DOMPurify: globalThis.DOMPurify,
  };
  globalThis.document = { ...fakeDocument(), visibilityState: 'visible' };
  globalThis.DOMParser = class {
    parseFromString() {
      return { body: { childNodes: [] } };
    }
  };
  globalThis.marked = marked;
  globalThis.DOMPurify = { sanitize: (html) => html };
  try {
    const manager = new StreamStateManager();
    const element = new FakeElement();
    manager.setReasoningContentElement(element);
    for (const delta of reasoning.match(/.{1,9}/gs)) manager.queueRenderReasoning(delta);
    manager.flushPendingReasoning();
    manager.finalizeReasoning();
    expect(element.innerHTML).toContain('<a href="https://example.com">docs</a>');
  } finally {
    globalThis.document = originalGlobals.document;
    globalThis.DOMParser = originalGlobals.DOMParser;
    globalThis.marked = originalGlobals.marked;
    globalThis.DOMPurify = originalGlobals.DOMPurify;
  }
});
