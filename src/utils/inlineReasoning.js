/** @fileoverview Incremental parser that separates inline reasoning tags from answer text. An open tag only counts as reasoning when it starts the answer or after a genuine reasoning block was already seen.
 * @module inlineReasoning */
const OPEN_TAGS = ['<thinking>', '<think>'];
const CLOSE_TAGS = ['</thinking>', '</think>'];
const PARTIAL_TAG = Symbol('partialTag');
const NON_WHITESPACE_GLOBAL = /\S/g;
const NON_WHITESPACE = /\S/;
const OPEN_TAG_START_PATTERN = /<[tT]/;
const CLOSE_TAG_START_PATTERN = /<\//;
function lowerAsciiCode(code) {
  if (code >= 65 && code <= 90) return code + 32;
  return code === 0x212a ? 107 : code;
}
function matchTagOrPartial(buffer, start, tags) {
  const remaining = buffer.length - start;
  let partial = false;
  for (let index = 0; index < tags.length; index += 1) {
    const tag = tags[index];
    if (remaining >= tag.length) {
      let matched = true;
      for (let cursor = 0; cursor < tag.length; cursor += 1) {
        if (lowerAsciiCode(buffer.charCodeAt(start + cursor)) !== tag.charCodeAt(cursor)) {
          matched = false;
          break;
        }
      }
      if (matched) return tag;
    } else if (!partial) {
      let prefix = true;
      for (let cursor = 0; cursor < remaining; cursor += 1) {
        if (lowerAsciiCode(buffer.charCodeAt(start + cursor)) !== tag.charCodeAt(cursor)) {
          prefix = false;
          break;
        }
      }
      if (prefix) partial = true;
    }
  }
  return partial ? PARTIAL_TAG : null;
}
function rangeHasNonWhitespace(text, start, end) {
  if (start >= end) return false;
  NON_WHITESPACE_GLOBAL.lastIndex = start;
  const match = NON_WHITESPACE_GLOBAL.exec(text);
  return match !== null && match.index < end;
}
export function createThinkParser() {
  let inThink = false;
  let sawThink = false;
  let started = false;
  let pending = '';
  function push(text) {
    if (!text) return { content: '', reasoning: '' };
    const value = typeof text === 'string' ? text : String(text);
    if (!pending) {
      if (!inThink && started && !sawThink) return { content: value, reasoning: '' };
      const firstLt = value.indexOf('<');
      if (firstLt === -1) {
        if (inThink) return { content: '', reasoning: value };
        if (!started && NON_WHITESPACE.test(value)) started = true;
        return { content: value, reasoning: '' };
      }
      const lastCode = value.charCodeAt(value.length - 1);
      if (inThink) {
        if (!CLOSE_TAG_START_PATTERN.test(value) && lastCode !== 60) {
          return { content: '', reasoning: value };
        }
      } else if ((sawThink || !started) && lastCode !== 60) {
        if (!OPEN_TAG_START_PATTERN.test(value)) {
          if (!started) started = true;
          return { content: value, reasoning: '' };
        }
      }
    }
    const buf = pending ? pending + value : value;
    pending = '';
    let content = '';
    let reasoning = '';
    let runStart = 0;
    let index = 0;
    const length = buf.length;
    while (index < length) {
      const lt = buf.indexOf('<', index);
      if (lt === -1) {
        if (inThink) {
          reasoning += buf.slice(runStart, length);
        } else {
          if (!started && rangeHasNonWhitespace(buf, runStart, length)) started = true;
          content += buf.slice(runStart, length);
        }
        break;
      }
      if (!inThink && !started && rangeHasNonWhitespace(buf, runStart, lt)) started = true;
      if (!inThink && started && !sawThink) {
        content += buf.slice(runStart);
        break;
      }
      const tags = inThink ? CLOSE_TAGS : OPEN_TAGS;
      const tagMatch = matchTagOrPartial(buf, lt, tags);
      if (tagMatch === PARTIAL_TAG) {
        if (inThink) reasoning += buf.slice(runStart, lt);
        else content += buf.slice(runStart, lt);
        pending = buf.slice(lt);
        break;
      }
      if (tagMatch !== null) {
        if (inThink) {
          reasoning += buf.slice(runStart, lt);
          inThink = false;
        } else {
          content += buf.slice(runStart, lt);
          inThink = true;
          sawThink = true;
        }
        runStart = lt + tagMatch.length;
        index = runStart;
        continue;
      }
      if (!inThink && !started) started = true;
      index = lt + 1;
    }
    return { content, reasoning };
  }
  function flush() {
    const out = { content: '', reasoning: '' };
    if (pending) {
      if (inThink) out.reasoning = pending;
      else out.content = pending;
      pending = '';
    }
    return out;
  }
  return {
    push,
    flush,
    get inThink() {
      return inThink;
    },
    get sawThink() {
      return sawThink;
    },
  };
}
