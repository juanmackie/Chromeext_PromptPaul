/** @fileoverview Track safe block boundaries while streaming Markdown.
 * @module streamMarkdown */
export const STREAM_MARKDOWN_MAX_TAIL_CHARS = 2_000;
const LIST_ITEM_LINE_PATTERN = /^[ \t]{0,3}(?:[-*+]|\d+[.)])(?:[ \t]|$)/u;
const INDENTED_LINE_PATTERN = /^[ \t]+\S/u;
const FENCE_LINE_PATTERN = /^( {0,3})(`{3,}|~{3,})(.*)$/u;
const HTML_TAG_START_PATTERN = /<[A-Za-z/!?]/u;
const REFERENCE_DEF_MARKER_PATTERN = /\]:/u;
const BLANK_BLOCK_LINE_PATTERN = /^ *$/u;
const LONE_CR_PATTERN = /\r(?!\n)/u;
function isValidOpeningFence(fence) {
  return !(fence[2][0] === '`' && fence[3].includes('`'));
}
function stripContainerPrefixes(line) {
  let text = line;
  for (let pass = 0; pass < 32; pass += 1) {
    const next = text.replace(/^[ \t]{0,3}(?:>[ \t]?|(?:[-*+]|\d+[.)])(?:[ \t]+|$))/u, '');
    if (next === text) return text.replace(/^[ \t]{0,3}/u, '');
    text = next;
  }
  return null;
}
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
    unsafeBlockSplit: false,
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
    if (!inFence) {
      if (fence && isValidOpeningFence(fence)) {
        if (fence[1]) state.unsafeBlockSplit = true;
        inFence = true;
        fenceChar = fence[2][0];
        fenceLength = fence[2].length;
      }
    } else if (
      fence &&
      fence[2][0] === fenceChar &&
      fence[2].length >= fenceLength &&
      /^\s*$/u.test(fence[3])
    ) {
      inFence = false;
      fenceChar = '';
      fenceLength = 0;
      fenceClosed = true;
      closedFenceThisLine = true;
    }
    const boundaryState = { inFence, fenceChar, fenceLength };
    if (newline + 1 === trimBoundaryPosition) trimBoundaryState = boundaryState;
    const blankLine = BLANK_BLOCK_LINE_PATTERN.test(line) && lineStart > 0;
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
      state.unsafeBlockSplit = true;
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
      fence[2][0] === state.fenceChar &&
      fence[2].length >= state.fenceLength &&
      /^\s*$/u.test(fence[3])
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
  state.unsafeBlockSplit = false;
  state.fencePendingLine = '';
  state.fenceScanTracked = false;
  return advanceStreamingMarkdown(state, accumulatedText);
}
function parseMarkdownFragment({ markdown, renderMarkdown, documentRef, DOMParserCtor }) {
  const parsed = new DOMParserCtor().parseFromString(renderMarkdown(markdown), 'text/html');
  const fragment = documentRef.createDocumentFragment();
  for (const node of parsed.body.childNodes) {
    fragment.appendChild(documentRef.importNode(node, true));
  }
  return fragment;
}
// Reuse is only safe when every commit boundary (a pure-space blank line or a closed top-level
// fence) is a real block boundary in marked's whole-document parse. Reject documents whose
// blocks can interact across those boundaries:
// - reference/footnote definitions (`]:`) and raw HTML (`<tag`, `</`, `<!--`, `<?`, `<![`)
//   anywhere outside a tracked fenced code block, including multi-line labels and inline tags
// - fences hidden behind container prefixes (streaming only tracks top-level fences)
// - list or indented-code continuation across blank lines (list looseness and block grouping)
// - whitespace-only lines that are not pure spaces (tab-delimited table rows) and lone CRs
// Backtick fences with a backtick in the info string are not fences in CommonMark, so both
// streaming boundaries and this scan track them as ordinary lines.
function hasCrossBlockMarkdownHazard(markdown) {
  const source = String(markdown || '');
  if (LONE_CR_PATTERN.test(source)) return true;
  const lines = source.split('\n').map((line) => line.replace(/\r$/u, ''));
  let fenceChar = '';
  let fenceLength = 0;
  let blockHasList = false;
  let blockEndsIndented = false;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const fence = FENCE_LINE_PATTERN.exec(line);
    if (fenceChar) {
      if (
        fence &&
        fence[2][0] === fenceChar &&
        fence[2].length >= fenceLength &&
        /^\s*$/u.test(fence[3])
      ) {
        fenceChar = '';
        fenceLength = 0;
      }
      blockHasList = false;
      blockEndsIndented = false;
      continue;
    }
    if (fence && isValidOpeningFence(fence)) {
      fenceChar = fence[2][0];
      fenceLength = fence[2].length;
      blockHasList = false;
      blockEndsIndented = false;
      continue;
    }
    const candidate = stripContainerPrefixes(line);
    if (REFERENCE_DEF_MARKER_PATTERN.test(line) || HTML_TAG_START_PATTERN.test(line)) {
      return true;
    }
    if (candidate === null) return true;
    if (line.trim() === '' && !BLANK_BLOCK_LINE_PATTERN.test(line)) return true;
    if (!fence && /^(?:`{3,}|~{3,})/u.test(candidate)) return true;
    if (!BLANK_BLOCK_LINE_PATTERN.test(line)) {
      if (LIST_ITEM_LINE_PATTERN.test(line)) blockHasList = true;
      blockEndsIndented = INDENTED_LINE_PATTERN.test(line);
      continue;
    }
    let nextIndex = index + 1;
    while (nextIndex < lines.length && BLANK_BLOCK_LINE_PATTERN.test(lines[nextIndex])) nextIndex++;
    if (nextIndex < lines.length) {
      const nextLine = lines[nextIndex];
      const nextContinues =
        LIST_ITEM_LINE_PATTERN.test(nextLine) || INDENTED_LINE_PATTERN.test(nextLine);
      if (nextContinues && (blockHasList || blockEndsIndented)) return true;
    }
    blockHasList = false;
    blockEndsIndented = false;
    index = nextIndex - 1;
  }
  return false;
}
export function canReuseStreamedMarkdownDom(state, accumulatedText) {
  if (!state || state.needsFullRender || state.unsafeBlockSplit) return false;
  if (!state.renderedElement) return false;
  if (state.tailElement && state.tailElement.parentElement !== state.renderedElement) return false;
  return !hasCrossBlockMarkdownHazard(accumulatedText);
}
export function finalizeStreamedMarkdownDom(input) {
  const { element, state, renderMarkdown, documentRef, DOMParserCtor } = input;
  const tailElement = state.tailElement;
  if (!tailElement) return true;
  if (tailElement.parentElement !== element) return false;
  if (state.inFence || tailElement.tagName === 'PRE') {
    if (typeof DOMParserCtor !== 'function' || !documentRef) return false;
    tailElement.replaceWith(
      parseMarkdownFragment({
        markdown: state.tail,
        renderMarkdown,
        documentRef,
        DOMParserCtor,
      })
    );
  } else {
    tailElement.replaceWith(...tailElement.childNodes);
  }
  state.tailElement = null;
  state.renderedTailText = '';
  return true;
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
    element.appendChild(
      parseMarkdownFragment({
        markdown: update.committed,
        renderMarkdown,
        documentRef,
        DOMParserCtor,
      })
    );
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
