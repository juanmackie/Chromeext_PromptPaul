/** @fileoverview Bounded parsing of tool payloads that may wrap a JSON value in prose. */
/** @module ToolPayload */
export const TOOL_PAYLOAD_MAX_PARSE_ATTEMPTS = 64;
export const TOOL_PAYLOAD_MAX_PARSE_CHARS = 1_000_000;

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
