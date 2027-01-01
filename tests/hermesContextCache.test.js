import { describe, expect, it } from 'vitest';
import { estimateTextTokens, fitTextToTokenBudget } from '../src/utils/contextBudget.js';
import {
  buildHermesTurn,
  getHermesContextCacheStats,
  resolveHistoryBudget,
} from '../src/utils/hermesContext.js';
import { eq, same } from './helpers/assertions.js';

function legacyFindCurrentTurnStart(messages) {
  let index = messages.length;
  while (index > 0) {
    const message = messages[index - 1];
    if (message?.role !== 'user' || !message.content) break;
    index -= 1;
  }
  return index;
}
function legacyNormalizeCurrentMessage(message) {
  if (message?.role !== 'user' || !message.content) return null;
  return { role: 'user', content: message.content };
}
function legacyTextOnlyContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => {
      if (typeof part === 'string') return part;
      return part && typeof part.text === 'string' ? part.text : '';
    })
    .filter(Boolean)
    .join('\n');
}
function legacyNormalizeHistoryMessage(message) {
  if (!['user', 'assistant'].includes(message?.role)) return null;
  const content = legacyTextOnlyContent(message.content);
  if (!content) return null;
  return {
    role: message.role,
    content,
    ...(message._promptPaulContext ? { _promptPaulContext: message._promptPaulContext } : {}),
  };
}
const legacyMessageTokens = (message) => estimateTextTokens(`${message.role}: ${message.content}`);
function legacyBoundHistory(messages, pinned, budget) {
  if (messages.length === 0) return [];
  const selected = new Map();
  let used = 0;
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (!pinned.includes(message)) continue;
    let candidate = message;
    let tokens = legacyMessageTokens(candidate);
    if (tokens > budget - used) {
      const fitted = fitTextToTokenBudget(candidate.content, Math.max(0, budget - used - 8));
      candidate = { ...candidate, content: fitted.text };
      tokens = legacyMessageTokens(candidate);
    }
    if (candidate.content && tokens <= budget - used) {
      selected.set(index, candidate);
      used += tokens;
    }
  }
  for (let index = messages.length - 1; index >= 0 && used < budget; index -= 1) {
    if (selected.has(index)) continue;
    const message = messages[index];
    const tokens = legacyMessageTokens(message);
    if (used + tokens > budget) continue;
    selected.set(index, message);
    used += tokens;
  }
  return [...selected.keys()]
    .sort((left, right) => left - right)
    .map((index) => selected.get(index))
    .filter(
      (message, index, list) =>
        message.role === 'user' || (index > 0 && list[index - 1].role === 'user')
    );
}
function legacyBuildHermesTurn(messages, options = {}) {
  const source = Array.isArray(messages) ? messages : [];
  const currentStart = legacyFindCurrentTurnStart(source);
  const currentMessages = source
    .slice(currentStart)
    .map(legacyNormalizeCurrentMessage)
    .filter(Boolean);
  if (currentMessages.length === 0) throw new Error('Hermes requires a user message.');
  const input =
    currentMessages.length === 1 && typeof currentMessages[0].content === 'string'
      ? currentMessages[0].content
      : currentMessages;
  const priorMessages = source
    .slice(0, currentStart)
    .map(legacyNormalizeHistoryMessage)
    .filter(Boolean);
  const pinned = priorMessages.filter(
    (message) => message._promptPaulContext?.type === 'page_content'
  );
  const bounded = legacyBoundHistory(priorMessages, pinned, resolveHistoryBudget(options));
  return {
    input,
    conversationHistory: bounded.map((message) => {
      const clean = { ...message };
      delete clean._promptPaulContext;
      return clean;
    }),
  };
}

const historyTokenTotal = (history) =>
  history.reduce(
    (sum, message) => sum + estimateTextTokens(`${message.role}: ${message.content}`),
    0
  );
