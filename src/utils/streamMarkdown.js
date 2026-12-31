/** @fileoverview Track safe block boundaries while streaming Markdown.
 * @module streamMarkdown */
export const STREAM_MARKDOWN_MAX_TAIL_CHARS = 2_000;
const FENCE_LINE_PATTERN = /^ {0,3}(`{3,}|~{3,})(.*)$/u;
export function createStreamingMarkdownState() {
  return {
    tail: '',
    tailInFence: false,
    tailFenceChar: '',
    tailFenceLength: 0,
    inFence: false,
    fenceChar: '',
    fenceLength: 0,
    renderedElement: null,
    tailElement: null,
    needsFullRender: false,
    fencePendingLine: '',
    fenceScanTracked: false,
  };
}
export function advanceStreamingMarkdown(state, text) {
  const input = `${state.tail || ''}${String(text ?? '')}`;
  let inFence = Boolean(state.tailInFence);
  let fenceChar = state.tailFenceChar || '';
  let fenceLength = Math.max(0, Number(state.tailFenceLength) || 0);
  let committedIndex = 0;
  let committedState = { inFence, fenceChar, fenceLength };
  const trimBoundaryPosition =
    input.lastIndexOf('\n', input.length - STREAM_MARKDOWN_MAX_TAIL_CHARS) + 1;
  let trimBoundaryState = null;
  let fenceClosed = false;
  let lineStart = 0;
  for (let newline = input.indexOf('\n'); newline >= 0; newline = input.indexOf('\n', lineStart)) {
    const line = input.slice(lineStart, newline).replace(/\r$/u, '');
    let closedFenceThisLine = false;
    const fence = FENCE_LINE_PATTERN.exec(line);
    if (fence) {
      const marker = fence[1];
      if (!inFence) {
        inFence = true;
        fenceChar = marker[0];
        fenceLength = marker.length;
      } else if (
        marker[0] === fenceChar &&
        marker.length >= fenceLength &&
        /^\s*$/u.test(fence[2])
      ) {
        inFence = false;
        fenceChar = '';
        fenceLength = 0;
        fenceClosed = true;
        closedFenceThisLine = true;
      }
    }
    const boundaryState = { inFence, fenceChar, fenceLength };
    if (newline + 1 === trimBoundaryPosition) trimBoundaryState = boundaryState;
    const blankLine = !line.trim() && lineStart > 0;
    if ((!inFence && blankLine) || closedFenceThisLine) {
      committedIndex = newline + 1;
      committedState = boundaryState;
    }
    lineStart = newline + 1;
  }
  if (input.length - committedIndex > STREAM_MARKDOWN_MAX_TAIL_CHARS && !inFence) {
    const boundary = input.lastIndexOf('\n', input.length - STREAM_MARKDOWN_MAX_TAIL_CHARS);
    const boundaryPosition = boundary + 1;
    if (boundary >= committedIndex && boundaryPosition > committedIndex) {
      committedIndex = boundaryPosition;
      committedState =
        boundaryPosition === trimBoundaryPosition ? trimBoundaryState : committedState;
    }
  }
  const remainder = input.slice(committedIndex);
  state.tail = remainder;
  state.tailInFence = committedState.inFence;
  state.tailFenceChar = committedState.fenceChar;
  state.tailFenceLength = committedState.fenceLength;
  state.inFence = inFence;
  state.fenceChar = fenceChar;
  state.fenceLength = fenceLength;
  state.fencePendingLine = '';
  state.fenceScanTracked = false;
  return {
    committed: input.slice(0, committedIndex),
    tail: remainder,
    inFence,
    fenceClosed,
  };
}
function syncFenceIncrementalState(state, update) {
  if (!update.inFence) {
    state.fencePendingLine = '';
    state.fenceScanTracked = false;
    return;
  }
  const tail = update.tail || '';
  const lastNewline = tail.lastIndexOf('\n');
  state.fencePendingLine = lastNewline >= 0 ? tail.slice(lastNewline + 1) : tail;
  state.fenceScanTracked = true;
}
function scanOpenFenceDelta(state, text) {
  const pending = state.fencePendingLine || '';
  let linePrefix = pending;
  let searchFrom = 0;
  let lastNewline = -1;
  for (let newline = text.indexOf('\n'); newline >= 0; newline = text.indexOf('\n', searchFrom)) {
    const segment = text.slice(searchFrom, newline);
    const line = (linePrefix ? `${linePrefix}${segment}` : segment).replace(/\r$/u, '');
    const fence = FENCE_LINE_PATTERN.exec(line);
    if (
      fence &&
      fence[1][0] === state.fenceChar &&
      fence[1].length >= state.fenceLength &&
      /^\s*$/u.test(fence[2])
    ) {
      return { closesFence: true };
    }
    searchFrom = newline + 1;
    linePrefix = '';
    lastNewline = newline;
  }
  return {
    closesFence: false,
    nextPending: lastNewline >= 0 ? text.slice(lastNewline + 1) : `${pending}${text}`,
  };
}
function rescanAccumulatedText(state, accumulatedText) {
  state.tail = '';
  state.tailInFence = false;
  state.tailFenceChar = '';
  state.tailFenceLength = 0;
  state.inFence = false;
  state.fenceChar = '';
  state.fenceLength = 0;
  state.fencePendingLine = '';
  state.fenceScanTracked = false;
  return advanceStreamingMarkdown(state, accumulatedText);
}
function renderFullAccumulatedState({
  element,
  state,
  accumulatedText,
  renderMarkdown,
  documentRef,
  DOMParserCtor,
}) {
  const update = rescanAccumulatedText(state, accumulatedText);
  state.tailElement?.remove();
  state.tailElement = null;
  state.renderedTailText = '';
  if (typeof DOMParserCtor !== 'function' || !documentRef) {
    element.innerHTML = renderMarkdown(accumulatedText);
    state.needsFullRender = true;
  } else {
    element.innerHTML = renderMarkdown(update.committed);
    if (update.tail) {
      const tailElement = documentRef.createElement(update.inFence ? 'pre' : 'div');
      tailElement.className = 'stream-md-tail';
      if (update.inFence) {
        tailElement.textContent = update.tail;
        state.renderedTailText = update.tail;
      } else {
        tailElement.innerHTML = renderMarkdown(update.tail);
      }
      element.appendChild(tailElement);
      state.tailElement = tailElement;
    }
    syncFenceIncrementalState(state, update);
    state.needsFullRender = false;
  }
  state.renderedElement = element;
}
export function renderStreamingMarkdownDelta(input) {
  const {
    element,
    delta,
    state,
    renderMarkdown,
    documentRef,
    DOMParserCtor,
    hidden = false,
  } = input;
  if (!documentRef || typeof DOMParserCtor !== 'function') {
    renderFullAccumulatedState(input);
    return;
  }
  if (hidden) {
    state.needsFullRender = true;
    return;
  }
  if (
    state.needsFullRender ||
    (state.renderedElement && state.renderedElement !== element) ||
    (state.tailElement?.parentElement && state.tailElement.parentElement !== element)
  ) {
    renderFullAccumulatedState(input);
    return;
  }
  // Append the new delta while a fence stays open; closing lines fall through to a full advance.
  if (
    state.inFence &&
    state.fenceScanTracked &&
    state.renderedElement === element &&
    state.tailElement?.tagName === 'PRE' &&
    state.tailElement.parentElement === element &&
    state.tail === state.renderedTailText
  ) {
    const nextText = String(delta ?? '');
    if (!nextText) {
      state.tailElement.appendChild(documentRef.createTextNode(''));
      return;
    }
    const scan = scanOpenFenceDelta(state, nextText);
    if (!scan.closesFence) {
      state.tail = `${state.tail}${nextText}`;
      state.fencePendingLine = scan.nextPending;
      state.renderedTailText = state.tail;
      state.tailElement.appendChild(documentRef.createTextNode(nextText));
      return;
    }
  }
  const update = advanceStreamingMarkdown(state, delta);
  syncFenceIncrementalState(state, update);
  if (!state.renderedElement) {
    element.replaceChildren();
    state.renderedElement = element;
  }
  if (update.committed) {
    state.tailElement?.remove();
    state.tailElement = null;
    const parsed = new DOMParserCtor().parseFromString(
      renderMarkdown(update.committed),
      'text/html'
    );
    const fragment = documentRef.createDocumentFragment();
    for (const node of parsed.body.childNodes) {
      fragment.appendChild(documentRef.importNode(node, true));
    }
    element.appendChild(fragment);
  }
  if (!update.tail) return;
  if (update.inFence) {
    if (state.tailElement?.tagName !== 'PRE') {
      state.tailElement?.remove();
      state.tailElement = documentRef.createElement('pre');
      state.tailElement.className = 'stream-md-tail';
      state.renderedTailText = '';
      element.appendChild(state.tailElement);
    }
    const previousText = state.renderedTailText || '';
    if (update.tail.startsWith(previousText)) {
      state.tailElement.appendChild(
        documentRef.createTextNode(update.tail.slice(previousText.length))
      );
    } else {
      state.tailElement.textContent = update.tail;
    }
    state.renderedTailText = update.tail;
  } else {
    if (state.tailElement?.tagName === 'PRE') {
      state.tailElement.remove();
      state.tailElement = null;
    }
    if (!state.tailElement) {
      state.tailElement = documentRef.createElement('div');
      state.tailElement.className = 'stream-md-tail';
      element.appendChild(state.tailElement);
    }
    state.renderedTailText = '';
    state.tailElement.innerHTML = renderMarkdown(update.tail);
  }
}
