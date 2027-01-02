import { expect, it } from 'vitest';
import {
  advanceStreamingMarkdown,
  canReuseStreamedMarkdownDom,
  createStreamingMarkdownState,
  renderStreamingMarkdownDelta,
  STREAM_MARKDOWN_MAX_TAIL_CHARS,
  STREAM_MARKDOWN_PLAIN_TAIL_THRESHOLD,
} from '../src/utils/streamMarkdown.js';
import { renderMarkdown as renderMarkdownWithGlobals } from '../src/utils/domSanitizer.js';
class FakeElement {
  constructor(tagName = 'div') {
    this.tagName = tagName.toUpperCase();
    this.children = [];
    this.style = {};
    this.parentElement = null;
    this.className = '';
    this._innerHTML = '';
    this._textContent = '';
  }
  appendChild(child) {
    if (child?.tagName === 'FRAGMENT') {
      const nodes = child.children.slice();
      child.children = [];
      for (const node of nodes) {
        node.parentElement = null;
        this.appendChild(node);
      }
      return child;
    }
    this.children.push(child);
    child.parentElement = this;
    return child;
  }
  replaceChildren(...nodes) {
    for (const child of this.children) child.parentElement = null;
    this.children = [];
    this._innerHTML = '';
    this._textContent = '';
    for (const node of nodes) this.appendChild(node);
  }
  remove() {
    if (!this.parentElement) return;
    this.parentElement.children = this.parentElement.children.filter((child) => child !== this);
    this.parentElement = null;
  }
  get innerHTML() {
    return (
      this._innerHTML +
      this.children.map((child) => child.innerHTML || child.textContent || '').join('')
    );
  }
  set innerHTML(value) {
    for (const child of this.children) child.parentElement = null;
    this._innerHTML = String(value ?? '');
    this.children = [];
    this._textContent = '';
  }
  get textContent() {
    if (this.children.length) {
      return this.children.map((child) => child.textContent || '').join('');
    }
    return this._textContent;
  }
  set textContent(value) {
    for (const child of this.children) child.parentElement = null;
    this._textContent = String(value ?? '');
    this.children = [];
    this._innerHTML = '';
  }
}
function fakeDocument() {
  return {
    createElement: (tagName) => new FakeElement(tagName),
    createDocumentFragment: () => new FakeElement('fragment'),
    createTextNode: (textContent) => ({ textContent, innerHTML: '', parentElement: null }),
    importNode: (node) => node,
  };
}
class FakeDOMParser {
  parseFromString(html) {
    return {
      body: {
        childNodes: html
          ? [{ tagName: 'RENDERED', innerHTML: html, textContent: '', children: [] }]
          : [],
      },
    };
  }
}
const plainThreshold = STREAM_MARKDOWN_PLAIN_TAIL_THRESHOLD;
function streamInto({
  chunks,
  state = createStreamingMarkdownState(),
  element = new FakeElement(),
  renderMarkdown = (markdown) => (markdown ? `<p>${markdown}</p>` : ''),
  onRender = null,
}) {
  let accumulatedText = '';
  const calls = [];
  for (const { delta, hidden = false } of chunks) {
    accumulatedText += delta;
    const wrappedRender = (markdown) => {
      calls.push(markdown);
      return renderMarkdown(markdown);
    };
    const result = renderStreamingMarkdownDelta({
      element,
      delta,
      state,
      accumulatedText,
      renderMarkdown: wrappedRender,
      documentRef: fakeDocument(),
      DOMParserCtor: FakeDOMParser,
      hidden,
    });
    onRender?.(result);
  }
  return { state, element, calls, accumulatedText };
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
  ['~~~x&```\u2029```\u2028\ufeff~~~\t\t-'],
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
it('keeps tails at the plain threshold as markdown and switches larger tails to plain text', () => {
  const atThreshold = 'a'.repeat(plainThreshold);
  const atState = createStreamingMarkdownState();
  const atElement = new FakeElement();
  const atCalls = [];
  renderStreamingMarkdownDelta({
    element: atElement,
    delta: atThreshold,
    state: atState,
    accumulatedText: atThreshold,
    renderMarkdown: (markdown) => {
      atCalls.push(markdown);
      return `<p>${markdown}</p>`;
    },
    documentRef: fakeDocument(),
    DOMParserCtor: FakeDOMParser,
  });
  expect(atState.tailPlain).toBe(false);
  expect(atCalls).toEqual([atThreshold]);
  expect(atElement.children).toHaveLength(1);
  expect(atElement.children[0].className).toBe('stream-md-tail');
  expect(atElement.children[0].innerHTML).toBe(`<p>${atThreshold}</p>`);

  const overThreshold = 'b'.repeat(plainThreshold + 1);
  const overState = createStreamingMarkdownState();
  const overElement = new FakeElement();
  const overCalls = [];
  renderStreamingMarkdownDelta({
    element: overElement,
    delta: overThreshold,
    state: overState,
    accumulatedText: overThreshold,
    renderMarkdown: (markdown) => {
      overCalls.push(markdown);
      return `<p>${markdown}</p>`;
    },
    documentRef: fakeDocument(),
    DOMParserCtor: FakeDOMParser,
  });
  expect(overState.tailPlain).toBe(true);
  expect(overCalls).toEqual([]);
  expect(overElement.children).toHaveLength(1);
  expect(overElement.children[0].className).toBe('stream-md-tail stream-md-tail-plain');
  expect(overElement.children[0]._innerHTML).toBe('');
  expect(overElement.children[0].textContent).toBe(overThreshold);
});
it('appends oversized single-line deltas as plain text with bounded parse work', () => {
  const unit = '**bold** *it* `code` [l](https://e.com) 中文 😀 <span data-x="1">html</span> ';
  const full = unit.repeat(Math.ceil((plainThreshold + 5_000) / unit.length));
  const chunks = [];
  for (let offset = 0; offset < full.length; offset += 777) {
    chunks.push({ delta: full.slice(offset, offset + 777) });
  }
  const { state, element, calls } = streamInto({ chunks });
  expect(state.tailPlain).toBe(true);
  expect(state.tail).toBe(full);
  expect(element.children).toHaveLength(1);
  const tailElement = element.children[0];
  expect(tailElement.className).toBe('stream-md-tail stream-md-tail-plain');
  expect(tailElement._innerHTML).toBe('');
  expect(tailElement.textContent).toBe(full);
  expect(tailElement.children.length).toBeGreaterThan(1);
  expect(Math.max(...calls.map((markdown) => markdown.length))).toBeLessThanOrEqual(plainThreshold);
});
it('keeps an oversized tail plain across a newline and resumes markdown after a blank-line commit', () => {
  const huge = 'x'.repeat(plainThreshold + 2_000);
  const { state, element, calls } = streamInto({
    chunks: [{ delta: huge }, { delta: '\nstill same paragraph' }],
  });
  expect(state.tailPlain).toBe(true);
  expect(calls).toEqual([]);
  expect(element.children).toHaveLength(1);
  expect(element.children[0].className).toBe('stream-md-tail stream-md-tail-plain');
  expect(element.children[0].textContent).toBe(`${huge}\nstill same paragraph`);

  const beforeCommitCalls = calls.length;
  const committed = `${huge}\nstill same paragraph\n\n`;
  renderStreamingMarkdownDelta({
    element,
    delta: '\n\nNext **block**',
    state,
    accumulatedText: `${huge}\nstill same paragraph\n\nNext **block**`,
    renderMarkdown: (markdown) => {
      calls.push(markdown);
      return `<p>${markdown}</p>`;
    },
    documentRef: fakeDocument(),
    DOMParserCtor: FakeDOMParser,
  });
  expect(beforeCommitCalls).toBe(0);
  expect(state.tailPlain).toBe(false);
  expect(state.tail).toBe('Next **block**');
  expect(calls).toEqual([committed, 'Next **block**']);
  expect(
    element.children.some((child) => (child.className || '').includes('stream-md-tail-plain'))
  ).toBe(false);
  const markdownTail = element.children.find((child) => child.className === 'stream-md-tail');
  expect(markdownTail.tagName).toBe('DIV');
  expect(markdownTail.innerHTML).toBe('<p>Next **block**</p>');
  const committedNode = element.children.find((child) => child.tagName === 'RENDERED');
  expect(committedNode.innerHTML).toBe(`<p>${committed}</p>`);

  renderStreamingMarkdownDelta({
    element,
    delta: ' continues.\n\nDone',
    state,
    accumulatedText: `${huge}\nstill same paragraph\n\nNext **block** continues.\n\nDone`,
    renderMarkdown: (markdown) => {
      calls.push(markdown);
      return `<p>${markdown}</p>`;
    },
    documentRef: fakeDocument(),
    DOMParserCtor: FakeDOMParser,
  });
  expect(calls.slice(2)).toEqual(['Next **block** continues.\n\n', 'Done']);
  expect(state.tail).toBe('Done');
  expect(element.children.find((child) => child.className === 'stream-md-tail').innerHTML).toBe(
    '<p>Done</p>'
  );
});
it('commits an oversized plain prefix when a following line grows past the tail limit', () => {
  const huge = 'x'.repeat(plainThreshold + 500);
  const following = 'b'.repeat(STREAM_MARKDOWN_MAX_TAIL_CHARS + 500);
  const { state, element, calls } = streamInto({
    chunks: [{ delta: huge }, { delta: '\n' }, { delta: following }],
  });
  expect(state.tailPlain).toBe(false);
  expect(state.tail).toBe(following);
  expect(calls).toEqual([`${huge}\n`, following]);
  expect(
    element.children.some((child) => (child.className || '').includes('stream-md-tail-plain'))
  ).toBe(false);
  const markdownTail = element.children.find((child) => child.className === 'stream-md-tail');
  expect(markdownTail.innerHTML).toBe(`<p>${following}</p>`);
});
it('moves an oversized prose tail into a code fence and commits it when the fence closes', () => {
  const huge = 'p'.repeat(plainThreshold + 1_000);
  const fenceOpen = '\n```js\nconst x = 1;';
  const fenceClose = '\n```\nAfter';
  const { state, element, calls } = streamInto({
    chunks: [{ delta: huge }, { delta: fenceOpen }],
  });
  expect(state.tailPlain).toBe(false);
  expect(state.inFence).toBe(true);
  expect(calls).toEqual([]);
  expect(element.children).toHaveLength(1);
  const pre = element.children[0];
  expect(pre.tagName).toBe('PRE');
  expect(pre.className).toBe('stream-md-tail');
  expect(pre.textContent).toBe(huge + fenceOpen);

  renderStreamingMarkdownDelta({
    element,
    delta: fenceClose,
    state,
    accumulatedText: huge + fenceOpen + fenceClose,
    renderMarkdown: (markdown) => {
      calls.push(markdown);
      return `<p>${markdown}</p>`;
    },
    documentRef: fakeDocument(),
    DOMParserCtor: FakeDOMParser,
  });
  expect(state.inFence).toBe(false);
  expect(state.tail).toBe('After');
  expect(calls).toEqual([huge + fenceOpen + '\n```\n', 'After']);
  expect(
    element.children.some((child) => (child.className || '').includes('stream-md-tail-plain'))
  ).toBe(false);
  expect(element.children.some((child) => child.tagName === 'PRE')).toBe(false);
});
it('keeps an oversized open code fence in pre mode without markdown parsing', () => {
  const text = '```js\n' + 'const value = 1;\n'.repeat(Math.ceil((plainThreshold + 1_000) / 17));
  const state = createStreamingMarkdownState();
  const element = new FakeElement();
  const calls = [];
  renderStreamingMarkdownDelta({
    element,
    delta: text,
    state,
    accumulatedText: text,
    renderMarkdown: (markdown) => {
      calls.push(markdown);
      return `<p>${markdown}</p>`;
    },
    documentRef: fakeDocument(),
    DOMParserCtor: FakeDOMParser,
  });
  expect(state.tailPlain).toBe(false);
  expect(state.inFence).toBe(true);
  expect(calls).toEqual([]);
  expect(element.children).toHaveLength(1);
  expect(element.children[0].tagName).toBe('PRE');
  expect(element.children[0].className).toBe('stream-md-tail');
  expect(element.children[0].textContent).toBe(text);
});
it('recovers an oversized plain tail after a hidden render without duplicating text', () => {
  const first = 'a'.repeat(plainThreshold + 1_000);
  const hidden = ' hidden 😀';
  const full = `${first}${hidden}`;
  const state = createStreamingMarkdownState();
  const element = new FakeElement();
  const calls = [];
  const stream = (delta, accumulatedText, hiddenFlag = false) =>
    renderStreamingMarkdownDelta({
      element,
      delta,
      state,
      accumulatedText,
      renderMarkdown: (markdown) => {
        calls.push(markdown);
        return `<p>${markdown}</p>`;
      },
      documentRef: fakeDocument(),
      DOMParserCtor: FakeDOMParser,
      hidden: hiddenFlag,
    });
  stream(first, first);
  expect(state.tailPlain).toBe(true);
  expect(calls).toEqual([]);
  stream(hidden, full, true);
  expect(state.needsFullRender).toBe(true);
  expect(state.tail).toBe(first);
  stream('', full);
  expect(state.needsFullRender).toBe(false);
  expect(state.tail).toBe(full);
  expect(state.tailPlain).toBe(true);
  expect(element.children).toHaveLength(1);
  expect(element.children[0].className).toBe('stream-md-tail stream-md-tail-plain');
  expect(element.children[0].children).toHaveLength(1);
  expect(element.children[0].textContent).toBe(full);
  stream(' tail', `${full} tail`);
  expect(element.children).toHaveLength(1);
  expect(element.children[0].children).toHaveLength(2);
  expect(element.children[0].textContent).toBe(`${full} tail`);
});
it('rebuilds oversized plain tails on element switch and cleans the old tail element', () => {
  const first = 'm'.repeat(plainThreshold + 500);
  const state = createStreamingMarkdownState();
  const elementA = new FakeElement();
  const elementB = new FakeElement();
  const calls = [];
  const render = (element, delta, accumulatedText) =>
    renderStreamingMarkdownDelta({
      element,
      delta,
      state,
      accumulatedText,
      renderMarkdown: (markdown) => {
        calls.push(markdown);
        return `<p>${markdown}</p>`;
      },
      documentRef: fakeDocument(),
      DOMParserCtor: FakeDOMParser,
    });
  render(elementA, first, first);
  expect(elementA.children).toHaveLength(1);
  expect(elementA.children[0].className).toBe('stream-md-tail stream-md-tail-plain');
  const switched = `${first} more`;
  render(elementB, ' more', switched);
  expect(elementA.children).toHaveLength(0);
  expect(elementB.children).toHaveLength(1);
  expect(elementB.children[0].className).toBe('stream-md-tail stream-md-tail-plain');
  expect(elementB.children[0].textContent).toBe(switched);
  expect(state.tail).toBe(switched);
  render(elementB, '!', `${switched}!`);
  expect(elementB.children[0].textContent).toBe(`${switched}!`);
  expect(elementB.children[0].children).toHaveLength(2);
});
it('can enter plain tail mode again after a committed block returns to markdown mode', () => {
  const first = 'q'.repeat(plainThreshold + 200);
  const second = 'z'.repeat(plainThreshold + 300);
  const { state, element, calls } = streamInto({
    chunks: [{ delta: first }, { delta: '\n\n' }, { delta: second }],
  });
  expect(state.tailPlain).toBe(true);
  expect(state.tail).toBe(second);
  expect(calls).toEqual([`${first}\n\n`]);
  expect(element.children).toHaveLength(2);
  expect(element.children[0].tagName).toBe('RENDERED');
  expect(element.children[1].className).toBe('stream-md-tail stream-md-tail-plain');
  expect(element.children[1].textContent).toBe(second);
});
it('restores exact full markdown on terminal render after streaming an oversized single-line tail', async () => {
  const { marked } = await import('marked');
  const { renderMarkdownInto } = await import('../src/chat/ChatDom.js');
  const originalGlobals = {
    document: globalThis.document,
    DOMParser: globalThis.DOMParser,
    marked: globalThis.marked,
    DOMPurify: globalThis.DOMPurify,
  };
  globalThis.marked = marked;
  globalThis.DOMPurify = { sanitize: (html) => html };
  globalThis.document = fakeDocument();
  globalThis.DOMParser = FakeDOMParser;
  try {
    const unit = 'word **bold** `code` [link](https://example.com) 中文 😀 <b>raw</b> ';
    const full = unit
      .repeat(Math.ceil((plainThreshold + 4_000) / unit.length))
      .slice(0, plainThreshold + 4_000);
    const { state, element } = streamInto({
      chunks: Array.from({ length: Math.ceil(full.length / 1_000) }, (_, index) => ({
        delta: full.slice(index * 1_000, (index + 1) * 1_000),
      })),
      renderMarkdown: renderMarkdownWithGlobals,
    });
    expect(state.tailPlain).toBe(true);
    expect(element.children[0].className).toBe('stream-md-tail stream-md-tail-plain');
    renderMarkdownInto(element, full);
    const direct = new FakeElement();
    renderMarkdownInto(direct, full);
    expect(element.innerHTML).toBe(direct.innerHTML);
    expect(element.innerHTML).toBe(renderMarkdownWithGlobals(full));
    expect(
      element.children.some((child) => (child.className || '').includes('stream-md-tail'))
    ).toBe(false);
  } finally {
    globalThis.document = originalGlobals.document;
    globalThis.DOMParser = originalGlobals.DOMParser;
    globalThis.marked = originalGlobals.marked;
    globalThis.DOMPurify = originalGlobals.DOMPurify;
  }
});
