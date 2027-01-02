/** @fileoverview Track safe block boundaries while streaming Markdown.
 * @module streamMarkdown */
export const STREAM_MARKDOWN_MAX_TAIL_CHARS = 2_000;
const LONE_CR_PATTERN = /\r(?!\n)/u;
function isJsWhitespaceCode(code) {
  if (code <= 0x20) return code === 0x20 || (code >= 0x09 && code <= 0x0d);
  if (code < 0x80) return false;
  return (
    code === 0xa0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  );
}
function lineEndExcludingCr(source, start, end) {
  return end > start && source.charCodeAt(end - 1) === 13 ? end - 1 : end;
}
function isBlankSpaceRange(source, start, end) {
  for (let index = start; index < end; index += 1) {
    if (source.charCodeAt(index) !== 32) return false;
  }
  return true;
}
function isWhitespaceRange(source, start, end) {
  for (let index = start; index < end; index += 1) {
    if (!isJsWhitespaceCode(source.charCodeAt(index))) return false;
  }
  return true;
}
function matchFenceLine(source, start, end) {
  let position = start;
  let indent = 0;
  while (position < end && source.charCodeAt(position) === 32) {
    indent += 1;
    if (indent > 3) return null;
    position += 1;
  }
  if (position >= end) return null;
  const code = source.charCodeAt(position);
  if (code !== 96 && code !== 126) return null;
  let fenceEnd = position + 1;
  while (fenceEnd < end && source.charCodeAt(fenceEnd) === code) fenceEnd += 1;
  const length = fenceEnd - position;
  if (length < 3) return null;
  for (let index = fenceEnd; index < end; index += 1) {
    const restCode = source.charCodeAt(index);
    if (restCode === 13 || restCode === 0x2028 || restCode === 0x2029) return null;
  }
  return {
    indent,
    char: code === 96 ? '`' : '~',
    length,
    restStart: fenceEnd,
    restEnd: end,
  };
}
function isValidOpeningFenceLine(source, fence) {
  if (fence.char !== '`') return true;
  const backtick = source.indexOf('`', fence.restStart);
  return backtick === -1 || backtick >= fence.restEnd;
}
function isListItemLineRange(source, start, end) {
  let position = start;
  let leading = 0;
  while (position < end && leading < 3) {
    const code = source.charCodeAt(position);
    if (code !== 32 && code !== 9) break;
    position += 1;
    leading += 1;
  }
  if (position >= end) return false;
  const code = source.charCodeAt(position);
  if (code === 45 || code === 42 || code === 43) {
    position += 1;
  } else if (code >= 48 && code <= 57) {
    position += 1;
    while (position < end) {
      const digit = source.charCodeAt(position);
      if (digit < 48 || digit > 57) break;
      position += 1;
    }
    if (position >= end) return false;
    const punctuation = source.charCodeAt(position);
    if (punctuation !== 46 && punctuation !== 41) return false;
    position += 1;
  } else {
    return false;
  }
  if (position >= end) return true;
  const next = source.charCodeAt(position);
  return next === 32 || next === 9;
}
function isIndentedLineRange(source, start, end) {
  if (start >= end) return false;
  const first = source.charCodeAt(start);
  if (first !== 32 && first !== 9) return false;
  let position = start + 1;
  while (position < end) {
    const code = source.charCodeAt(position);
    if (code !== 32 && code !== 9) break;
    position += 1;
  }
  return position < end && !isJsWhitespaceCode(source.charCodeAt(position));
}
function stripContainerPrefixEnd(source, start, end) {
  let position = start;
  for (let pass = 0; pass < 32; pass += 1) {
    let probe = position;
    let leading = 0;
    while (probe < end && leading < 3) {
      const code = source.charCodeAt(probe);
      if (code !== 32 && code !== 9) break;
      probe += 1;
      leading += 1;
    }
    let matchedEnd = -1;
    if (probe < end) {
      const code = source.charCodeAt(probe);
      if (code === 62) {
        matchedEnd = probe + 1;
        if (matchedEnd < end) {
          const next = source.charCodeAt(matchedEnd);
          if (next === 32 || next === 9) matchedEnd += 1;
        }
      } else {
        let after = -1;
        if (code === 45 || code === 42 || code === 43) {
          after = probe + 1;
        } else if (code >= 48 && code <= 57) {
          let digit = probe + 1;
          while (digit < end) {
            const value = source.charCodeAt(digit);
            if (value < 48 || value > 57) break;
            digit += 1;
          }
          if (digit < end) {
            const punctuation = source.charCodeAt(digit);
            if (punctuation === 46 || punctuation === 41) after = digit + 1;
          }
        }
        if (after >= 0) {
          if (after === end) {
            matchedEnd = after;
          } else {
            const next = source.charCodeAt(after);
            if (next === 32 || next === 9) {
              while (after < end) {
                const value = source.charCodeAt(after);
                if (value !== 32 && value !== 9) break;
                after += 1;
              }
              matchedEnd = after;
            }
          }
        }
      }
    }
    if (matchedEnd < 0) {
      let stripped = position;
      let count = 0;
      while (stripped < end && count < 3) {
        const code = source.charCodeAt(stripped);
        if (code !== 32 && code !== 9) break;
        stripped += 1;
        count += 1;
      }
      return stripped;
    }
    position = matchedEnd;
  }
  return -1;
}
function hasReferenceOrHtmlStart(source, start, end) {
  for (let index = start; index < end; index += 1) {
    const code = source.charCodeAt(index);
    if (code === 93) {
      if (index + 1 < end && source.charCodeAt(index + 1) === 58) return true;
    } else if (code === 60 && index + 1 < end) {
      const next = source.charCodeAt(index + 1);
      if (
        (next >= 65 && next <= 90) ||
        (next >= 97 && next <= 122) ||
        next === 47 ||
        next === 33 ||
        next === 63
      ) {
        return true;
      }
    }
  }
  return false;
}
function hasFenceStartRange(source, start, end) {
  if (start >= end) return false;
  const code = source.charCodeAt(start);
  if (code !== 96 && code !== 126) return false;
  let count = 0;
  while (start + count < end && source.charCodeAt(start + count) === code) count += 1;
  return count >= 3;
}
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
    unsafeBlockSplit: false,
    fencePendingLine: '',
    fenceScanTracked: false,
    tailPlain: false,
    tailPlainLineStart: 0,
    tailPlainNewlines: [],
    tailScanOffset: 0,
    lineScanRescan: false,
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
  state.tailScanOffset = 0;
  state.lineScanRescan = true;
}
export function advanceStreamingMarkdown(state, text) {
  const delta = String(text ?? '');
  if (state.tailPlain) return advancePlainStreamingMarkdown(state, delta);
  clearPlainTailState(state);
  const tail = state.tail || '';
  const tailLength = tail.length;
  const input = `${tail}${delta}`;
  const inputLength = input.length;
  const scanWholeInput = Boolean(state.lineScanRescan) && tailLength > 0;
  let inFence = scanWholeInput ? Boolean(state.tailInFence) : Boolean(state.inFence);
  let fenceChar = scanWholeInput ? state.tailFenceChar || '' : state.fenceChar || '';
  let fenceLength = scanWholeInput
    ? Math.max(0, Number(state.tailFenceLength) || 0)
    : Math.max(0, Number(state.fenceLength) || 0);
  let committedInFence = Boolean(state.tailInFence);
  let committedFenceChar = state.tailFenceChar || '';
  let committedFenceLength = Math.max(0, Number(state.tailFenceLength) || 0);
  let committedIndex = 0;
  let fenceClosed = false;
  const lineScanOffset = scanWholeInput ? 0 : Math.max(0, Number(state.tailScanOffset) || 0);
  let lineStart = lineScanOffset;
  let deltaSearchFrom = 0;
  let newline;
  if (scanWholeInput) {
    newline = input.indexOf('\n', lineStart);
  } else {
    const position = delta.indexOf('\n', deltaSearchFrom);
    if (position >= 0) {
      deltaSearchFrom = position + 1;
      newline = tailLength + position;
    } else {
      newline = -1;
    }
  }
  const hasAnyNewline = lineScanOffset > 0 || newline >= 0;
  const trimBoundaryPosition = hasAnyNewline
    ? input.lastIndexOf('\n', inputLength - STREAM_MARKDOWN_MAX_TAIL_CHARS) + 1
    : 0;
  let trimBoundaryState = null;
  while (newline >= 0) {
    const lineEnd = lineEndExcludingCr(input, lineStart, newline);
    const firstCode = lineStart < lineEnd ? input.charCodeAt(lineStart) : -1;
    if (firstCode !== -1 && firstCode !== 32 && firstCode !== 96 && firstCode !== 126) {
      if (newline + 1 === trimBoundaryPosition) {
        trimBoundaryState = { inFence, fenceChar, fenceLength };
      }
    } else {
      const currentLineStart = lineStart;
      let closedFenceThisLine = false;
      const fence = matchFenceLine(input, lineStart, lineEnd);
      if (!inFence) {
        if (fence && isValidOpeningFenceLine(input, fence)) {
          if (fence.indent > 0) state.unsafeBlockSplit = true;
          inFence = true;
          fenceChar = fence.char;
          fenceLength = fence.length;
        }
      } else if (
        fence &&
        fence.char === fenceChar &&
        fence.length >= fenceLength &&
        isWhitespaceRange(input, fence.restStart, fence.restEnd)
      ) {
        inFence = false;
        fenceChar = '';
        fenceLength = 0;
        fenceClosed = true;
        closedFenceThisLine = true;
      }
      if (newline + 1 === trimBoundaryPosition) {
        trimBoundaryState = { inFence, fenceChar, fenceLength };
      }
      const blankLine = isBlankSpaceRange(input, lineStart, lineEnd) && currentLineStart > 0;
      if ((!inFence && blankLine) || closedFenceThisLine) {
        committedIndex = newline + 1;
        committedInFence = inFence;
        committedFenceChar = fenceChar;
        committedFenceLength = fenceLength;
      }
    }
    lineStart = newline + 1;
    if (scanWholeInput) {
      newline = input.indexOf('\n', lineStart);
    } else {
      const position = delta.indexOf('\n', deltaSearchFrom);
      if (position >= 0) {
        deltaSearchFrom = position + 1;
        newline = tailLength + position;
      } else {
        newline = -1;
      }
    }
  }
  state.lineScanRescan = false;
  if (hasAnyNewline && inputLength - committedIndex > STREAM_MARKDOWN_MAX_TAIL_CHARS && !inFence) {
    const boundary = input.lastIndexOf('\n', inputLength - STREAM_MARKDOWN_MAX_TAIL_CHARS);
    const boundaryPosition = boundary + 1;
    if (boundary >= committedIndex && boundaryPosition > committedIndex) {
      committedIndex = boundaryPosition;
      if (boundaryPosition === trimBoundaryPosition) {
        if (!trimBoundaryState) {
          trimBoundaryState = { inFence: false, fenceChar: '', fenceLength: 0 };
        }
        committedInFence = trimBoundaryState.inFence;
        committedFenceChar = trimBoundaryState.fenceChar;
        committedFenceLength = trimBoundaryState.fenceLength;
      }
      state.unsafeBlockSplit = true;
    }
  }
  const remainder = committedIndex === 0 ? input : input.slice(committedIndex);
  state.tail = remainder;
  state.tailInFence = committedInFence;
  state.tailFenceChar = committedFenceChar;
  state.tailFenceLength = committedFenceLength;
  state.inFence = inFence;
  state.fenceChar = fenceChar;
  state.fenceLength = fenceLength;
  state.fencePendingLine = '';
  state.fenceScanTracked = false;
  clearPlainTailState(state);
  if (!inFence && remainder.length > STREAM_MARKDOWN_PLAIN_TAIL_THRESHOLD) {
    state.tailPlain = true;
    state.tailPlainLineStart = Math.max(0, lineStart - committedIndex);
    const plainNewlines = [];
    const firstRelative = Math.max(0, remainder.length - STREAM_MARKDOWN_MAX_TAIL_CHARS + 1);
    for (
      let position = remainder.indexOf('\n', firstRelative);
      position >= 0;
      position = remainder.indexOf('\n', position + 1)
    ) {
      plainNewlines.push({ position, inFence: false, fenceChar: '', fenceLength: 0 });
    }
    state.tailPlainNewlines = plainNewlines;
  } else {
    state.tailScanOffset = Math.max(0, lineStart - committedIndex);
  }
  return {
    committed: committedIndex === 0 ? '' : input.slice(0, committedIndex),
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
  let newline = text.indexOf('\n');
  while (newline >= 0) {
    if (linePrefix) {
      const combined = `${linePrefix}${text.slice(searchFrom, newline)}`;
      const lineEnd = lineEndExcludingCr(combined, 0, combined.length);
      const fence = matchFenceLine(combined, 0, lineEnd);
      if (
        fence &&
        fence.char === state.fenceChar &&
        fence.length >= state.fenceLength &&
        isWhitespaceRange(combined, fence.restStart, fence.restEnd)
      ) {
        return { closesFence: true };
      }
    } else {
      const lineEnd = lineEndExcludingCr(text, searchFrom, newline);
      const fence = matchFenceLine(text, searchFrom, lineEnd);
      if (
        fence &&
        fence.char === state.fenceChar &&
        fence.length >= state.fenceLength &&
        isWhitespaceRange(text, fence.restStart, fence.restEnd)
      ) {
        return { closesFence: true };
      }
    }
    searchFrom = newline + 1;
    linePrefix = '';
    lastNewline = newline;
    newline = text.indexOf('\n', searchFrom);
  }
  return {
    closesFence: false,
    nextPending: lastNewline >= 0 ? text.slice(lastNewline + 1) : `${pending}${text}`,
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
    const lineEnd = lineEndExcludingCr(tail, lineStart, newline);
    let closedFenceThisLine = false;
    const fence = matchFenceLine(tail, lineStart, lineEnd);
    if (!inFence) {
      if (fence && isValidOpeningFenceLine(tail, fence)) {
        if (fence.indent > 0) state.unsafeBlockSplit = true;
        inFence = true;
        fenceChar = fence.char;
        fenceLength = fence.length;
      }
    } else if (
      fence &&
      fence.char === fenceChar &&
      fence.length >= fenceLength &&
      isWhitespaceRange(tail, fence.restStart, fence.restEnd)
    ) {
      inFence = false;
      fenceChar = '';
      fenceLength = 0;
      fenceClosed = true;
      closedFenceThisLine = true;
    }
    const boundaryState = { inFence, fenceChar, fenceLength };
    newlines.push({
      position: newline,
      inFence,
      fenceChar,
      fenceLength,
    });
    const blankLine = isBlankSpaceRange(tail, lineStart, lineEnd) && lineStart > 0;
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
      state.unsafeBlockSplit = true;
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
  state.unsafeBlockSplit = false;
  state.fencePendingLine = '';
  state.fenceScanTracked = false;
  state.tailScanOffset = 0;
  state.lineScanRescan = false;
  clearPlainTailState(state);
  state.tailScanOffset = 0;
  state.lineScanRescan = false;
  state.renderedPlainTailLength = 0;
  return advanceStreamingMarkdown(state, accumulatedText);
}
const domParsersByConstructor = new WeakMap();
function getDomParser(DOMParserCtor) {
  let parser = domParsersByConstructor.get(DOMParserCtor);
  if (!parser) {
    parser = new DOMParserCtor();
    domParsersByConstructor.set(DOMParserCtor, parser);
  }
  return parser;
}
function parseMarkdownFragment({ markdown, renderMarkdown, documentRef, DOMParserCtor }) {
  const parsed = getDomParser(DOMParserCtor).parseFromString(renderMarkdown(markdown), 'text/html');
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
  const length = source.length;
  if (length === 0) return false;
  if (source.indexOf('\r') !== -1 && LONE_CR_PATTERN.test(source)) return true;
  let fenceChar = '';
  let fenceLength = 0;
  let blockHasList = false;
  let blockEndsIndented = false;
  const hasReferenceOrHtmlMarker = source.indexOf(']') !== -1 || source.indexOf('<') !== -1;
  let position = 0;
  while (position < length) {
    const newline = source.indexOf('\n', position);
    const rawEnd = newline === -1 ? length : newline;
    const lineEnd = lineEndExcludingCr(source, position, rawEnd);
    const nextStart = newline === -1 ? length : newline + 1;
    const fence = matchFenceLine(source, position, lineEnd);
    if (fenceChar) {
      if (
        fence &&
        fence.char === fenceChar &&
        fence.length >= fenceLength &&
        isWhitespaceRange(source, fence.restStart, fence.restEnd)
      ) {
        fenceChar = '';
        fenceLength = 0;
      }
      blockHasList = false;
      blockEndsIndented = false;
      position = nextStart;
      continue;
    }
    if (fence && isValidOpeningFenceLine(source, fence)) {
      fenceChar = fence.char;
      fenceLength = fence.length;
      blockHasList = false;
      blockEndsIndented = false;
      position = nextStart;
      continue;
    }
    if (hasReferenceOrHtmlMarker && hasReferenceOrHtmlStart(source, position, lineEnd)) {
      return true;
    }
    const firstCode = position < lineEnd ? source.charCodeAt(position) : -1;
    const structuredStart =
      firstCode === 32 ||
      firstCode === 9 ||
      firstCode === 62 ||
      firstCode === 45 ||
      firstCode === 42 ||
      firstCode === 43 ||
      (firstCode >= 48 && firstCode <= 57);
    if (
      !structuredStart &&
      firstCode > 32 &&
      firstCode < 127 &&
      firstCode !== 96 &&
      firstCode !== 126
    ) {
      blockEndsIndented = false;
      position = nextStart;
      continue;
    }
    const candidateEnd = stripContainerPrefixEnd(source, position, lineEnd);
    if (candidateEnd === -1) return true;
    const blankSpace = isBlankSpaceRange(source, position, lineEnd);
    if (!blankSpace && isWhitespaceRange(source, position, lineEnd)) return true;
    if (!fence && hasFenceStartRange(source, candidateEnd, lineEnd)) return true;
    if (!blankSpace) {
      if (isListItemLineRange(source, position, lineEnd)) blockHasList = true;
      blockEndsIndented = isIndentedLineRange(source, position, lineEnd);
      position = nextStart;
      continue;
    }
    let nextPosition = nextStart;
    let nextLineStart = -1;
    let nextLineEnd = -1;
    while (nextPosition < length) {
      const nextNewline = source.indexOf('\n', nextPosition);
      const nextRawEnd = nextNewline === -1 ? length : nextNewline;
      const nextEffectiveEnd = lineEndExcludingCr(source, nextPosition, nextRawEnd);
      if (!isBlankSpaceRange(source, nextPosition, nextEffectiveEnd)) {
        nextLineStart = nextPosition;
        nextLineEnd = nextEffectiveEnd;
        break;
      }
      nextPosition = nextNewline === -1 ? length : nextNewline + 1;
    }
    if (nextLineStart !== -1) {
      const nextContinues =
        isListItemLineRange(source, nextLineStart, nextLineEnd) ||
        isIndentedLineRange(source, nextLineStart, nextLineEnd);
      if (nextContinues && (blockHasList || blockEndsIndented)) return true;
      position = nextLineStart;
    } else {
      position = length;
    }
    blockHasList = false;
    blockEndsIndented = false;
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
    syncFenceIncrementalState(state, update);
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
      state.tailScanOffset = state.tail.length - scan.nextPending.length;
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
    state.renderedTailText = '';
    state.renderedPlainTailLength = 0;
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