const capture = (fn) => {
  try {
    return { ok: true, value: fn() };
  } catch (error) {
    return { ok: false, message: error.message };
  }
};
function expectTurnParity(messages, options, { cachedRepeat = true } = {}) {
  const expected = legacyBuildHermesTurn(messages, options);
  const first = buildHermesTurn(messages, options);
  same(first, expected);
  eq(JSON.stringify(first), JSON.stringify(expected));
  eq(historyTokenTotal(first.conversationHistory), historyTokenTotal(expected.conversationHistory));
  if (cachedRepeat) {
    const second = buildHermesTurn(messages, options);
    same(second, expected);
    eq(JSON.stringify(second), JSON.stringify(expected));
    eq(
      historyTokenTotal(second.conversationHistory),
      historyTokenTotal(expected.conversationHistory)
    );
  }
  return first;
}
const statsDelta = (before, after) => ({
  normalizationHits: after.normalizationHits - before.normalizationHits,
  normalizationMisses: after.normalizationMisses - before.normalizationMisses,
  tokenHits: after.tokenHits - before.tokenHits,
  tokenMisses: after.tokenMisses - before.tokenMisses,
});
const CJK = '测试内容包含很多汉字和中文标点符号，用来衡量分词扫描性能。'.repeat(20);
const ASCII = 'This is a long English message with words and punctuation. '.repeat(20);
const OPTIONS = { modelId: 'gpt-4o', instructions: 'sys' };

