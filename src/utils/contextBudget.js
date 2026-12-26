/** @fileoverview Context token budgeting helpers for loaded page content.
 * @module contextBudget */
const DEFAULT_MODEL_CONTEXT_TOKENS = 64000;
const MIN_DOM_TOKENS_PER_CONTEXT = 2000;
const MAX_DOM_TOKENS_PER_CONTEXT = 96000;
const DENSE_TOKEN_SCRIPT_PATTERN =
  /[\p{Script=Hangul}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Thai}\p{Script=Devanagari}\p{Script=Bengali}\p{Script=Tamil}\p{Script=Telugu}\p{Script=Sinhala}]/u;
const SINGLE_WHITESPACE_CODE_POINTS = new Set([
  0x0020, 0x00a0, 0x1680, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff,
]);
const clampInteger = (value, min, max) => Math.min(max, Math.max(min, Math.floor(value)));
export function resolveDomContextBudget(input) {
  const contextCount = Math.max(1, Math.floor(input?.contextCount || 1));
  const modelContextTokens = inferModelContextTokens(input?.modelId);
  const outputReserveTokens = clampInteger(
    input?.outputReserveTokens ?? 8000,
    2000,
    Math.floor(modelContextTokens * 0.25)
  );
  const userMessageTokens = estimateTextTokens(input?.userMessage || '');
  const reservedPromptTokens = 7000 + Math.max(0, input?.fileAttachmentCount || 0) * 1500;
  const availableDomTokens = clampInteger(
    Math.floor(
      (modelContextTokens - outputReserveTokens - userMessageTokens - reservedPromptTokens) * 0.82
    ),
    MIN_DOM_TOKENS_PER_CONTEXT,
    MAX_DOM_TOKENS_PER_CONTEXT
  );
  return {
    modelContextTokens,
    reservedPromptTokens,
    userMessageTokens,
    outputReserveTokens,
    availableDomTokens,
    perContextDomTokens: clampInteger(
      Math.floor(availableDomTokens / contextCount),
      MIN_DOM_TOKENS_PER_CONTEXT,
      MAX_DOM_TOKENS_PER_CONTEXT
    ),
  };
}
function fitResult(text, originalTokens, originalChars, includedTokens, includedChars, truncated) {
  return {
    text,
    originalTokens,
    includedTokens,
    originalChars,
    includedChars,
    truncated,
  };
}
export function fitTextToTokenBudget(text, maxTokens) {
  const normalized = normalizeBudgetText(String(text || ''));
  const budget = Math.max(0, Math.floor(maxTokens || 0));
  const prefix = scanPrefixTokens(normalized, budget);
  const originalTokens = prefix.totalTokens;
  if (originalTokens <= budget) {
    return fitResult(
      normalized,
      originalTokens,
      normalized.length,
      originalTokens,
      normalized.length,
      false
    );
  }
  if (budget <= 0 || normalized.length === 0) {
    return fitResult('', originalTokens, normalized.length, 0, 0, normalized.length > 0);
  }
  const clipped = trimToNaturalBoundary(normalized.slice(0, prefix.maxLength));
  return fitResult(
    clipped ? `${clipped}...` : '',
    originalTokens,
    normalized.length,
    estimateTextTokens(clipped),
    clipped.length,
    true
  );
}
function scanPrefixTokens(text, budget) {
  let compactAsciiChars = 0;
  let denseScriptChars = 0;
  let whitespaceChars = 0;
  let maxLength = 0;
  const tokensFor = () =>
    Math.ceil(compactAsciiChars / 3.2 + denseScriptChars / 1.15 + whitespaceChars / 8);
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x80) {
      if ((code >= 0x09 && code <= 0x0d) || code === 0x20) whitespaceChars += 1;
      else compactAsciiChars += 1;
      if (tokensFor() <= budget) maxLength = index + 1;
      continue;
    }
    if (
      code >= 0xd800 &&
      code <= 0xdbff &&
      index + 1 < text.length &&
      text.charCodeAt(index + 1) >= 0xdc00 &&
      text.charCodeAt(index + 1) <= 0xdfff
    ) {
      const next = text.charCodeAt(index + 1);
      const codePoint = (code - 0xd800) * 0x400 + (next - 0xdc00) + 0x10000;
      const character = text.slice(index, index + 2);
      compactAsciiChars += 1;
      if (tokensFor() <= budget) maxLength = index + 1;
      compactAsciiChars -= 1;
      if (isWhitespaceCodePoint(codePoint)) whitespaceChars += 1;
      else if (DENSE_TOKEN_SCRIPT_PATTERN.test(character)) denseScriptChars += 1;
      else compactAsciiChars += 1;
      if (tokensFor() <= budget) maxLength = index + 2;
      index += 1;
      continue;
    }
    if (isWhitespaceCodePoint(code)) whitespaceChars += 1;
    else if (DENSE_TOKEN_SCRIPT_PATTERN.test(text[index])) denseScriptChars += 1;
    else compactAsciiChars += 1;
    if (tokensFor() <= budget) maxLength = index + 1;
  }
  return { maxLength, totalTokens: tokensFor() };
}
function isWhitespaceCodePoint(codePoint) {
  return (
    (codePoint >= 0x0009 && codePoint <= 0x000d) ||
    SINGLE_WHITESPACE_CODE_POINTS.has(codePoint) ||
    (codePoint >= 0x2000 && codePoint <= 0x200a)
  );
}
export function estimateTextTokens(text) {
  let compactAsciiChars = 0;
  let denseScriptChars = 0;
  let whitespaceChars = 0;
  const value = String(text || '');
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x80) {
      if ((code >= 0x09 && code <= 0x0d) || code === 0x20) whitespaceChars += 1;
      else compactAsciiChars += 1;
      continue;
    }
    if (
      code >= 0xd800 &&
      code <= 0xdbff &&
      index + 1 < value.length &&
      value.charCodeAt(index + 1) >= 0xdc00 &&
      value.charCodeAt(index + 1) <= 0xdfff
    ) {
      const next = value.charCodeAt(index + 1);
      const codePoint = (code - 0xd800) * 0x400 + (next - 0xdc00) + 0x10000;
      if (isWhitespaceCodePoint(codePoint)) whitespaceChars += 1;
      else if (DENSE_TOKEN_SCRIPT_PATTERN.test(value.slice(index, index + 2)))
        denseScriptChars += 1;
      else compactAsciiChars += 1;
      index += 1;
      continue;
    }
    if (isWhitespaceCodePoint(code)) whitespaceChars += 1;
    else if (DENSE_TOKEN_SCRIPT_PATTERN.test(value[index])) denseScriptChars += 1;
    else compactAsciiChars += 1;
  }
  return Math.ceil(compactAsciiChars / 3.2 + denseScriptChars / 1.15 + whitespaceChars / 8);
}
export function inferModelContextTokens(modelId) {
  const model = String(modelId || '')
    .trim()
    .toLowerCase();
  if (!model) return DEFAULT_MODEL_CONTEXT_TOKENS;
  if (/\b(?:spark|fast|mini)\b/u.test(model)) return 64000;
  if (/\b(?:5\.5|5\.4|5\.2|gpt-5|gpt-4|claude-3|claude-4|pro)\b/u.test(model)) return 128000;
  return DEFAULT_MODEL_CONTEXT_TOKENS;
}
function normalizeBudgetText(text) {
  return text
    .replace(/\u0000/gu, '') // eslint-disable-line no-control-regex
    .replace(/\r\n/gu, '\n')
    .replace(/\n{4,}/gu, '\n\n\n')
    .trim();
}
function trimToNaturalBoundary(text) {
  const hardTrimmed = text.trimEnd();
  const boundary = Math.max(hardTrimmed.lastIndexOf('\n\n'), findLastSentenceBoundary(hardTrimmed));
  if (boundary > Math.floor(hardTrimmed.length * 0.72)) {
    return hardTrimmed.slice(0, boundary + 1).trimEnd();
  }
  return hardTrimmed;
}
function findLastSentenceBoundary(text) {
  const minIndex = Math.floor(text.length * 0.72);
  for (let index = text.length - 1; index >= minIndex; index -= 1) {
    const code = text.charCodeAt(index);
    const isSentencePunctuation =
      code === 0x2e ||
      code === 0x21 ||
      code === 0x3f ||
      code === 0x3002 ||
      code === 0xff01 ||
      code === 0xff1f;
    if (!isSentencePunctuation) continue;
    if (index + 1 >= text.length || isWhitespaceCodePoint(text.charCodeAt(index + 1))) {
      return index;
    }
  }
  return -1;
}
