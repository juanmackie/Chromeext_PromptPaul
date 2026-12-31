import { describe, it, expect } from 'vitest';
import {
  resolveDomContextBudget,
  fitTextToTokenBudget,
  estimateTextTokens,
} from '../src/utils/contextBudget.js';
const referenceEstimateTokens = (text) => {
  const dense =
    /[\p{Script=Hangul}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Thai}\p{Script=Devanagari}\p{Script=Bengali}\p{Script=Tamil}\p{Script=Telugu}\p{Script=Sinhala}]/u;
  let compact = 0;
  let denseCount = 0;
  let whitespace = 0;
  for (const char of String(text || '')) {
    if (/\s/u.test(char)) whitespace += 1;
    else if (dense.test(char)) denseCount += 1;
    else compact += 1;
  }
  return Math.ceil(compact / 3.2 + denseCount / 1.15 + whitespace / 8);
};
const referenceNormalize = (text) =>
  text
    .replace(/\u0000/gu, '') // eslint-disable-line no-control-regex
    .replace(/\r\n/gu, '\n')
    .replace(/\n{4,}/gu, '\n\n\n')
    .trim();
const referenceTrimBoundary = (text) => {
  const hardTrimmed = text.trimEnd();
  let lastBoundary = -1;
  for (const match of hardTrimmed.matchAll(/[.!?\u3002\uff01\uff1f](?=\s|$)/gu)) {
    lastBoundary = match.index ?? lastBoundary;
  }
  const boundary = Math.max(hardTrimmed.lastIndexOf('\n\n'), lastBoundary);
  if (boundary > Math.floor(hardTrimmed.length * 0.72)) {
    return hardTrimmed.slice(0, boundary + 1).trimEnd();
  }
  return hardTrimmed;
};
const referenceFitText = (text, maxTokens) => {
  const normalized = referenceNormalize(String(text || ''));
  const originalTokens = referenceEstimateTokens(normalized);
  const budget = Math.max(0, Math.floor(maxTokens || 0));
  if (originalTokens <= budget) {
    return {
      text: normalized,
      originalTokens,
      originalChars: normalized.length,
      includedTokens: originalTokens,
      includedChars: normalized.length,
      truncated: false,
    };
  }
  if (budget <= 0 || normalized.length === 0) {
    return {
      text: '',
      originalTokens,
      originalChars: normalized.length,
      includedTokens: 0,
      includedChars: 0,
      truncated: normalized.length > 0,
    };
  }
  let low = 0;
  let high = normalized.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (referenceEstimateTokens(normalized.slice(0, mid)) <= budget) low = mid;
    else high = mid - 1;
  }
  const clipped = referenceTrimBoundary(normalized.slice(0, low));
  return {
    text: clipped ? `${clipped}...` : '',
    originalTokens,
    originalChars: normalized.length,
    includedTokens: referenceEstimateTokens(clipped),
    includedChars: clipped.length,
    truncated: true,
  };
};
describe('contextBudget', () => {
  it('returns 0 for empty text', () => {
    expect([estimateTextTokens(''), estimateTextTokens(null)]).toEqual([0, 0]);
  });
  it('estimates tokens for ASCII text', () => {
    const tokens = estimateTextTokens('Hello world');
    expect(tokens).toBeGreaterThan(0);
    expect(tokens).toBeLessThan(20);
  });
  it('counts whitespace less aggressively than content', () => {
    const textWithSpaces = 'a b c d e f g h i j';
    const textWithout = 'abcdefghij';
    const tokensWith = estimateTextTokens(textWithSpaces);
    const tokensWithout = estimateTextTokens(textWithout);
    expect(tokensWith).toBeLessThan(tokensWithout + 5);
  });
  describe('estimateTextTokens equivalence', () => {
    const dense =
      /[\p{Script=Hangul}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Thai}\p{Script=Devanagari}\p{Script=Bengali}\p{Script=Tamil}\p{Script=Telugu}\p{Script=Sinhala}]/u;
    const reference = (text) => {
      let compact = 0;
      let denseCount = 0;
      let whitespace = 0;
      for (const char of String(text || '')) {
        if (/\s/u.test(char)) whitespace += 1;
        else if (dense.test(char)) denseCount += 1;
        else compact += 1;
      }
      return Math.ceil(compact / 3.2 + denseCount / 1.15 + whitespace / 8);
    };
    it.each([
      '',
      'ASCII text with words and punctuation.',
      '\t\n\r\v\f \u00a0\u1680\u2000\u200a\u2028\u2029\u202f\u205f\u3000\ufeff',
      '汉字かなカナ 한글',
      'العَرَبِيَّة עברית ภาษาไทย हिन्दी বাংলা தமிழ் తెలుగు සිංහල',
      'Emoji 😀 🧑🏽‍💻 and surrogate boundaries',
      'Latin 😀 漢字\n  x\u00a0y',
    ])('matches the prior formula for a sample', (sample) => {
      expect(estimateTextTokens(sample)).toBe(reference(sample));
    });
    it('matches the prior formula for a long mixed transcript', () => {
      const text = 'A long mixed transcript 漢字\n'.repeat(12_000);
      expect(estimateTextTokens(text)).toBe(reference(text));
    });
  });
  it('returns valid budget for default input', () => {
    const budget = resolveDomContextBudget({});
    expect(budget.modelContextTokens).toBe(64000);
    expect(budget.perContextDomTokens).toBeGreaterThan(0);
    expect(budget.availableDomTokens).toBeGreaterThan(0);
  });
  it('adjusts for model ID', () => {
    const gpt4Budget = resolveDomContextBudget({ modelId: 'gpt-4' });
    expect(gpt4Budget.modelContextTokens).toBe(128000);
    const fastBudget = resolveDomContextBudget({ modelId: 'spark-fast' });
    expect(fastBudget.modelContextTokens).toBe(64000);
    const miniBudget = resolveDomContextBudget({ modelId: 'gpt-5-mini' });
    expect(miniBudget.modelContextTokens).toBe(64000);
  });
  it('scales per-context with context count', () => {
    const single = resolveDomContextBudget({ contextCount: 1 });
    const double = resolveDomContextBudget({ contextCount: 2 });
    expect(double.perContextDomTokens).toBeLessThan(single.perContextDomTokens);
  });
  it('accounts for file attachments', () => {
    const noFiles = resolveDomContextBudget({ fileAttachmentCount: 0 });
    const withFiles = resolveDomContextBudget({ fileAttachmentCount: 2 });
    expect(withFiles.reservedPromptTokens).toBeGreaterThan(noFiles.reservedPromptTokens);
  });
  it('accounts for user message length', () => {
    const short = resolveDomContextBudget({ userMessage: 'hi' });
    const long = resolveDomContextBudget({ userMessage: 'a'.repeat(1000) });
    expect(long.userMessageTokens).toBeGreaterThan(short.userMessageTokens);
  });
  it('returns text unchanged when under budget', () => {
    const text = 'Short text';
    const result = fitTextToTokenBudget(text, 1000);
    expect(result.truncated).toBe(false);
    expect(result.text).toBe(text);
  });
  it('truncates text when over budget', () => {
    const text = 'word '.repeat(500);
    const result = fitTextToTokenBudget(text, 100);
    expect(result.truncated).toBe(true);
    expect(result.includedTokens).toBeLessThanOrEqual(100);
    expect(result.text).toContain('...');
  });
  it('returns empty for zero budget with content', () => {
    const result = fitTextToTokenBudget('some text', 0);
    expect([result.truncated, result.includedTokens]).toEqual([true, 0]);
  });
  it('normalizes line endings', () => {
    const text = 'line1\r\nline2\r\nline3';
    const result = fitTextToTokenBudget(text, 10000);
    expect(result.text).not.toContain('\r');
  });
  it('collapses excessive newlines', () => {
    const text = 'a\n\n\n\n\n\n\n\n\n\nb';
    const result = fitTextToTokenBudget(text, 10000);
    expect(result.text).not.toMatch(/\n{4,}/);
  });
});
describe('fitTextToTokenBudget exact parity with the prior scan', () => {
  const cases = [
    'ASCII paragraph one is here. ASCII paragraph two follows! Is this a question? '.repeat(20),
    '汉字かなカナ 한글 문장입니다。 另一个句子！ 问题吗？ '.repeat(26),
    'Emoji 😀🧑🏽‍💻🚀 mixed with 漢字 and text. '.repeat(30),
    '𠀀𠀁𠀂 repeated astral Han ideographs and trailing text. '.repeat(30),
    `${'a'.repeat(71)}! ${'b'.repeat(27)}`,
    `${'a'.repeat(72)}。${'b'.repeat(26)}`,
    'first line\r\nsecond sentence.\r\n\r\n\r\n\r\nlast line  ',
    `${'word '.repeat(120)}\u0000\u0000final sentence.`,
  ];
  const budgets = [0, 1, 2, 3, 10, 25, 60, 120, 400, 1000, 20_000];
  it.each(cases.map((text, index) => [index, text]))(
    'matches the prior binary-search output for sample %i',
    (_index, text) => {
      for (const budget of budgets) {
        expect(fitTextToTokenBudget(text, budget)).toEqual(referenceFitText(text, budget));
      }
    }
  );
  it('matches split-surrogate clipping boundaries for astral Han text', () => {
    const text = '𠀀'.repeat(20);
    for (let budget = 0; budget <= 20; budget += 1) {
      expect(fitTextToTokenBudget(text, budget)).toEqual(referenceFitText(text, budget));
    }
  });
  it('matches sentence boundaries above and below the trim threshold', () => {
    const samples = [
      `${'a'.repeat(70)}. ${'b'.repeat(28)}`,
      `${'a'.repeat(73)}? ${'b'.repeat(25)}`,
      `${'a'.repeat(68)}。 ${'b'.repeat(30)}`,
      `${'a'.repeat(90)}.${'b'.repeat(10)}`,
    ];
    for (const text of samples) {
      for (const budget of [1, 5, 10, 18, 19, 20, 21, 22, 23, 30]) {
        expect(fitTextToTokenBudget(text, budget)).toEqual(referenceFitText(text, budget));
      }
    }
  });
  it('matches exact and adjacent token budgets across scripts and normalization', () => {
    const samples = [
      `${'a'.repeat(40)}. ${'b'.repeat(40)}`,
      '汉字かなカナ 한글 문장입니다。 另一个句子！ '.repeat(8),
      'Emoji 😀🧑🏽‍💻 漢字 and text. '.repeat(8),
      '𠀀𠀁 astral Han and emoji 😀. '.repeat(8),
      'line1\r\nline2\r\n\u0000\r\n\u0000\n\n\n\n\n\u0000end  ',
      `word ${'w'.repeat(120)}\n\ntail sentence. `,
      'a\u0000b\r\u0000\nc\n\n\u0000\n\nd',
      `${'word '.repeat(200)}\u0000\u0000final sentence.`,
    ];
    for (const text of samples) {
      const exact = referenceEstimateTokens(referenceNormalize(text));
      const budgets = new Set([0, 1, 2, exact - 2, exact - 1, exact, exact + 1]);
      for (const budget of budgets) {
        if (budget < 0) continue;
        expect(fitTextToTokenBudget(text, budget)).toEqual(referenceFitText(text, budget));
      }
    }
  });
});
