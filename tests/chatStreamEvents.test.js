import { createRequire } from 'node:module';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const marked = createRequire(import.meta.url)('marked');
const clipboardMocks = vi.hoisted(() => ({
  postProcessRenderedContent: vi.fn(),
  attachCopyListeners: vi.fn(),
}));
vi.mock('../src/chat/ChatClipboard.js', () => clipboardMocks);
vi.mock('../loadingManager.js', () => ({ loadingManager: { showToast: vi.fn() } }));
import { StreamStateManager } from '../src/chat/ChatStream.js';
import { createStreamEventsController } from '../src/chat/ChatStreamEvents.js';

class FakeElement {
  constructor(tagName = 'div') {
    this.tagName = tagName.toUpperCase();
    this.children = [];
    this.parentElement = null;
    this._html = '';
    this.className = '';
    this.dataset = {};
  }
  get childNodes() {
    return this.children;
  }
  get firstChild() {
    return this.children[0] || null;
  }
  appendChild(child) {
    if (child?.tagName === 'FRAGMENT') {
      for (const entry of [...child.children]) this.appendChild(entry);
      child.children = [];
      return child;
    }
    this.children.push(child);
    child.parentElement = this;
    return child;
  }
  replaceChildren(...nodes) {
    this.children = [];
    for (const node of nodes) this.appendChild(node);
  }
  remove() {
    const parent = this.parentElement;
    if (!parent) return;
    parent.children = parent.children.filter((child) => child !== this);
    this.parentElement = null;
  }
  replaceWith(...nodes) {
    const parent = this.parentElement;
    if (!parent) return;
    const index = parent.children.indexOf(this);
    if (index < 0) return;
    const replacements = [];
    for (const node of nodes) {
      if (node?.tagName === 'FRAGMENT') {
        for (const child of node.children) {
          child.parentElement = parent;
          replacements.push(child);
        }
      } else if (node != null) {
        node.parentElement = parent;
        replacements.push(node);
      }
    }
    parent.children.splice(index, 1, ...replacements);
    this.parentElement = null;
  }
  set innerHTML(value) {
    this._html = String(value);
    this.children = [];
  }
  get innerHTML() {
    return (
      this._html + this.children.map((child) => child.innerHTML ?? child.textContent ?? '').join('')
    );
  }
  querySelectorAll() {
    return [];
  }
}

function makeFakeDocument(visibilityState = 'visible') {
  const doc = {
    visibilityState,
    createElement: (tagName) => new FakeElement(tagName),
    createDocumentFragment: () => new FakeElement('fragment'),
    createTextNode: (textContent) => ({ textContent, parentElement: null }),
    importNode: (node) => node,
    getElementById: () => null,
  };
  return doc;
}

const createMarkedStub = () => ({ ...marked, parse: vi.fn(marked.parse.bind(marked)) });
const completionParseCount = () => globalThis.marked.parse.mock.calls.length;

function streamContent(streamState, content) {
  streamState._renderBuffer += content;
  streamState._flushRender();
}

let listener = null;
let chatState = null;

function makeHarness({ visibilityState = 'visible' } = {}) {
  globalThis.document = makeFakeDocument(visibilityState);
  globalThis.DOMParser = class {
    parseFromString(html) {
      const node = new FakeElement('div');
      node._html = html;
      return { body: { childNodes: [node] } };
    }
  };
  globalThis.marked = createMarkedStub();
  const streamState = new StreamStateManager();
  const chatArea = new FakeElement('div');
  const messageDiv = new FakeElement('div');
  const contentElement = new FakeElement('div');
  messageDiv.appendChild(contentElement);
  chatArea.appendChild(messageDiv);
  streamState.setChatAreaRef(chatArea);
  streamState.initStreamingElements(messageDiv, contentElement, 'uid');
  streamState.setRunId('run-1');
  const chatUI = {
    isNearBottom: vi.fn(() => true),
    addMessage: vi.fn(),
    moveMessageToEnd: vi.fn(() => true),
    appendRunTiming: vi.fn(),
  };
  const chat = {
    refs: { chatArea, userInput: { focus: vi.fn() } },
    state: { panelTabId: null },
    streamState,
    chatUI,
    proceduresByRunId: new Map(),
    voiceLoopManager: null,
    resetRunUi: vi.fn(),
    finalizeSubmittedDraft: vi.fn(),
    refreshSelectedTextActionState: vi.fn(),
    finalizeStreamingBubbleForTerminal: vi.fn(),
    settleStreamingBubble: vi.fn(),
  };
  const controller = createStreamEventsController(chat);
  globalThis.chrome = {
    runtime: { onMessage: { addListener: (fn) => (listener = fn) }, sendMessage: vi.fn() },
  };
  controller.init();
  chatState = { chat, chatUI, streamState, contentElement, chatArea, controller };
  return chatState;
}

