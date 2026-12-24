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
  const originalTokens = estimateTextTokens(normalized);
  const budget = Math.max(0, Math.floor(maxTokens || 0));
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
  let low = 0;
  let high = normalized.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (estimateTextTokens(normalized.slice(0, mid)) <= budget) low = mid;
    else high = mid - 1;
  }
  const clipped = trimToNaturalBoundary(normalized.slice(0, low));
  return fitResult(
    clipped ? `${clipped}...` : '',
    originalTokens,
    normalized.length,
    estimateTextTokens(clipped),
    clipped.length,
    true
  );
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
  for (const character of String(text || '')) {
    const codePoint = character.codePointAt(0);
    if (isWhitespaceCodePoint(codePoint)) {
      whitespaceChars += 1;
    } else if (codePoint >= 0x0080 && DENSE_TOKEN_SCRIPT_PATTERN.test(character)) {
      denseScriptChars += 1;
    } else {
      compactAsciiChars += 1;
    }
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
  let lastBoundary = -1;
  const sentenceBoundaryPattern = /[.!?\u3002\uff01\uff1f](?=\s|$)/gu;
  for (const match of text.matchAll(sentenceBoundaryPattern)) {
    lastBoundary = match.index ?? lastBoundary;
  }
  return lastBoundary;
}
