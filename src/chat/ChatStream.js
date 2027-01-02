/** @fileoverview Streaming state, API call state, and in-memory conversation */
/** @module ChatStream */
import { renderMarkdown } from '../utils/domSanitizer.js';
import { randomId } from '../utils/ids.js';
import { isNearBottom, scrollToBottom } from './ChatDom.js';
import {
  canReuseStreamedMarkdownDom,
  createStreamingMarkdownState,
  finalizeStreamedMarkdownDom,
  renderStreamingMarkdownDelta,
} from '../utils/streamMarkdown.js';
const MAX_HISTORY_MESSAGES = 150;
function expandOrchestratorEvents(ordered) {
  const expanded = [];
  for (const entry of ordered) {
    if (entry?.type === 'stream_batch' && Array.isArray(entry.events)) {
      for (const segment of entry.events) {
        if (segment?.type !== 'content' && segment?.type !== 'reasoning') continue;
        expanded.push({
          type: segment.type,
          data: String(segment.data || ''),
          sequence: entry.sequence,
          timestamp: entry.timestamp,
        });
      }
    } else {
      expanded.push(entry);
    }
  }
  return expanded;
}
export class StreamStateManager {
  constructor() {
    this.currentStreamingMessageDiv = null;
    this.currentStreamingContentElement = null;
    this.currentStreamingUniqueId = null;
    this.accumulatedStreamedText = '';
    this.activeStreamingToolCall = null;
    this._renderBuffer = '';
    this._renderQueued = false;
    this._lastRenderAt = 0;
    this._renderTimer = null;
    this._stickCache = null;
    this._stickAreaRef = null;
    this._stickResetScheduled = false;
    this._scrollScheduled = false;
    this._markdownState = createStreamingMarkdownState();
    this._chatAreaRef = null;
    this.currentReasoningContentElement = null;
    this._reasoningFinalized = false;
    this.accumulatedReasoningText = '';
    this._reasoningBuffer = '';
    this._reasoningTimer = null;
    this._reasoningQueued = false;
    this._lastReasoningRenderAt = 0;
    this._reasoningMarkdownState = createStreamingMarkdownState();
    this._reasoningStartTime = null;
    this.currentRunId = null;
    this.currentSourceTabId = null;
    this.currentMediaData = null;
    this.nextOrchestratorEventSequence = 1;
    this.pendingOrchestratorEvents = new Map();
    this.conversationHistory = [];
    this.requireUserFirstHistory = false;
    this.conversationId = randomId();
  }
  setChatAreaRef = (element) => {
    this._chatAreaRef = element;
  };
  _isNearBottom() {
    return isNearBottom(this._chatAreaRef);
  }
  _scrollToBottom() {
    scrollToBottom(this._chatAreaRef);
  }
  // Coalesce near-bottom checks and scrolls per frame to avoid a forced layout per flushed delta.
  _resolveStickToBottom(force = false) {
    if (force || this._stickAreaRef !== this._chatAreaRef) {
      this._stickAreaRef = this._chatAreaRef;
      this._stickCache = null;
    }
    if (this._stickCache === null) {
      this._stickCache = this._isNearBottom();
      if (!this._stickResetScheduled) {
        this._stickResetScheduled = true;
        const reset = () => {
          this._stickResetScheduled = false;
          this._stickCache = null;
        };
        if (typeof requestAnimationFrame === 'function') requestAnimationFrame(reset);
        else if (typeof queueMicrotask === 'function') queueMicrotask(reset);
        else setTimeout(reset, 0);
      }
    }
    return this._stickCache;
  }
  _scheduleScrollToBottom() {
    if (this._scrollScheduled) return;
    this._scrollScheduled = true;
    const run = () => {
      this._scrollScheduled = false;
      this._scrollToBottom();
    };
    if (typeof queueMicrotask === 'function') queueMicrotask(run);
    else Promise.resolve().then(run);
  }
  queueRenderChunk(delta) {
    this._renderBuffer += delta;
    if (this._renderQueued) return;
    this._renderQueued = true;
    const delay = Math.max(0, 100 - (Date.now() - this._lastRenderAt));
    this._renderTimer = setTimeout(() => {
      this._renderTimer = null;
      requestAnimationFrame(() => this._flushRender());
    }, delay);
  }
  _renderMarkdownDelta(element, delta, state, accumulatedText) {
    renderStreamingMarkdownDelta({
      element,
      delta,
      state,
      accumulatedText,
      renderMarkdown,
      documentRef: typeof document === 'undefined' ? null : document,
      DOMParserCtor: typeof DOMParser === 'undefined' ? null : DOMParser,
      hidden: typeof document !== 'undefined' && document.visibilityState === 'hidden',
    });
  }
  _flushRender() {
    this._renderQueued = false;
    const element = this.currentStreamingContentElement;
    if (!element || !this._renderBuffer) return;
    const delta = this._renderBuffer;
    this._renderBuffer = '';
    this.accumulatedStreamedText += delta;
    const stick = this._resolveStickToBottom();
    this._renderMarkdownDelta(element, delta, this._markdownState, this.accumulatedStreamedText);
    this._lastRenderAt = Date.now();
    if (stick) this._scheduleScrollToBottom();
  }
  reuseRenderedStreamContent(element, body) {
    if (!element || element !== this.currentStreamingContentElement) return false;
    if (body !== this.accumulatedStreamedText) return false;
    if (this._renderBuffer || this._renderQueued || this._renderTimer != null) return false;
    const markdownState = this._markdownState;
    if (markdownState.renderedElement !== element) return false;
    if (!canReuseStreamedMarkdownDom(markdownState, this.accumulatedStreamedText)) return false;
    if (typeof document === 'undefined' || typeof DOMParser === 'undefined') return false;
    return finalizeStreamedMarkdownDom({
      element,
      state: markdownState,
      renderMarkdown,
      documentRef: document,
      DOMParserCtor: DOMParser,
    });
  }
  queueRenderReasoning(delta) {
    this._reasoningFinalized = false;
    this._reasoningBuffer += delta;
    if (this._reasoningQueued) return;
    this._reasoningQueued = true;
    const delay = Math.max(0, 100 - (Date.now() - this._lastReasoningRenderAt));
    this._reasoningTimer = setTimeout(() => {
      this._reasoningTimer = null;
      requestAnimationFrame(() => this._flushReasoningRender());
    }, delay);
  }
  flushPendingReasoning() {
    clearTimeout(this._reasoningTimer);
    this._reasoningTimer = null;
    this._reasoningQueued = false;
    // Synchronous flush from a stream event must not reuse a frame-cached scroll decision.
    this._flushReasoningRender(true);
  }
  finalizeReasoning() {
    this.flushPendingReasoning();
    const element = this.currentReasoningContentElement;
    if (!element || this._reasoningFinalized) return;
    const stick = this._isNearBottom();
    element.innerHTML = renderMarkdown(this.accumulatedReasoningText);
    this._reasoningMarkdownState = createStreamingMarkdownState();
    this._reasoningMarkdownState.needsFullRender = true;
    this._reasoningFinalized = true;
    if (stick) this._scrollToBottom();
  }
  _flushReasoningRender(forceStickDecision = false) {
    this._reasoningQueued = false;
    const element = this.currentReasoningContentElement;
    if (!element || !this._reasoningBuffer) return;
    const delta = this._reasoningBuffer;
    this._reasoningBuffer = '';
    this.accumulatedReasoningText += delta;
    const stick = this._resolveStickToBottom(forceStickDecision);
    this._renderMarkdownDelta(
      element,
      delta,
      this._reasoningMarkdownState,
      this.accumulatedReasoningText
    );
    this._lastReasoningRenderAt = Date.now();
    if (stick) this._scheduleScrollToBottom();
  }
  setReasoningContentElement(element) {
    if (element !== this.currentReasoningContentElement) this._reasoningFinalized = false;
    this.currentReasoningContentElement = element;
  }
  getReasoningContentElement = () => this.currentReasoningContentElement;
  markReasoningStart() {
    if (this._reasoningStartTime == null) this._reasoningStartTime = Date.now();
  }
  getReasoningElapsedMs() {
    return this._reasoningStartTime == null ? null : Date.now() - this._reasoningStartTime;
  }
  setStreamingElements(messageDiv, contentElement, uniqueId) {
    if (this.currentStreamingMessageDiv && this.currentStreamingMessageDiv !== messageDiv)
      this.currentStreamingMessageDiv.removeAttribute?.('data-streaming');
    this.currentStreamingMessageDiv = messageDiv;
    this.currentStreamingContentElement = contentElement;
    this.currentStreamingUniqueId = uniqueId;
    if (messageDiv) messageDiv.setAttribute?.('data-streaming', 'true');
  }
  initStreamingElements(messageDiv, contentElement, uniqueId) {
    this.setStreamingElements(messageDiv, contentElement, uniqueId);
    this.resetOrchestratorEventOrdering();
    this.clearStreamedText();
  }
  _resetReasoningState() {
    this.currentReasoningContentElement = null;
    this._reasoningFinalized = false;
    this.accumulatedReasoningText = '';
    this._reasoningBuffer = '';
    clearTimeout(this._reasoningTimer);
    this._reasoningTimer = null;
    this._reasoningQueued = false;
    this._lastReasoningRenderAt = 0;
    this._reasoningMarkdownState = createStreamingMarkdownState();
    this._reasoningStartTime = null;
  }
  clearStreamingElements() {
    this.setStreamingElements(null, null, null);
    this._resetReasoningState();
  }
  resetOrchestratorEventOrdering() {
    this.nextOrchestratorEventSequence = 1;
    this.pendingOrchestratorEvents.clear();
  }
  setRequireUserFirstHistory(required = true) {
    this.requireUserFirstHistory = Boolean(required);
  }
  setNextOrchestratorEventSequence(sequence) {
    const next = Number(sequence) + 1;
    if (Number.isInteger(next) && next > 0) {
      this.nextOrchestratorEventSequence = next;
      this.pendingOrchestratorEvents.clear();
    }
  }
  queueOrchestratorEvent(event) {
    const sequence = Number(event?.sequence);
    if (!Number.isInteger(sequence) || sequence <= 0) return expandOrchestratorEvents([event]);
    if (
      sequence < this.nextOrchestratorEventSequence ||
      this.pendingOrchestratorEvents.has(sequence)
    )
      return [];
    this.pendingOrchestratorEvents.set(sequence, event);
    const ordered = [];
    while (this.pendingOrchestratorEvents.has(this.nextOrchestratorEventSequence)) {
      ordered.push(this.pendingOrchestratorEvents.get(this.nextOrchestratorEventSequence));
      this.pendingOrchestratorEvents.delete(this.nextOrchestratorEventSequence);
      this.nextOrchestratorEventSequence += 1;
    }
    if (ordered.length === 0 && ['complete', 'error', 'aborted'].includes(event.type)) {
      const remaining = Array.from(this.pendingOrchestratorEvents.entries()).sort(
        ([left], [right]) => left - right
      );
      this.pendingOrchestratorEvents.clear();
      for (const [remainingSequence, remainingEvent] of remaining) {
        if (remainingSequence < this.nextOrchestratorEventSequence) continue;
        ordered.push(remainingEvent);
        this.nextOrchestratorEventSequence = remainingSequence + 1;
      }
    }
    return expandOrchestratorEvents(ordered);
  }
  getCurrentStreamingMessageDiv = () => this.currentStreamingMessageDiv;
  getCurrentStreamingContentElement = () => this.currentStreamingContentElement;
  getCurrentStreamingUniqueId = () => this.currentStreamingUniqueId;
  getStreamedText = () => this.accumulatedStreamedText + this._renderBuffer;
  clearStreamedText() {
    this.accumulatedStreamedText = '';
    this._renderBuffer = '';
    clearTimeout(this._renderTimer);
    this._renderTimer = null;
    this._renderQueued = false;
    this._lastRenderAt = 0;
    this._markdownState = createStreamingMarkdownState();
  }
  startNewTurn() {
    this.finalizeReasoning();
    this.clearStreamedText();
    this.activeStreamingToolCall = null;
    this._resetReasoningState();
  }
  resetRun() {
    this.clearStreamingElements();
    this.clearStreamedText();
    this.activeStreamingToolCall = null;
    this.currentRunId = null;
    this.currentSourceTabId = null;
  }
  setActiveToolCall = (toolCall) => {
    this.activeStreamingToolCall = toolCall;
  };
  setRunId = (runId) => {
    this.currentRunId = runId;
  };
  getRunId = () => this.currentRunId;
  setSourceTabId = (tabId) => {
    this.currentSourceTabId = tabId;
  };
  getSourceTabId = () => this.currentSourceTabId;
  setMediaData = (mediaData) => {
    this.currentMediaData = mediaData;
  };
  getMediaData = () => this.currentMediaData;
  clearMediaData = () => {
    this.currentMediaData = null;
  };
  addMessageToHistory(message) {
    if (
      this.requireUserFirstHistory &&
      message?.role === 'assistant' &&
      this.conversationHistory.length === 0
    )
      return;
    this.conversationHistory.push(message);
    if (this.conversationHistory.length > MAX_HISTORY_MESSAGES)
      this.conversationHistory.splice(0, this.conversationHistory.length - MAX_HISTORY_MESSAGES);
  }
  getConversationHistory = () => this.conversationHistory;
  startNewConversation() {
    this.conversationHistory = [];
    this.requireUserFirstHistory = false;
    this.conversationId = randomId();
    return this.conversationId;
  }
  getConversationId = () => this.conversationId;
}
