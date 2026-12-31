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
  const originalTokens = countTextTokens(normalized);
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
  const maxLength = findBudgetPrefixLength(normalized, budget);
  const clipped = trimToNaturalBoundary(normalized.slice(0, maxLength));
  return fitResult(
    clipped ? `${clipped}...` : '',
    originalTokens,
    normalized.length,
    estimateTextTokens(clipped),
    clipped.length,
    true
  );
}
// Approximate micro-token weights deliberately overestimate the exact token formula so the
// prefix scan can skip Math.ceil divisions until the running total approaches the budget.
const TOKEN_UNIT_SCALE = 10_000;
const COMPACT_APPROX_UNITS = 3_126; // Slightly above 1/3.2 * TOKEN_UNIT_SCALE.
const DENSE_APPROX_UNITS = 8_700; // Slightly above 1/1.15 * TOKEN_UNIT_SCALE.
const WHITESPACE_APPROX_UNITS = 1_251; // Slightly above 1/8 * TOKEN_UNIT_SCALE.
const APPROX_MARGIN_UNITS = 10;
let denseBmpCache = null;
const denseAstralPages = new Map();
function isDenseBmpCode(code) {
  if (!denseBmpCache) denseBmpCache = new Uint8Array(0x10000);
  const cached = denseBmpCache[code];
  if (cached !== 0) return cached === 1;
  const dense = DENSE_TOKEN_SCRIPT_PATTERN.test(String.fromCharCode(code));
  denseBmpCache[code] = dense ? 1 : 2;
  return dense;
}
function isDenseAstralCodePoint(codePoint, text, index) {
  const pageKey = codePoint >> 8;
  let page = denseAstralPages.get(pageKey);
  if (!page) {
    page = new Uint8Array(256);
    denseAstralPages.set(pageKey, page);
  }
  const offset = codePoint & 0xff;
  const cached = page[offset];
  if (cached !== 0) return cached === 1;
  const dense = DENSE_TOKEN_SCRIPT_PATTERN.test(text.slice(index, index + 2));
  page[offset] = dense ? 1 : 2;
  return dense;
}
function countTextTokens(text) {
  let compactAsciiChars = 0;
  let denseScriptChars = 0;
  let whitespaceChars = 0;
  const length = text.length;
  for (let index = 0; index < length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x80) {
      if ((code >= 0x09 && code <= 0x0d) || code === 0x20) whitespaceChars += 1;
      else compactAsciiChars += 1;
      continue;
    }
    if (code >= 0xd800 && code <= 0xdbff && index + 1 < length) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        const codePoint = (code - 0xd800) * 0x400 + (next - 0xdc00) + 0x10000;
        if (isWhitespaceCodePoint(codePoint)) whitespaceChars += 1;
        else if (isDenseAstralCodePoint(codePoint, text, index)) denseScriptChars += 1;
        else compactAsciiChars += 1;
        index += 1;
        continue;
      }
    }
    if (isWhitespaceCodePoint(code)) whitespaceChars += 1;
    else if (isDenseBmpCode(code)) denseScriptChars += 1;
    else compactAsciiChars += 1;
  }
  return Math.ceil(compactAsciiChars / 3.2 + denseScriptChars / 1.15 + whitespaceChars / 8);
}
function findBudgetPrefixLength(text, budget) {
  let compactAsciiChars = 0;
  let denseScriptChars = 0;
  let whitespaceChars = 0;
  let maxLength = 0;
  let approxUnits = 0;
  const safeBudgetUnits =
    budget >= 1_000_000_000 ? Infinity : budget * TOKEN_UNIT_SCALE - APPROX_MARGIN_UNITS;
  const tokensFor = () =>
    Math.ceil(compactAsciiChars / 3.2 + denseScriptChars / 1.15 + whitespaceChars / 8);
  const length = text.length;
  for (let index = 0; index < length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x80) {
      if ((code >= 0x09 && code <= 0x0d) || code === 0x20) {
        whitespaceChars += 1;
        approxUnits += WHITESPACE_APPROX_UNITS;
      } else {
        compactAsciiChars += 1;
        approxUnits += COMPACT_APPROX_UNITS;
      }
      if (approxUnits > safeBudgetUnits && tokensFor() > budget) return maxLength;
      maxLength = index + 1;
      continue;
    }
    if (code >= 0xd800 && code <= 0xdbff && index + 1 < length) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        const codePoint = (code - 0xd800) * 0x400 + (next - 0xdc00) + 0x10000;
        const tempApproxUnits = approxUnits + COMPACT_APPROX_UNITS;
        if (tempApproxUnits <= safeBudgetUnits) maxLength = index + 1;
        else {
          compactAsciiChars += 1;
          if (tokensFor() <= budget) maxLength = index + 1;
          compactAsciiChars -= 1;
        }
        if (isWhitespaceCodePoint(codePoint)) {
          whitespaceChars += 1;
          approxUnits += WHITESPACE_APPROX_UNITS;
        } else if (isDenseAstralCodePoint(codePoint, text, index)) {
          denseScriptChars += 1;
          approxUnits += DENSE_APPROX_UNITS;
        } else {
          compactAsciiChars += 1;
          approxUnits += COMPACT_APPROX_UNITS;
        }
        if (approxUnits > safeBudgetUnits && tokensFor() > budget) return maxLength;
        maxLength = index + 2;
        index += 1;
        continue;
      }
    }
    if (isWhitespaceCodePoint(code)) {
      whitespaceChars += 1;
      approxUnits += WHITESPACE_APPROX_UNITS;
    } else if (isDenseBmpCode(code)) {
      denseScriptChars += 1;
      approxUnits += DENSE_APPROX_UNITS;
    } else {
      compactAsciiChars += 1;
      approxUnits += COMPACT_APPROX_UNITS;
    }
    if (approxUnits > safeBudgetUnits && tokensFor() > budget) return maxLength;
    maxLength = index + 1;
  }
  return maxLength;
}
function isWhitespaceCodePoint(codePoint) {
  return (
    (codePoint >= 0x0009 && codePoint <= 0x000d) ||
    SINGLE_WHITESPACE_CODE_POINTS.has(codePoint) ||
    (codePoint >= 0x2000 && codePoint <= 0x200a)
  );
}
export const estimateTextTokens = (text) => countTextTokens(String(text || ''));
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
  let normalized = text;
  if (normalized.includes('\u0000')) normalized = normalized.replace(/\u0000/gu, ''); // eslint-disable-line no-control-regex
  if (normalized.includes('\r\n')) normalized = normalized.replace(/\r\n/gu, '\n');
  if (normalized.includes('\n\n\n\n')) normalized = normalized.replace(/\n{4,}/gu, '\n\n\n');
  return normalized.trim();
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
