import { createRequire } from 'node:module';
import { expect, it, vi } from 'vitest';
const marked = createRequire(import.meta.url)('marked');
vi.mock('../loadingManager.js', () => ({ loadingManager: { showToast: vi.fn() } }));
import { ChatUI } from '../src/chat/ChatUI.js';
import { StreamStateManager } from '../src/chat/ChatStream.js';
import { createStreamEventsController } from '../src/chat/ChatStreamEvents.js';
import { renderMarkdown } from '../src/utils/domSanitizer.js';
import { eq, same } from './helpers/assertions.js';
function makeFakeElement(tagName = 'div') {
  return {
    tagName: tagName.toUpperCase(),
    children: [],
    parentElement: null,
    _html: '',
    appendChild(child) {
      this.children.push(child);
      child.parentElement = this;
      return child;
    },
    replaceChildren() {
      this._html = '';
      this.children = [];
    },
    remove() {
      if (!this.parentElement) return;
      this.parentElement.children = this.parentElement.children.filter((child) => child !== this);
      this.parentElement = null;
    },
    set innerHTML(value) {
      this._html = String(value);
      this.children = [];
    },
    get innerHTML() {
      return (
        this._html +
        this.children.map((child) => child.innerHTML || child.textContent || '').join('')
      );
    },
  };
}
function useFakeDocument(visibilityState = 'visible') {
  globalThis.document = {
    visibilityState,
    createElement: makeFakeElement,
    createDocumentFragment: () => makeFakeElement('fragment'),
    createTextNode: (textContent) => ({ textContent }),
    importNode: (node) => node,
  };
}
function makeChatArea({ scrollHeight, scrollTop, clientHeight, onAppend } = {}) {
  return {
    children: [],
    scrollHeight,
    scrollTop,
    clientHeight,
    get lastElementChild() {
      return this.children[this.children.length - 1] || null;
    },
    appendChild(node) {
      onAppend?.(node);
      const existingIndex = this.children.indexOf(node);
      if (existingIndex >= 0) this.children.splice(existingIndex, 1);
      this.children.push(node);
      node.parentNode = this;
    },
  };
}
it('keeps a conversation identity until an explicit new chat', () => {
  const state = new StreamStateManager();
  const original = state.getConversationId();
  state.addMessageToHistory({ role: 'user', content: 'hello' });
  eq(state.getConversationId(), original);
  state.startNewConversation();
  expect(state.getConversationId()).not.toBe(original);
  same(state.getConversationHistory(), []);
});
it('buffers out-of-order events until the missing sequence arrives', () => {
  const state = new StreamStateManager();
  const second = { type: 'tool_complete', sequence: 2 };
  const first = { type: 'tool_ready', sequence: 1 };
  same(state.queueOrchestratorEvent(second), []);
  same(state.queueOrchestratorEvent(first), [first, second]);
});
it('ignores duplicate and stale events', () => {
  const state = new StreamStateManager();
  const first = { type: 'content', sequence: 1 };
  same(state.queueOrchestratorEvent(first), [first]);
  same(state.queueOrchestratorEvent(first), []);
  same(state.queueOrchestratorEvent({ type: 'content', sequence: 0 }), [
    { type: 'content', sequence: 0 },
  ]);
});
it('flushes buffered events before a terminal event when a sequence is unavailable', () => {
  const state = new StreamStateManager();
  const second = { type: 'tool_complete', sequence: 2 };
  const terminal = { type: 'complete', sequence: 3 };
  same(state.queueOrchestratorEvent(second), []);
  same(state.queueOrchestratorEvent(terminal), [second, terminal]);
});
it('starts after the last sequence represented by a reconnect journal', () => {
  const state = new StreamStateManager();
  state.setNextOrchestratorEventSequence(4);
  const event = { type: 'tool_ready', sequence: 5 };
  same(state.queueOrchestratorEvent(event), [event]);
});
it('expands coalesced stream batches in original segment order', () => {
  const state = new StreamStateManager();
  const batch = {
    type: 'stream_batch',
    sequence: 1,
    timestamp: 10,
    events: [
      { type: 'content', data: 'Hello ' },
      { type: 'reasoning', data: 'thinking' },
      { type: 'content', data: 'world' },
      { type: 'ignored', data: 'x' },
    ],
  };
  same(state.queueOrchestratorEvent(batch), [
    { type: 'content', data: 'Hello ', sequence: 1, timestamp: 10 },
    { type: 'reasoning', data: 'thinking', sequence: 1, timestamp: 10 },
    { type: 'content', data: 'world', sequence: 1, timestamp: 10 },
  ]);
});
it('includes queued deltas when reading streamed text before the next render frame', () => {
  vi.useFakeTimers();
  const state = new StreamStateManager();
  state.queueRenderChunk('queued tail');
  eq(state.getStreamedText(), 'queued tail');
  state.clearStreamedText();
  vi.useRealTimers();
});
it('flushes queued reasoning before starting the next model turn', () => {
  vi.useFakeTimers();
  try {
    const state = new StreamStateManager();
    const reasoningElement = { innerHTML: '' };
    state.setReasoningContentElement(reasoningElement);
    state.queueRenderReasoning('short reasoning tail');
    state.startNewTurn();
    expect(reasoningElement.innerHTML).toContain('short reasoning tail');
    eq(state._reasoningBuffer, '');
  } finally {
    vi.useRealTimers();
  }
});
it('re-measures near-bottom for a synchronous reasoning flush after a user scroll-up', async () => {
  const previousDocument = globalThis.document;
  const previousDOMParser = globalThis.DOMParser;
  const previousRaf = globalThis.requestAnimationFrame;
  useFakeDocument('visible');
  globalThis.DOMParser = class {};
  globalThis.requestAnimationFrame = () => 1;
  try {
    const state = new StreamStateManager();
    const reasoningElement = makeFakeElement();
    state.setReasoningContentElement(reasoningElement);
    const area = makeChatArea({ scrollHeight: 500, scrollTop: 400, clientHeight: 100 });
    area.scrollTo = vi.fn(({ top }) => {
      area.scrollTop = top;
    });
    state.setChatAreaRef(area);
    state.queueRenderReasoning('first');
    state.flushPendingReasoning();
    eq(state._stickCache, true);
    await Promise.resolve();
    eq(area.scrollTo.mock.calls.length, 1);
    area.scrollTop = 0;
    state.queueRenderReasoning('second');
    state.flushPendingReasoning();
    await Promise.resolve();
    eq(area.scrollTo.mock.calls.length, 1);
    eq(area.scrollTop, 0);
  } finally {
    globalThis.document = previousDocument;
    globalThis.DOMParser = previousDOMParser;
    globalThis.requestAnimationFrame = previousRaf || (() => 0);
  }
});
it.each([false, true])(
  'renders all accumulated reasoning on finalization after hidden flush (visibility restored: %s)',
  (restoreVisibility) => {
    const previousDocument = globalThis.document;
    const previousDOMParser = globalThis.DOMParser;
    useFakeDocument('hidden');
    globalThis.DOMParser = class {};
    try {
      const state = new StreamStateManager();
      const reasoningElement = makeFakeElement();
      state.setReasoningContentElement(reasoningElement);
      state.queueRenderReasoning('hidden reasoning stays complete');
      state.flushPendingReasoning();
      eq(state._reasoningBuffer, '');
      eq(state._reasoningMarkdownState.needsFullRender, true);
      if (restoreVisibility) globalThis.document.visibilityState = 'visible';
      state.finalizeReasoning();
      expect(reasoningElement.innerHTML).toContain('hidden reasoning stays complete');
    } finally {
      globalThis.document = previousDocument;
      globalThis.DOMParser = previousDOMParser;
    }
  }
);
it.each([
  [
    'reference links across blocks',
    'See [docs][d].\n\n[d]: https://example.com',
    ['See [docs][d].\n\n', '[d]: https://example.com'],
  ],
  ['unfinished fenced blocks', '```\ncode', ['```\ncode']],
])(
  'renders canonical full Markdown for reasoning when finalizing (%s)',
  (_case, markdown, chunks) => {
    const previousDocument = globalThis.document;
    const previousDOMParser = globalThis.DOMParser;
    const previousMarked = globalThis.marked;
    const previousDOMPurify = globalThis.DOMPurify;
    useFakeDocument('visible');
    globalThis.DOMParser = class {
      parseFromString(markdownHtml) {
        const node = makeFakeElement('span');
        node.innerHTML = markdownHtml;
        return { body: { childNodes: [node] } };
      }
    };
    const markedWrapper = { ...marked, parse: vi.fn(marked.parse.bind(marked)) };
    globalThis.marked = markedWrapper;
    delete globalThis.DOMPurify;
    const parseSpy = markedWrapper.parse;
    try {
      const state = new StreamStateManager();
      const reasoningElement = makeFakeElement();
      state.setReasoningContentElement(reasoningElement);
      for (const chunk of chunks) {
        state.queueRenderReasoning(chunk);
        state.flushPendingReasoning();
      }
      state.finalizeReasoning();
      const canonicalHtml = reasoningElement.innerHTML;
      const parseCount = parseSpy.mock.calls.length;
      state.finalizeReasoning();
      eq(parseSpy.mock.calls.length, parseCount);
      eq(canonicalHtml, renderMarkdown(markdown));
      const continuation = `${markdown}\nMore.`;
      state.queueRenderReasoning('\nMore.');
      state.flushPendingReasoning();
      state.finalizeReasoning();
      eq(reasoningElement.innerHTML, renderMarkdown(continuation));
    } finally {
      parseSpy.mockRestore();
      globalThis.document = previousDocument;
      globalThis.DOMParser = previousDOMParser;
      if (previousMarked === undefined) delete globalThis.marked;
      else globalThis.marked = previousMarked;
      if (previousDOMPurify === undefined) delete globalThis.DOMPurify;
      else globalThis.DOMPurify = previousDOMPurify;
    }
  }
);
it('passes through events from legacy senders without sequence metadata', () => {
  const state = new StreamStateManager();
  const event = { type: 'content', data: 'Hello' };
  same(state.queueOrchestratorEvent(event), [event]);
});
it('keeps a recovered conversation valid for user-first providers', () => {
  const state = new StreamStateManager();
  state.setRequireUserFirstHistory(true);
  state.addMessageToHistory({ role: 'assistant', content: 'orphan reply' });
  same(state.getConversationHistory(), []);
  state.addMessageToHistory({ role: 'user', content: 'next prompt' });
  state.addMessageToHistory({ role: 'assistant', content: 'next reply' });
  same(state.getConversationHistory(), [
    { role: 'user', content: 'next prompt' },
    { role: 'assistant', content: 'next reply' },
  ]);
  state.startNewConversation();
  state.addMessageToHistory({ role: 'assistant', content: 'fresh reply' });
  same(state.getConversationHistory(), [{ role: 'assistant', content: 'fresh reply' }]);
});
it('protects the active response from transcript trimming', () => {
  const chatArea = {
    children: [],
    removeChild(node) {
      this.children.splice(this.children.indexOf(node), 1);
      node.parentNode = null;
    },
  };
  const response = { parentNode: chatArea };
  chatArea.children.push(response);
  chatArea.children.push(...Array.from({ length: 100 }, () => ({ parentNode: chatArea })));
  const ui = new ChatUI();
  ui.chatArea = chatArea;
  ui.trimExcessMessages(response);
  eq(chatArea.children.length, 100);
  expect(chatArea.children).toContain(response);
});
it('ignores page-tool tool_complete events while rendering skill and non-page tool outcomes', () => {
  const messages = [];
  const previousChrome = global.chrome;
  let listener = null;
  global.chrome = {
    runtime: {
      onMessage: {
        addListener: (handler) => {
          listener = handler;
        },
      },
    },
  };
  try {
    const streamState = new StreamStateManager();
    streamState.setRunId('run-chat-tools');
    streamState.setSourceTabId(7);
    const controller = createStreamEventsController({
      refs: { chatArea: { querySelector: () => null, querySelectorAll: () => [] } },
      state: { panelTabId: null },
      streamState,
      chatUI: { addMessage: (sender, text) => messages.push({ sender, text }) },
      clearCurrentMediaData: () => {},
      recordToolUsed: () => {},
    });
    controller.init();
    const send = (event) =>
      listener(
        { action: 'orchestratorEvent', runId: 'run-chat-tools', sourceTabId: 7, event },
        {},
        () => {}
      );
    send({
      type: 'tool_complete',
      sequence: 1,
      toolCall: { id: 'state-1', function: { name: 'page_get_state', arguments: '{}' } },
      result: { success: true, actionReceipt: { disposition: 'delivered_verified' } },
    });
    send({
      type: 'tool_complete',
      sequence: 2,
      toolCall: { id: 'tab-1', function: { name: 'page_open_tab', arguments: '{}' } },
      result: { success: true, actionReceipt: { disposition: 'delivered_verified' } },
    });
    eq(messages.length, 0);
    send({
      type: 'tool_complete',
      sequence: 3,
      toolCall: {
        id: 'read-1',
        function: { name: 'read_url', arguments: '{"url":"https://example.test"}' },
      },
      result: { success: true, result: { url: 'https://example.test', content: 'Page text' } },
    });
    eq(messages.at(-1).text, '✅ Tool read_url executed.');
    const instructions = 'Skill body '.repeat(100);
    send({
      type: 'tool_complete',
      sequence: 4,
      toolCall: {
        id: 'skill-1',
        function: { name: 'skill_view', arguments: '{"name":"humanizer"}' },
      },
      result: {
        success: true,
        result: { success: true, skill: { name: 'humanizer', instructions } },
      },
    });
    expect(messages.at(-2).text).toContain('Loaded skill: **humanizer**');
    expect(messages.at(-1).text).toContain('Skill instructions preview:');
    expect(messages.at(-1).text).toContain(instructions.slice(0, 100));
  } finally {
    if (previousChrome === undefined) delete global.chrome;
    else global.chrome = previousChrome;
  }
});
it('moves the completed response after tool activity', () => {
  const previousDocument = globalThis.document;
  globalThis.document = { activeElement: null };
  const chatArea = makeChatArea({ scrollHeight: 100, scrollTop: 0, clientHeight: 40 });
  const response = { parentNode: chatArea, contains: () => false };
  const toolTrace = { parentNode: chatArea };
  chatArea.children.push(response, toolTrace);
  const ui = new ChatUI();
  ui.chatArea = chatArea;
  try {
    eq(ui.moveMessageToEnd(response), true);
    same(chatArea.children, [toolTrace, response]);
    eq(chatArea.scrollTop, chatArea.scrollHeight);
  } finally {
    globalThis.document = previousDocument;
  }
});
it('preserves focus when a card response moves', () => {
  const focusedFilter = { focus: vi.fn() };
  const doc = { body: {}, activeElement: focusedFilter };
  focusedFilter.focus.mockImplementation(() => {
    doc.activeElement = focusedFilter;
  });
  const previousDocument = globalThis.document;
  globalThis.document = doc;
  const chatArea = makeChatArea({
    scrollHeight: 700,
    scrollTop: 220,
    clientHeight: 400,
    onAppend: (node) => {
      if (node.contains?.(doc.activeElement)) doc.activeElement = doc.body;
    },
  });
  const response = { parentNode: chatArea, contains: (node) => node === focusedFilter };
  const toolTrace = { parentNode: chatArea };
  chatArea.children.push(response, toolTrace);
  const ui = new ChatUI();
  ui.chatArea = chatArea;
  try {
    eq(ui.moveMessageToEnd(response), true);
    expect([chatArea.children, chatArea.scrollTop]).toEqual([
      [toolTrace, response],
      chatArea.scrollHeight,
    ]);
    eq(doc.activeElement, focusedFilter);
    expect(focusedFilter.focus).toHaveBeenCalledWith({ preventScroll: true });
  } finally {
    globalThis.document = previousDocument;
  }
});