describe('Hermes history normalization cache', () => {
  it('matches legacy output and token totals for 150-message CJK and ASCII histories', () => {
    for (const body of [CJK, ASCII]) {
      const history = [];
      for (let index = 0; index < 150; index += 1) {
        history.push({
          role: index % 2 ? 'assistant' : 'user',
          content: `${index} ${body}`,
        });
      }
      history.push({ role: 'user', content: 'final question' });
      const turn = expectTurnParity(history, OPTIONS);
      eq(turn.input, 'final question');
      expect(turn.conversationHistory.length).toBeGreaterThan(0);
    }
  });
  it('matches legacy output and token totals across 60 cached sends', () => {
    const expectedHistory = [];
    const actualHistory = [];
    for (let index = 0; index < 150; index += 1) {
      const message = { role: index % 2 ? 'assistant' : 'user', content: `${index} ${CJK}` };
      expectedHistory.push(message);
      actualHistory.push(message);
    }
    for (let send = 0; send < 60; send += 1) {
      const question = { role: 'user', content: `question ${send}` };
      expectedHistory.push(question);
      actualHistory.push(question);
      const expected = legacyBuildHermesTurn(expectedHistory, OPTIONS);
      const actual = buildHermesTurn(actualHistory, OPTIONS);
      same(actual, expected);
      if (send === 0 || send === 59) eq(JSON.stringify(actual), JSON.stringify(expected));
      eq(
        historyTokenTotal(actual.conversationHistory),
        historyTokenTotal(expected.conversationHistory)
      );
      const answer = { role: 'assistant', content: `ok ${CJK}` };
      expectedHistory.push(answer);
      actualHistory.push(answer);
      if (expectedHistory.length > 150) {
        expectedHistory.splice(0, expectedHistory.length - 150);
        actualHistory.splice(0, actualHistory.length - 150);
      }
    }
  });
  it('handles tool calls, tools, images, attachments and malformed parts identically', () => {
    const imageHistory = [
      { role: 'system', content: 'system instruction $secret-key' },
      { role: 'tool', content: '{"ok":true}', tool_call_id: 'call-1', name: 'page_get_state' },
      {
        role: 'assistant',
        content: 'Checking the page.',
        tool_calls: [
          {
            id: 'call-1',
            type: 'function',
            function: { name: 'page_get_state', arguments: '{"tabId":7}' },
          },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Describe this image.' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,raw-secret-image' } },
          { type: 'file', name: 'report.pdf', text: 'attached report text' },
          null,
          42,
          { type: 'text', text: 7 },
          'plain part',
        ],
        _promptPaulContext: { type: 'page_content', title: 'Report' },
      },
      { role: 'assistant', content: 'It shows a chart.' },
      { role: 'user', content: 'What trend did you see?' },
    ];
    const expected = expectTurnParity(imageHistory, OPTIONS);
    expect(JSON.stringify(expected.conversationHistory)).not.toContain('raw-secret-image');
    expect(JSON.stringify(expected.conversationHistory)).not.toContain('$secret-key');
    eq(
      expected.conversationHistory[0].content,
      'Describe this image.\nattached report text\nplain part'
    );
    // Changing ignored fields does not stale or alter output.
    imageHistory[2].tool_calls[0].function.arguments = '{"tabId":9}';
    imageHistory[2].tool_calls[0].id = 'call-2';
    imageHistory[3].content[1].image_url.url = 'data:image/png;base64,changed-secret-image';
    const ignoredMutation = expectTurnParity(imageHistory, OPTIONS);
    same(ignoredMutation, expected);
    eq(
      JSON.stringify(ignoredMutation.conversationHistory),
      JSON.stringify(expected.conversationHistory)
    );
    // Changing a text part invalidates the normalized entry.
    const before = getHermesContextCacheStats();
    imageHistory[3].content[0].text = 'Describe the updated image.';
    const mutated = buildHermesTurn(imageHistory, OPTIONS);
    const delta = statsDelta(before, getHermesContextCacheStats());
    eq(delta.normalizationMisses, 1);
    same(mutated, legacyBuildHermesTurn(imageHistory, OPTIONS));
    eq(
      mutated.conversationHistory[0].content,
      'Describe the updated image.\nattached report text\nplain part'
    );
  });
  it('truncates pinned page content and drops over-budget messages identically', () => {
    const huge = ` ${CJK}`.repeat(900);
    const history = [
      { role: 'user', content: huge, _promptPaulContext: { type: 'page_content' } },
      { role: 'assistant', content: 'Earlier answer about the page.' },
      { role: 'user', content: huge },
      { role: 'assistant', content: 'Another answer.' },
      { role: 'user', content: 'Follow up.' },
    ];
    const turn = expectTurnParity(history, OPTIONS);
    expect(turn.conversationHistory[0].content.length).toBeLessThan(huge.length);
    eq(
      turn.conversationHistory[0].content,
      legacyBuildHermesTurn(history, OPTIONS).conversationHistory[0].content
    );
  });
  it('invalidates cached entries on in-place and reassigned source mutations', () => {
    const messages = [];
    for (let index = 0; index < 150; index += 1) {
      messages.push({ role: index % 2 ? 'assistant' : 'user', content: `${index} ${CJK}` });
    }
    const question = { role: 'user', content: 'final question' };
    messages.push(question);
    expectTurnParity(messages, OPTIONS);

    let before = getHermesContextCacheStats();
    messages[40].content = `40 mutated ${CJK}`;
    let actual = buildHermesTurn(messages, OPTIONS);
    let delta = statsDelta(before, getHermesContextCacheStats());
    eq(delta.normalizationMisses, 1);
    eq(delta.normalizationHits, 149);
    same(actual, legacyBuildHermesTurn(messages, OPTIONS));

    const arrayMessages = [
      { role: 'user', content: [{ type: 'text', text: 'first' }, 'second'] },
      { role: 'assistant', content: ['answer part', { type: 'text', text: 'more' }] },
      { role: 'user', content: [{ type: 'text', text: 'question' }] },
    ];
    expectTurnParity(arrayMessages, OPTIONS);
    before = getHermesContextCacheStats();
    arrayMessages[0].content[0].text = 'updated first';
    actual = buildHermesTurn(arrayMessages, OPTIONS);
    delta = statsDelta(before, getHermesContextCacheStats());
    eq(delta.normalizationMisses, 1);
    same(actual, legacyBuildHermesTurn(arrayMessages, OPTIONS));
    eq(actual.conversationHistory[0].content, 'updated first\nsecond');

    before = getHermesContextCacheStats();
    arrayMessages[1].content.push('appended');
    actual = buildHermesTurn(arrayMessages, OPTIONS);
    delta = statsDelta(before, getHermesContextCacheStats());
    eq(delta.normalizationMisses, 1);
    same(actual, legacyBuildHermesTurn(arrayMessages, OPTIONS));
    eq(actual.conversationHistory[1].content, 'answer part\nmore\nappended');

    before = getHermesContextCacheStats();
    messages[41].role = 'user';
    actual = buildHermesTurn(messages, OPTIONS);
    delta = statsDelta(before, getHermesContextCacheStats());
    eq(delta.normalizationMisses, 1);
    same(actual, legacyBuildHermesTurn(messages, OPTIONS));

    before = getHermesContextCacheStats();
    messages[42].role = 'system';
    actual = buildHermesTurn(messages, OPTIONS);
    delta = statsDelta(before, getHermesContextCacheStats());
    eq(delta.normalizationMisses, 0);
    same(actual, legacyBuildHermesTurn(messages, OPTIONS));

    const contextMessages = [
      { role: 'user', content: 'pinned page', _promptPaulContext: { type: 'page_content' } },
      { role: 'assistant', content: 'ok' },
      { role: 'user', content: 'next' },
    ];
    expectTurnParity(contextMessages, OPTIONS);
    contextMessages[0]._promptPaulContext.type = 'memory';
    same(
      buildHermesTurn(contextMessages, OPTIONS),
      legacyBuildHermesTurn(contextMessages, OPTIONS)
    );
    contextMessages[0]._promptPaulContext = { type: 'page_content' };
    same(
      buildHermesTurn(contextMessages, OPTIONS),
      legacyBuildHermesTurn(contextMessages, OPTIONS)
    );
    delete contextMessages[0]._promptPaulContext;
    same(
      buildHermesTurn(contextMessages, OPTIONS),
      legacyBuildHermesTurn(contextMessages, OPTIONS)
    );
  });
  it('handles duplicate source references, empty, single, primitive and null messages safely', () => {
    const shared = { role: 'assistant', content: 'shared answer' };
    const duplicated = [
      { role: 'user', content: 'hello' },
      shared,
      { role: 'user', content: 'again' },
      shared,
      { role: 'user', content: 'last' },
    ];
    const duplicateTurn = expectTurnParity(duplicated, OPTIONS);
    eq(duplicateTurn.conversationHistory.length, 4);
    shared.content = 'shared answer updated';
    same(buildHermesTurn(duplicated, OPTIONS), legacyBuildHermesTurn(duplicated, OPTIONS));

    const single = [{ role: 'user', content: 'only message' }];
    same(buildHermesTurn(single, OPTIONS), legacyBuildHermesTurn(single, OPTIONS));
    eq(buildHermesTurn(single, OPTIONS).conversationHistory.length, 0);

    const malformed = [
      null,
      undefined,
      42,
      true,
      'text',
      [],
      { role: 'assistant', content: '' },
      { role: 'user', content: '   ' },
      { role: 'system', content: 'ignored' },
      { role: 'tool', content: 'ignored tool' },
      { role: 'user', content: null },
      { role: 'user', content: 'real question' },
    ];
    same(buildHermesTurn(malformed, OPTIONS), legacyBuildHermesTurn(malformed, OPTIONS));
    const sparseParts = ['', 'first'];
    sparseParts[3] = 'third';
    const sparseContent = [
      { role: 'user', content: sparseParts },
      { role: 'assistant', content: 'reply' },
      { role: 'user', content: 'q' },
    ];
    same(buildHermesTurn(sparseContent, OPTIONS), legacyBuildHermesTurn(sparseContent, OPTIONS));
    for (const invalid of [undefined, null, 'not an array', 5]) {
      const legacy = capture(() => legacyBuildHermesTurn(invalid, OPTIONS));
      const current = capture(() => buildHermesTurn(invalid, OPTIONS));
      same(current, legacy);
    }
    const assistantOnly = [{ role: 'assistant', content: 'no user' }];
    same(
      capture(() => buildHermesTurn(assistantOnly, OPTIONS)),
      capture(() => legacyBuildHermesTurn(assistantOnly, OPTIONS))
    );
  });
  it('counts normalization and token cache hits on repeated sends', () => {
    const messages = [];
    for (let index = 0; index < 150; index += 1) {
      messages.push({ role: index % 2 ? 'assistant' : 'user', content: `${index} ${CJK}` });
    }
    messages.push({ role: 'user', content: 'first question' });
    const beforeFirst = getHermesContextCacheStats();
    buildHermesTurn(messages, OPTIONS);
    const first = statsDelta(beforeFirst, getHermesContextCacheStats());
    eq(first.normalizationHits, 0);
    eq(first.normalizationMisses, 150);
    eq(first.tokenHits, 0);
    expect(first.tokenMisses).toBeGreaterThan(0);

    const beforeSecond = getHermesContextCacheStats();
    buildHermesTurn(messages, OPTIONS);
    const second = statsDelta(beforeSecond, getHermesContextCacheStats());
    eq(second.normalizationHits, 150);
    eq(second.normalizationMisses, 0);
    eq(second.tokenHits, first.tokenMisses);
    eq(second.tokenMisses, 0);

    const beforeNext = getHermesContextCacheStats();
    messages.push({ role: 'assistant', content: 'answer' });
    messages.push({ role: 'user', content: 'second question' });
    buildHermesTurn(messages, OPTIONS);
    const next = statsDelta(beforeNext, getHermesContextCacheStats());
    eq(next.normalizationHits, 150);
    eq(next.normalizationMisses, 2);
    expect(next.tokenHits).toBeGreaterThan(0);
  });
});
