/** @fileoverview Bounded parsing of tool payloads that may wrap a JSON value in prose. */
/** @module ToolPayload */
export const TOOL_PAYLOAD_MAX_PARSE_ATTEMPTS = 64;
export const TOOL_PAYLOAD_MAX_PARSE_CHARS = 1_000_000;
const TOOL_PAYLOAD_MAX_LEFT_ATTEMPTS = 8;
const TOOL_PAYLOAD_MAX_LEFT_CHARS = 4_000_000;

function findTrailingJsonStart(text) {
  const stack = [];
  let inString = false;
  let escaped = false;
  let trailingStart = -1;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      // Raw newlines are invalid in JSON strings, so an unmatched prose quote
      // cannot hide a payload on a later line.
      else if (char === '"' || char === '\n' || char === '\r') inString = false;
      continue;
    }
    if (char === '"') {
      // Quotes outside any bracket are prose, not part of a JSON value.
      if (stack.length) inString = true;
      continue;
    }
    if (char === '{' || char === '[') {
      stack.push(i);
      continue;
    }
    if (char !== '}' && char !== ']') continue;
    const opener = char === '}' ? '{' : '[';
    const top = stack.length ? stack[stack.length - 1] : -1;
    if (top < 0 || text[top] !== opener) continue;
    stack.pop();
    if (i === text.length - 1) trailingStart = top;
  }
  return trailingStart;
}

export function tryParseToolPayload(value) {
  if (value == null || value === '') return {};
  if (typeof value === 'object') return value;
  const normalized = String(value).trim();
  if (!normalized) return {};
  try {
    return JSON.parse(normalized);
  } catch (error) {
    const trailingStart = findTrailingJsonStart(normalized);
    if (trailingStart > 0) {
      try {
        return JSON.parse(normalized.slice(trailingStart));
      } catch {
        /* ignore */
      }
    }
    let attempts = 0;
    let parsedChars = 0;
    // A corrupting single-line preamble (unmatched opener/quote) can make the
    // right-to-left fallback burn its budget on braces inside the JSON payload.
    // Try a bounded number of leftmost openers first so the real payload start is
    // reached even with many inner braces; the first attempt is always allowed so
    // large valid suffixes are not rejected by the char budget.
    let leftAttempts = 0;
    let leftChars = 0;
    for (
      let i = 0;
      i < normalized.length - 1 && leftAttempts < TOOL_PAYLOAD_MAX_LEFT_ATTEMPTS;
      i++
    ) {
      const char = normalized[i];
      if (char !== '{' && char !== '[') continue;
      const sliceLength = normalized.length - i;
      if (leftChars > 0 && leftChars + sliceLength > TOOL_PAYLOAD_MAX_LEFT_CHARS) break;
      leftAttempts += 1;
      leftChars += sliceLength;
      try {
        return JSON.parse(normalized.slice(i));
      } catch {
        /* ignore */
      }
    }
    for (let i = normalized.length - 1; i > 0; i--) {
      const char = normalized[i];
      if (char !== '{' && char !== '[') continue;
      if (attempts >= TOOL_PAYLOAD_MAX_PARSE_ATTEMPTS) break;
      const sliceLength = normalized.length - i;
      if (parsedChars + sliceLength > TOOL_PAYLOAD_MAX_PARSE_CHARS) break;
      attempts += 1;
      parsedChars += sliceLength;
      try {
        return JSON.parse(normalized.slice(i));
      } catch {
        /* ignore */
      }
    }
    // Preserve the existing caller contract when no JSON suffix is recoverable.
    throw error;
  }
}
