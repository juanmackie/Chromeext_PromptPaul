/** @fileoverview Track safe block boundaries while streaming Markdown.
 * @module streamMarkdown */
export const STREAM_MARKDOWN_MAX_TAIL_CHARS = 2_000;
// Oversized non-fence tails (for example a single long line without blank-line
// or fence commit boundaries) switch to incremental plain-text rendering so
// padded deltas never re-parse a growing tail. While streaming above this
// threshold the unfinished tail is shown literally; the terminal
// renderMarkdownInto call restores exact rendered Markdown on completion.
export const STREAM_MARKDOWN_PLAIN_TAIL_THRESHOLD = 8_192;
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
    tailPlain: false,
    tailPlainLineStart: 0,
    tailPlainNewlines: [],
    renderedPlainTailLength: 0,
  };
}
function clearPlainTailState(state) {
  if (
    !state.tailPlain &&
    state.tailPlainLineStart === 0 &&
    (!state.tailPlainNewlines || state.tailPlainNewlines.length === 0)
  ) {
    return;
  }
  state.tailPlain = false;
  state.tailPlainLineStart = 0;
  state.tailPlainNewlines = [];
}
export function advanceStreamingMarkdown(state, text) {
  const delta = String(text ?? '');
  if (state.tailPlain) return advancePlainStreamingMarkdown(state, delta);
  const input = `${state.tail || ''}${delta}`;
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
  const trackPlainNewlines = input.length > STREAM_MARKDOWN_PLAIN_TAIL_THRESHOLD;
  const plainNewlineLimit = input.length - STREAM_MARKDOWN_MAX_TAIL_CHARS;
  let plainNewlineEntries = null;
  for (let newline = input.indexOf('\n'); newline >= 0; newline = input.indexOf('\n', lineStart)) {
    const line = input.slice(lineStart, newline).replace(/\r$/u, '');
    let closedFenceThisLine = false;
    const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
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
    if (trackPlainNewlines && !inFence && newline > plainNewlineLimit) {
      (plainNewlineEntries ||= []).push({
        position: newline,
        inFence,
        fenceChar,
        fenceLength,
      });
    }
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
  clearPlainTailState(state);
  if (!inFence && remainder.length > STREAM_MARKDOWN_PLAIN_TAIL_THRESHOLD) {
    state.tailPlain = true;
    state.tailPlainLineStart = Math.max(0, lineStart - committedIndex);
    if (plainNewlineEntries) {
      state.tailPlainNewlines = plainNewlineEntries
        .filter((entry) => entry.position >= committedIndex)
        .map((entry) => ({
          position: entry.position - committedIndex,
          inFence: entry.inFence,
          fenceChar: entry.fenceChar,
          fenceLength: entry.fenceLength,
        }));
    }
  }
  return {
    committed: input.slice(0, committedIndex),
    tail: remainder,
    inFence,
    fenceClosed,
  };
}
function advancePlainStreamingMarkdown(state, delta) {
  if (!delta) {
    return {
      committed: '',
      tail: state.tail || '',
      inFence: Boolean(state.inFence),
      fenceClosed: false,
    };
  }
  const previousLength = (state.tail || '').length;
  state.tail = `${state.tail || ''}${delta}`;
  const tail = state.tail;
  const tailLength = tail.length;
  let inFence = Boolean(state.inFence);
  let fenceChar = state.fenceChar || '';
  let fenceLength = Math.max(0, Number(state.fenceLength) || 0);
  let lineStart = Math.max(0, Number(state.tailPlainLineStart) || 0);
  const newlines = state.tailPlainNewlines || [];
  let committedIndex = 0;
  let committedState = null;
  let fenceClosed = false;
  let deltaNewline = delta.indexOf('\n');
  while (deltaNewline >= 0) {
    const newline = previousLength + deltaNewline;
    const line = tail.slice(lineStart, newline).replace(/\r$/u, '');
    let closedFenceThisLine = false;
    const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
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
    newlines.push({
      position: newline,
      inFence,
      fenceChar,
      fenceLength,
    });
    const blankLine = !line.trim() && lineStart > 0;
    if ((!inFence && blankLine) || closedFenceThisLine) {
      committedIndex = newline + 1;
      committedState = boundaryState;
    }
    lineStart = newline + 1;
    deltaNewline = delta.indexOf('\n', deltaNewline + 1);
  }
  if (tailLength - committedIndex > STREAM_MARKDOWN_MAX_TAIL_CHARS && !inFence) {
    const limit = tailLength - STREAM_MARKDOWN_MAX_TAIL_CHARS;
    let candidate = null;
    for (let index = newlines.length - 1; index >= 0; index -= 1) {
      if (newlines[index].position <= limit) {
        candidate = newlines[index];
        break;
      }
    }
    if (
      candidate &&
      candidate.position >= committedIndex &&
      candidate.position + 1 > committedIndex
    ) {
      committedIndex = candidate.position + 1;
      committedState = {
        inFence: candidate.inFence,
        fenceChar: candidate.fenceChar,
        fenceLength: candidate.fenceLength,
      };
    }
  }
  state.inFence = inFence;
  state.fenceChar = fenceChar;
  state.fenceLength = fenceLength;
  if (committedIndex === 0) {
    if (inFence) {
      clearPlainTailState(state);
    } else {
      state.tailPlain = true;
      state.tailPlainLineStart = lineStart;
      state.tailPlainNewlines = newlines;
    }
    return {
      committed: '',
      tail,
      inFence,
      fenceClosed,
    };
  }
  const committed = tail.slice(0, committedIndex);
  const remainder = tail.slice(committedIndex);
  state.tail = remainder;
  state.tailInFence = committedState.inFence;
  state.tailFenceChar = committedState.fenceChar;
  state.tailFenceLength = committedState.fenceLength;
  const remainingNewlines = newlines
    .filter((entry) => entry.position >= committedIndex)
    .map((entry) => ({
      position: entry.position - committedIndex,
      inFence: entry.inFence,
      fenceChar: entry.fenceChar,
      fenceLength: entry.fenceLength,
    }));
  clearPlainTailState(state);
  if (!inFence && remainder.length > STREAM_MARKDOWN_PLAIN_TAIL_THRESHOLD) {
    state.tailPlain = true;
    state.tailPlainLineStart = Math.max(0, lineStart - committedIndex);
    state.tailPlainNewlines = remainingNewlines;
  }
  return {
    committed,
    tail: remainder,
    inFence,
    fenceClosed,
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
  clearPlainTailState(state);
  state.renderedPlainTailLength = 0;
  return advanceStreamingMarkdown(state, accumulatedText);
}
function isPlainTailElement(tailElement) {
  return (
    typeof tailElement?.className === 'string' &&
    tailElement.className.includes('stream-md-tail-plain')
  );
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
  state.renderedPlainTailLength = 0;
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
      } else if (state.tailPlain) {
        tailElement.className = 'stream-md-tail stream-md-tail-plain';
        tailElement.appendChild(documentRef.createTextNode(update.tail));
        state.renderedPlainTailLength = update.tail.length;
      } else {
        tailElement.innerHTML = renderMarkdown(update.tail);
      }
      element.appendChild(tailElement);
      state.tailElement = tailElement;
    }
    state.needsFullRender = false;
  }
  state.renderedElement = element;
}
function renderPlainTail({ element, state, update, delta, documentRef }) {
  const tailElement = state.tailElement;
  if (!tailElement || tailElement.tagName !== 'DIV' || !isPlainTailElement(tailElement)) {
    tailElement?.remove();
    const plainElement = documentRef.createElement('div');
    plainElement.className = 'stream-md-tail stream-md-tail-plain';
    plainElement.appendChild(documentRef.createTextNode(update.tail));
    element.appendChild(plainElement);
    state.tailElement = plainElement;
    state.renderedTailText = '';
    state.renderedPlainTailLength = update.tail.length;
    return;
  }
  const previousLength = Math.max(0, Number(state.renderedPlainTailLength) || 0);
  const nextLength = update.tail.length;
  if (nextLength === previousLength) return;
  const appendedText = String(delta ?? '');
  if (appendedText && nextLength - previousLength === appendedText.length) {
    tailElement.appendChild(documentRef.createTextNode(appendedText));
  } else {
    tailElement.textContent = '';
    tailElement.appendChild(documentRef.createTextNode(update.tail));
  }
  state.renderedPlainTailLength = nextLength;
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
  const update = advanceStreamingMarkdown(state, delta);
  if (!state.renderedElement) {
    element.replaceChildren();
    state.renderedElement = element;
  }
  if (update.committed) {
    state.tailElement?.remove();
    state.tailElement = null;
    state.renderedTailText = '';
    state.renderedPlainTailLength = 0;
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
  if (state.tailPlain) {
    renderPlainTail({ element, state, update, delta, documentRef });
    return;
  }
  if (isPlainTailElement(state.tailElement)) {
    state.tailElement.remove();
    state.tailElement = null;
    state.renderedPlainTailLength = 0;
  }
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