function dispatchOrchestratorEvent(event, runId = 'run-1') {
  listener({ action: 'orchestratorEvent', runId, event }, {}, vi.fn());
}

const previousGlobals = {
  document: globalThis.document,
  DOMParser: globalThis.DOMParser,
  marked: globalThis.marked,
  DOMPurify: globalThis.DOMPurify,
  chrome: globalThis.chrome,
};

beforeEach(() => {
  clipboardMocks.postProcessRenderedContent.mockClear();
  clipboardMocks.attachCopyListeners.mockClear();
  listener = null;
  chatState = null;
  delete globalThis.DOMPurify;
});

afterEach(() => {
  vi.useRealTimers();
  for (const [key, value] of Object.entries(previousGlobals)) {
    if (value === undefined) delete globalThis[key];
    else globalThis[key] = value;
  }
});

describe('stream completion rendering', () => {
  it('reuses the streamed sanitized DOM and still post-processes when the body matches', () => {
    const { contentElement, streamState, chatUI } = makeHarness();
    const content = 'First paragraph.\n\nSecond paragraph.';
    streamContent(streamState, content);
    const committedNode = contentElement.children[0];
    const parseCallsAfterStreaming = completionParseCount();
    dispatchOrchestratorEvent({ type: 'complete', content });
    expect(completionParseCount()).toBe(parseCallsAfterStreaming);
    expect(contentElement.children[0]).toBe(committedNode);
    expect(contentElement.children.some((child) => child.className === 'stream-md-tail')).toBe(
      false
    );
    expect(clipboardMocks.postProcessRenderedContent).toHaveBeenCalledTimes(1);
    expect(clipboardMocks.postProcessRenderedContent).toHaveBeenCalledWith(contentElement);
    expect(chatUI.moveMessageToEnd).toHaveBeenCalledTimes(1);
    expect(chatUI.appendRunTiming).toHaveBeenCalledTimes(1);
    expect(streamState.getConversationHistory()).toContainEqual({
      role: 'assistant',
      content,
    });
  });

  it('reuses the streamed DOM for closed code blocks without re-parsing at completion', () => {
    const { contentElement, streamState, chatUI } = makeHarness();
    const content =
      'Intro paragraph.\n\n```js\nconst markup = "<div>";\nconst marker = "]: /url";\n```\n\nOutro paragraph.';
    streamContent(streamState, content);
    const committedNode = contentElement.children[0];
    const parseCallsAfterStreaming = completionParseCount();
    dispatchOrchestratorEvent({ type: 'complete', content });
    expect(completionParseCount()).toBe(parseCallsAfterStreaming);
    expect(contentElement.children[0]).toBe(committedNode);
    expect(contentElement.innerHTML).toContain('const markup');
    expect(contentElement.children.some((child) => child.className === 'stream-md-tail')).toBe(
      false
    );
    expect(chatUI.moveMessageToEnd).toHaveBeenCalledTimes(1);
  });

  it('parses only the unclosed fence tail when reusing the streamed DOM', () => {
    const { contentElement, streamState } = makeHarness();
    const content = 'Intro paragraph.\n\n```js\nconst a = 1;';
    streamContent(streamState, content);
    const committedNode = contentElement.children[0];
    const parseCallsAfterStreaming = completionParseCount();
    dispatchOrchestratorEvent({ type: 'complete', content });
    expect(globalThis.marked.parse.mock.calls.slice(parseCallsAfterStreaming)).toEqual([
      ['```js\nconst a = 1;'],
    ]);
    expect(contentElement.children[0]).toBe(committedNode);
    expect(contentElement.innerHTML).toContain('const a = 1;');
  });

  it.each([
    [
      'grounding sources',
      {
        type: 'complete',
        content: 'Answer cites [source](https://example.com/a).',
        grounding: { sources: [{ url: 'https://example.com/a', title: 'Source A' }] },
      },
      'Sources',
    ],
    [
      'a completion notice',
      {
        type: 'complete',
        content: '   ',
        completion: { reason: 'length' },
      },
      'no final answer',
    ],
  ])('falls back to a full render when the final body adds %s', (_case, event, hint) => {
    const { contentElement, streamState } = makeHarness();
    streamContent(streamState, event.content);
    const parseCallsAfterStreaming = completionParseCount();
    dispatchOrchestratorEvent(event);
    expect(completionParseCount()).toBeGreaterThan(parseCallsAfterStreaming);
    expect(contentElement.innerHTML).toContain(hint);
    expect(clipboardMocks.postProcessRenderedContent).toHaveBeenCalledTimes(1);
  });

  it('reuses the streamed DOM for an unowned complete terminal event', () => {
    const { contentElement, streamState, controller, chatUI } = makeHarness();
    const content = 'First paragraph.\n\nSecond paragraph.';
    streamContent(streamState, content);
    const committedNode = contentElement.children[0];
    const parseCallsAfterStreaming = completionParseCount();
    expect(controller.finalizeStreamingBubbleForTerminal({ type: 'complete', content })).toBe(true);
    expect(completionParseCount()).toBe(parseCallsAfterStreaming);
    expect(contentElement.children[0]).toBe(committedNode);
    expect(chatUI.moveMessageToEnd).toHaveBeenCalledTimes(1);
    expect(streamState.getConversationHistory()).toContainEqual({
      role: 'assistant',
      content,
    });
  });

  it('falls back to a full render when the render buffer is pending', () => {
    vi.useFakeTimers();
    const { contentElement, streamState } = makeHarness();
    streamContent(streamState, 'First paragraph.\n\n');
    streamState.queueRenderChunk('Pending tail');
    const streamedText = streamState.getStreamedText();
    expect(streamedText).toBe('First paragraph.\n\nPending tail');
    const parseCallsAfterStreaming = completionParseCount();
    dispatchOrchestratorEvent({ type: 'complete', content: streamedText });
    expect(completionParseCount()).toBeGreaterThan(parseCallsAfterStreaming);
    expect(contentElement.innerHTML).toContain('Pending tail');
  });

  it('falls back to a full render after a hidden-tab stream missed its incremental render', () => {
    const { contentElement, streamState } = makeHarness({ visibilityState: 'hidden' });
    const content = 'Hidden tab response text.';
    streamContent(streamState, content);
    expect(streamState._markdownState.needsFullRender).toBe(true);
    globalThis.document.visibilityState = 'visible';
    const parseCallsAfterStreaming = completionParseCount();
    dispatchOrchestratorEvent({ type: 'complete', content });
    expect(completionParseCount()).toBeGreaterThan(parseCallsAfterStreaming);
    expect(contentElement.innerHTML).toContain(content);
  });

  it('falls back to a full render for reference links defined in a later block', () => {
    const { contentElement, streamState } = makeHarness();
    const content = 'See [docs][d].\n\n[d]: https://example.com/docs';
    streamContent(streamState, content);
    const parseCallsAfterStreaming = completionParseCount();
    dispatchOrchestratorEvent({ type: 'complete', content });
    expect(completionParseCount()).toBeGreaterThan(parseCallsAfterStreaming);
    expect(contentElement.innerHTML).toContain('https://example.com/docs');
  });

  it.each([
    ['aborted', { type: 'aborted' }, 'Response stopped'],
    ['error', { type: 'error', error: 'boom' }, '❌ Error: boom'],
  ])('still settles the bubble text on %s', (_case, event, expected) => {
    const { contentElement, streamState } = makeHarness();
    streamContent(streamState, 'Partial streamed response.');
    const parseCallsAfterStreaming = completionParseCount();
    dispatchOrchestratorEvent(event);
    expect(completionParseCount()).toBeGreaterThan(parseCallsAfterStreaming);
    expect(contentElement.innerHTML).toContain(expected);
    expect(clipboardMocks.postProcessRenderedContent).toHaveBeenCalledTimes(1);
    expect(chatState.chatUI.moveMessageToEnd).toHaveBeenCalledTimes(1);
  });
});
