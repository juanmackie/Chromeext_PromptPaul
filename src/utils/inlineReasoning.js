/** @fileoverview Incremental parser that separates inline reasoning tags from answer text. An open tag only counts as reasoning when it starts the answer or after a genuine reasoning block was already seen.
 * @module inlineReasoning */
const OPEN_TAGS = ['<thinking>', '<think>'];
const CLOSE_TAGS = ['</thinking>', '</think>'];
export function createThinkParser() {
  let inThink = false;
  let sawThink = false;
  let started = false;
  let pending = '';
  function push(text) {
    let content = '';
    let reasoning = '';
    if (!text) return { content, reasoning };
    const buf = pending + text;
    pending = '';
    const emit = (part) => {
      if (inThink) {
        reasoning += part;
      } else {
        content += part;
        if (!started && /\S/.test(part)) started = true;
      }
    };
    let index = 0;
    while (index < buf.length) {
      const lt = buf.indexOf('<', index);
      if (lt === -1) {
        emit(buf.slice(index));
        break;
      }
      if (lt > index) emit(buf.slice(index, lt));
      if (!inThink && started && !sawThink) {
        emit(buf.slice(lt));
        break;
      }
      const tags = inThink ? CLOSE_TAGS : OPEN_TAGS;
      const remainder = buf.slice(lt);
      const lower = remainder.toLowerCase();
      const matched = tags.find((tag) => lower.startsWith(tag));
      if (matched) {
        if (inThink) inThink = false;
        else {
          inThink = true;
          sawThink = true;
        }
        index = lt + matched.length;
        continue;
      }
      const isPartial = tags.some((tag) => remainder.length < tag.length && tag.startsWith(lower));
      if (isPartial) {
        pending = remainder;
        break;
      }
      emit('<');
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
