import { describe, expect, it } from 'vitest';
import {
  createActWorkingMemory,
  makeActSnapshotStateKey,
  makeActTargetKey,
  recordActAction,
} from '../src/act/ActWorkingMemory.js';
import { compactPageTaskHistory, recordPageTaskNote } from '../src/act/PageTaskMemory.js';
import { capPageText } from '../src/utils/pageDom.js';

const REFERENCE_MAX_HISTORY_CHARS = 360_000;
const REFERENCE_COMPACTED_NOTICE =
  'Older page snapshot compacted. Call page_get_state for current controls.';
const referenceParseToolContent = (content) => {
  const text = String(content || '');
  if (!text.includes('snapshot')) return null;
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' ? value : null;
  } catch (_) {
    return null;
  }
};
const referenceMessageSizeCache = new WeakMap();
const referenceMessageJsonLength = (message) => {
  if (
    !message ||
    typeof message !== 'object' ||
    (Array.isArray(message.tool_calls) && message.tool_calls.length > 0)
  ) {
    return JSON.stringify(message).length;
  }
  const cached = referenceMessageSizeCache.get(message);
  if (
    cached &&
    cached.role === message.role &&
    cached.content === message.content &&
    cached.tool_calls === message.tool_calls
  ) {
    return cached.length;
  }
  const length = JSON.stringify(message).length;
  referenceMessageSizeCache.set(message, {
    role: message.role,
    content: message.content,
    tool_calls: message.tool_calls,
    length,
  });
  return length;
};
const referenceBoundHistoricalMessage = (message) => {
  if (!message || typeof message !== 'object' || message._promptPaulContext) return message;
  if (typeof message.content !== 'string' || message.content.length <= 12_000) return message;
  return {
    ...message,
    content: `${capPageText(message.content, 10_000)}\n[Older message content truncated for this task.]`,
  };
};
const referenceMinimizeHistoricalMessage = (message) => {
  if (!message || typeof message !== 'object') return message;
  const minimized = { ...message, content: '[Older task context omitted.]' };
  if (Array.isArray(message.tool_calls)) {
    minimized.tool_calls = message.tool_calls.map((toolCall) => ({
      ...toolCall,
      function: toolCall.function ? { ...toolCall.function, arguments: '{}' } : toolCall.function,
    }));
  }
  return minimized;
};
// Frozen copy of the pre-cache implementation used as the differential oracle.
const referenceCompactPageTaskHistory = (messages, options = {}) => {
  if (!Array.isArray(messages)) return [];
  const activeTabId = Number(options.activeTabId || 0) || null;
  const latestByTab = new Map();
  const parsedToolPayloads = new Map();
  messages.forEach((message, index) => {
    if (message?.role !== 'tool') return;
    const payload = referenceParseToolContent(message.content);
    parsedToolPayloads.set(index, payload);
    if (!payload?.result?.snapshot) return;
    latestByTab.set(Number(payload?.result?.tabId || activeTabId || 0) || 0, index);
  });
  const compacted = messages.map((message, index) => {
    if (message?.role !== 'tool') return referenceBoundHistoricalMessage(message);
    const payload = parsedToolPayloads.get(index);
    const snapshot = payload?.result?.snapshot;
    if (!snapshot) return message;
    const tabId = Number(payload?.result?.tabId || activeTabId || 0) || 0;
    if (latestByTab.get(tabId) === index && (!activeTabId || tabId === activeTabId)) return message;
    return {
      ...message,
      content: JSON.stringify({
        success: payload?.success !== false,
        result: {
          tabId: tabId || undefined,
          snapshot: {
            snapshotId: capPageText(snapshot.snapshotId, 128),
            url: capPageText(snapshot.url, 120),
            title: capPageText(snapshot.title, 160),
            fingerprint: capPageText(snapshot.fingerprint, 160),
            compacted: true,
          },
          notice: REFERENCE_COMPACTED_NOTICE,
        },
      }),
    };
  });
  const sizes = compacted.map((message) => referenceMessageJsonLength(message));
  let size = sizes.reduce((total, entry) => total + entry, 0);
  if (size <= REFERENCE_MAX_HISTORY_CHARS) return compacted;
  const trimmed = [...compacted];
  const replace = (index, next, requireSmaller = false) => {
    const nextSize = referenceMessageJsonLength(next);
    if (requireSmaller && nextSize >= sizes[index]) return;
    size += nextSize - sizes[index];
    trimmed[index] = next;
    sizes[index] = nextSize;
  };
  for (let index = 0; index < trimmed.length && size > REFERENCE_MAX_HISTORY_CHARS; index += 1) {
    const message = trimmed[index];
    if (message?.role !== 'tool' || !String(message.content || '').includes('compacted')) continue;
    replace(index, {
      ...message,
      content: JSON.stringify({ success: true, result: { notice: 'Older page result omitted.' } }),
    });
  }
  for (let index = 0; index < trimmed.length && size > REFERENCE_MAX_HISTORY_CHARS; index += 1) {
    replace(index, referenceMinimizeHistoricalMessage(trimmed[index]), true);
  }
  return trimmed;
};
const countJsonWork = (fn) => {
  const originalParse = JSON.parse;
  const originalStringify = JSON.stringify;
  let parses = 0;
  let stringifies = 0;
  JSON.parse = (...args) => {
    parses += 1;
    return originalParse(...args);
  };
  JSON.stringify = (...args) => {
    stringifies += 1;
    return originalStringify(...args);
  };
  try {
    return { value: fn(), parses, stringifies };
  } finally {
    JSON.parse = originalParse;
    JSON.stringify = originalStringify;
  }
};
const expectHistoryParity = (input, options) => {
  const actual = compactPageTaskHistory(input, options);
  const expected = referenceCompactPageTaskHistory(input, options);
  expect(JSON.stringify(actual)).toBe(JSON.stringify(expected));
  return actual;
};
it('separates same-label controls by their stable hint', () => {
  const rowA = makeActTargetKey({ tag: 'button', role: 'button', label: 'Toggle', domId: 'row-a' });
  const rowB = makeActTargetKey({ tag: 'button', role: 'button', label: 'Toggle', domId: 'row-b' });
  expect(rowA).not.toBe(rowB);
});
it('keeps the key when only the label changes', () => {
  const before = makeActTargetKey({ tag: 'button', role: 'button', label: 'Open', domId: 'row-a' });
  const after = makeActTargetKey({ tag: 'button', role: 'button', label: 'Close', domId: 'row-a' });
  expect(after).toBe(before);
});
it('falls back to the label when no stable hint exists', () => {
  const open = makeActTargetKey({ tag: 'button', label: 'Open' });
  const close = makeActTargetKey({ tag: 'button', label: 'Close' });
  expect(open).not.toBe(close);
});
it('separates radio controls sharing a name by their label', () => {
  const monthly = makeActTargetKey({
    tag: 'input',
    type: 'radio',
    role: 'radio',
    name: 'plan',
    label: 'Monthly',
  });
  const annual = makeActTargetKey({
    tag: 'input',
    type: 'radio',
    role: 'radio',
    name: 'plan',
    label: 'Annual',
  });
  expect(monthly).not.toBe(annual);
});
describe('makeActSnapshotStateKey', () => {
  it('changes for control, value, and scroll deltas with a constant fingerprint', () => {
    const base = {
      snapshotId: 'snap-1',
      url: 'https://example.test/form',
      fingerprint: 'constant-top-frame',
      scroll: { x: 0, y: 0 },
      elements: [{ index: 0, tag: 'button', label: 'Details', value: '' }],
      formNotices: [],
    };
    const key = makeActSnapshotStateKey(base);
    expect(key).toBeTruthy();
    expect(makeActSnapshotStateKey({ ...base })).toBe(key);
    expect(
      makeActSnapshotStateKey({
        ...base,
        elements: [{ ...base.elements[0], value: 'Cedar' }],
      })
    ).not.toBe(key);
    expect(makeActSnapshotStateKey({ ...base, scroll: { x: 0, y: 240 } })).not.toBe(key);
    expect(
      makeActSnapshotStateKey({
        ...base,
        elements: [...base.elements, { index: 1, tag: 'button', label: 'Next', value: '' }],
      })
    ).not.toBe(key);
  });
  it('reuses the cached key for the same snapshot object', () => {
    let elementReads = 0;
    const element = { index: 0, tag: 'button', label: 'Details' };
    Object.defineProperty(element, 'value', {
      enumerable: true,
      get() {
        elementReads += 1;
        return '';
      },
    });
    const snapshot = {
      url: 'https://example.test/form',
      fingerprint: 'constant-top-frame',
      scroll: { x: 0, y: 0 },
      elements: [element],
      formNotices: [],
    };
    const key = makeActSnapshotStateKey(snapshot);
    const readsAfterFirst = elementReads;
    expect(readsAfterFirst).toBeGreaterThan(0);
    expect(makeActSnapshotStateKey(snapshot)).toBe(key);
    expect(elementReads).toBe(readsAfterFirst);
  });
  it('recomputes after in-place snapshot mutation and restores on revert', () => {
    const snapshot = {
      url: 'https://example.test/form',
      routeId: 'route-1',
      fingerprint: 'constant-top-frame',
      scroll: { x: 0, y: 0 },
      elements: [{ index: 0, tag: 'button', label: 'Details', value: '' }],
      formNotices: [],
    };
    const key = makeActSnapshotStateKey(snapshot);
    snapshot.fingerprint = 'changed-top-frame';
    expect(makeActSnapshotStateKey(snapshot)).not.toBe(key);
    snapshot.fingerprint = 'constant-top-frame';
    expect(makeActSnapshotStateKey(snapshot)).toBe(key);
    snapshot.routeId = 'route-2';
    expect(makeActSnapshotStateKey(snapshot)).not.toBe(key);
    snapshot.routeId = 'route-1';
    snapshot.url = 'https://example.test/next';
    expect(makeActSnapshotStateKey(snapshot)).not.toBe(key);
    snapshot.url = 'https://example.test/form';
    snapshot.scroll.y = 240;
    expect(makeActSnapshotStateKey(snapshot)).not.toBe(key);
    snapshot.scroll.y = 0;
    snapshot.elements.push({ index: 1, tag: 'button', label: 'Next', value: '' });
    expect(makeActSnapshotStateKey(snapshot)).not.toBe(key);
    snapshot.elements.pop();
    expect(makeActSnapshotStateKey(snapshot)).toBe(key);
    const elements = snapshot.elements;
    snapshot.elements = [...elements];
    expect(makeActSnapshotStateKey(snapshot)).toBe(key);
    snapshot.elements = [...elements, { index: 1, tag: 'button', label: 'Next', value: '' }];
    expect(makeActSnapshotStateKey(snapshot)).not.toBe(key);
  });
});

describe('recordActAction toggle detection', () => {
  const click = (memory, overrides = {}) =>
    recordActAction(memory, {
      action: 'page_click',
      targetKey: 'target-1',
      target: { tag: 'button', label: 'Toggle' },
      receipt: { disposition: 'delivered_verified' },
      ...overrides,
    });
  it('does not block a target from toast-only effects', () => {
    const memory = createActWorkingMemory();
    click(memory, {
      beforeFingerprint: 'aaaa',
      afterFingerprint: 'bbbb',
      scopeDiff: { changes: [{ kind: 'added' }] },
    });
    click(memory, {
      beforeFingerprint: 'bbbb',
      afterFingerprint: 'cccc',
      scopeDiff: { changes: [{ kind: 'added' }] },
    });
    const third = click(memory, {
      beforeFingerprint: 'cccc',
      afterFingerprint: 'dddd',
      scopeDiff: { changes: [{ kind: 'added' }] },
    });
    expect([third.toggleDetected, memory.toggleBlockedTargetKey]).toEqual([false, '']);
  });
  it('blocks a real toggle that returns to the prior state', () => {
    const memory = createActWorkingMemory();
    click(memory, { beforeFingerprint: 'aaaa', afterFingerprint: 'bbbb' });
    const second = click(memory, { beforeFingerprint: 'bbbb', afterFingerprint: 'aaaa' });
    expect([second.toggleDetected, memory.toggleBlockedTargetKey]).toEqual([true, 'target-1']);
  });
  it('blocks a before/after pair repeated three times', () => {
    const memory = createActWorkingMemory();
    click(memory, { beforeFingerprint: 'aaaa', afterFingerprint: 'bbbb' });
    click(memory, { beforeFingerprint: 'aaaa', afterFingerprint: 'bbbb' });
    const third = click(memory, { beforeFingerprint: 'aaaa', afterFingerprint: 'bbbb' });
    expect(third.toggleDetected).toBe(true);
  });
});

describe('recordPageTaskNote tabId normalization', () => {
  it('preserves null and undefined tabId instead of coercing to 0', () => {
    const run = { pageActions: { notes: [] } };
    expect(recordPageTaskNote(run, 'first note', null).note.tabId).toBeNull();
    expect(recordPageTaskNote(run, 'second note', undefined).note.tabId).toBeNull();
    expect(recordPageTaskNote(run, 'third note', 7).note.tabId).toBe(7);
    expect(recordPageTaskNote(run, 'fourth note', 0).note.tabId).toBe(0);
    expect(recordPageTaskNote(run, 'fifth note', 'invalid').note.tabId).toBeNull();
  });
});

describe('compactPageTaskHistory parity and caching', () => {
  const elements = Array.from({ length: 180 }, (_, i) => ({
    index: i,
    tag: i % 3 ? 'a' : 'button',
    role: i % 3 ? 'link' : 'button',
    label: `Control ${i} some label text here`,
    href: `https://example.com/path/${i}`,
    text: `Item ${i} `.repeat(6),
  }));
  const snapshot = (step, overrides = {}) => ({
    snapshotId: `snap-${step}`,
    url: `https://example.com/page/${step}`,
    title: `Page ${step}`,
    fingerprint: 'f'.repeat(32),
    header: 'Header',
    content: Array.from(
      { length: 120 },
      (_, i) => `[${i}] <a href="/x">Item ${i} description text here</a>`
    ).join('\n'),
    elements,
    regions: [{ id: 'main', elementCount: 180 }],
    scroll: { x: 0, y: step },
    scrollContainers: [],
    formNotices: [],
    routeChanged: false,
    truncated: false,
    ...overrides,
  });
  const toolSnapshotResult = (step, { tabId = 1, success = true, ...overrides } = {}) =>
    JSON.stringify({
      success,
      result: {
        tabId,
        actionReceipt: { disposition: 'delivered_verified' },
        snapshot: snapshot(step, overrides),
      },
    });
  const runActTurns = (compact, toolContents, activeTabId = 1) => {
    let history = [{ role: 'user', content: 'Complete the task across many steps' }];
    for (let step = 0; step < toolContents.length; step += 1) {
      history.push({
        role: 'assistant',
        content: '',
        tool_calls: [
          {
            id: `c${step}`,
            type: 'function',
            function: { name: 'page_get_state', arguments: '{}' },
          },
        ],
      });
      history.push({
        role: 'tool',
        tool_call_id: `c${step}`,
        name: 'page_get_state',
        content: toolContents[step],
      });
      history = compact(history, { activeTabId });
    }
    return history;
  };

  it('matches the reference output byte-for-byte across a 300-turn Act run with 30KB snapshots and hits caches', () => {
    const toolContents = Array.from({ length: 300 }, (_, step) => toolSnapshotResult(step));
    const baselineRun = countJsonWork(() =>
      runActTurns(referenceCompactPageTaskHistory, toolContents)
    );
    const optimizedRun = countJsonWork(() => runActTurns(compactPageTaskHistory, toolContents));
    expect(JSON.stringify(optimizedRun.value)).toBe(JSON.stringify(baselineRun.value));
    expect(optimizedRun.value).toHaveLength(601);
    expect(optimizedRun.value.reduce((sum, m) => sum + String(m.content).length, 0)).toBe(122_837);
    expect(baselineRun.parses).toBeGreaterThan(40_000);
    expect(optimizedRun.parses).toBeLessThan(700);
    expect(optimizedRun.parses).toBeLessThan(baselineRun.parses / 50);
    expect(optimizedRun.stringifies).toBeLessThan(baselineRun.stringifies / 2);
    const repeat = countJsonWork(() =>
      compactPageTaskHistory(optimizedRun.value, { activeTabId: 1 })
    );
    const settled = countJsonWork(() => compactPageTaskHistory(repeat.value, { activeTabId: 1 }));
    expect(repeat.parses).toBeLessThanOrEqual(1);
    expect(settled.parses).toBe(0);
    expect(JSON.stringify(repeat.value)).toBe(JSON.stringify(baselineRun.value));
  });

  it('matches reference across turns when capped fields end with boundary whitespace', () => {
    const boundaryTitle = `${'x'.repeat(159)} `;
    const boundarySnapshotId = `${'s'.repeat(127)} `;
    const toolContents = Array.from({ length: 4 }, (_, step) =>
      toolSnapshotResult(step, { title: boundaryTitle, snapshotId: boundarySnapshotId })
    );
    const baseline = runActTurns(referenceCompactPageTaskHistory, toolContents);
    const optimized = runActTurns(compactPageTaskHistory, toolContents);
    expect(JSON.stringify(optimized)).toBe(JSON.stringify(baseline));
    const fresh = compactPageTaskHistory(JSON.parse(JSON.stringify(optimized)), { activeTabId: 1 });
    expect(JSON.stringify(fresh)).toBe(JSON.stringify(optimized));
  });
  it('matches the reference output for duplicate snapshots, malformed JSON, snapshot-like text, and mixed or empty histories', () => {
    const history = [
      { role: 'user', content: 'Start' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [
          { id: 'a1', type: 'function', function: { name: 'page_get_state', arguments: '{}' } },
        ],
      },
      {
        role: 'tool',
        tool_call_id: 'a1',
        name: 'page_get_state',
        content: toolSnapshotResult(1, { tabId: 1 }),
      },
      {
        role: 'tool',
        tool_call_id: 'a2',
        name: 'page_get_state',
        content: toolSnapshotResult(1, { tabId: 1 }),
      },
      {
        role: 'tool',
        tool_call_id: 'a3',
        name: 'page_get_state',
        content: toolSnapshotResult(2, { tabId: 2 }),
      },
      { role: 'tool', tool_call_id: 'a4', content: '{"result":{"snapshot":' },
      {
        role: 'tool',
        tool_call_id: 'a5',
        content: JSON.stringify({ success: true, result: { text: 'snapshot but not action' } }),
      },
      { role: 'tool', tool_call_id: 'a6', content: 'snapshot plain text' },
      { role: 'tool', tool_call_id: 'a7', content: '' },
      { role: 'tool', tool_call_id: 'a8', content: 0 },
      { role: 'user', content: 'x'.repeat(13_000) },
      {
        role: 'user',
        content: 'y'.repeat(13_000),
        _promptPaulContext: { type: 'context' },
      },
      {
        role: 'assistant',
        content: '',
        tool_calls: [
          {
            id: 'a9',
            type: 'function',
            function: { name: 'page_click', arguments: '{"index":1}' },
          },
        ],
      },
      {
        role: 'tool',
        tool_call_id: 'a9',
        name: 'page_click',
        content: JSON.stringify({ success: true, result: { text: 'clicked' } }),
      },
      null,
      'raw message',
    ];
    for (const options of [{ activeTabId: 1 }, { activeTabId: 2 }, { activeTabId: null }, {}]) {
      expectHistoryParity(history, options);
    }
    expect(compactPageTaskHistory([], { activeTabId: 1 })).toEqual([]);
    expect(compactPageTaskHistory(null)).toEqual([]);
    expect(compactPageTaskHistory(undefined)).toEqual([]);
    expect(compactPageTaskHistory('not an array')).toEqual([]);
  });

  it('returns canonical already-compacted snapshots unchanged and matches reference for lookalikes and tab changes', () => {
    const canonicalPayload = {
      success: true,
      result: {
        tabId: 1,
        snapshot: {
          snapshotId: 'snap-old',
          url: 'https://example.test/old',
          title: 'Old page',
          fingerprint: 'f'.repeat(32),
          compacted: true,
        },
        notice: REFERENCE_COMPACTED_NOTICE,
      },
    };
    const canonicalContent = JSON.stringify(canonicalPayload);
    const canonicalMessage = { role: 'tool', tool_call_id: 'old', content: canonicalContent };
    const singleInput = [
      { role: 'user', content: 'Start' },
      canonicalMessage,
      {
        role: 'tool',
        tool_call_id: 'newer',
        name: 'page_get_state',
        content: toolSnapshotResult(9, { tabId: 1 }),
      },
    ];
    const singleOutput = compactPageTaskHistory(singleInput, { activeTabId: 1 });
    expect(singleOutput[1]).toBe(canonicalMessage);
    expect(JSON.stringify(singleOutput)).toBe(
      JSON.stringify(referenceCompactPageTaskHistory(singleInput, { activeTabId: 1 }))
    );
    const makeHistory = () => {
      const noTab = JSON.parse(JSON.stringify(canonicalPayload));
      delete noTab.result.tabId;
      const extra = JSON.parse(JSON.stringify(canonicalPayload));
      extra.result.extra = 'keep?';
      const wrongNotice = JSON.parse(JSON.stringify(canonicalPayload));
      wrongNotice.result.notice = 'Other notice';
      const uncapped = JSON.parse(JSON.stringify(canonicalPayload));
      uncapped.result.snapshot.snapshotId = `  ${'漢'.repeat(200)} `;
      uncapped.result.snapshot.url = `https://example.test/${'x'.repeat(200)}`;
      return [
        { role: 'user', content: 'Start' },
        { role: 'tool', tool_call_id: 'old', content: canonicalContent },
        { role: 'tool', tool_call_id: 'notab', content: JSON.stringify(noTab) },
        {
          role: 'tool',
          tool_call_id: 'pretty',
          content: JSON.stringify(canonicalPayload, null, 2),
        },
        { role: 'tool', tool_call_id: 'extra', content: JSON.stringify(extra) },
        { role: 'tool', tool_call_id: 'wrong', content: JSON.stringify(wrongNotice) },
        { role: 'tool', tool_call_id: 'uncapped', content: JSON.stringify(uncapped) },
        {
          role: 'tool',
          tool_call_id: 'newer',
          name: 'page_get_state',
          content: toolSnapshotResult(10, { tabId: 1 }),
        },
      ];
    };
    const fixture = makeHistory();
    for (const options of [{ activeTabId: 1 }, { activeTabId: 2 }, { activeTabId: null }, {}]) {
      expectHistoryParity(fixture, options);
    }
    let referenceHistory = makeHistory();
    let optimizedHistory = makeHistory();
    for (const activeTabId of [null, 1, 1, 2, null, 1]) {
      const reference = referenceCompactPageTaskHistory(referenceHistory, { activeTabId });
      const actual = compactPageTaskHistory(optimizedHistory, { activeTabId });
      expect(JSON.stringify(actual)).toBe(JSON.stringify(reference));
      referenceHistory = reference;
      optimizedHistory = actual;
    }
  });

  it('invalidates cached parses and compactions after in-place message mutation', () => {
    const oldMessage = {
      role: 'tool',
      tool_call_id: 'old',
      name: 'page_get_state',
      content: toolSnapshotResult(1, { tabId: 1 }),
    };
    const latestMessage = {
      role: 'tool',
      tool_call_id: 'latest',
      name: 'page_get_state',
      content: toolSnapshotResult(3, { tabId: 1 }),
    };
    const malformed = {
      role: 'tool',
      tool_call_id: 'bad',
      content: '{"result":{"snapshot":',
    };
    const history = [{ role: 'user', content: 'Start' }, oldMessage, latestMessage, malformed];
    const first = countJsonWork(() => compactPageTaskHistory(history, { activeTabId: 1 }));
    expect(first.parses).toBe(3);
    expect(JSON.stringify(first.value)).toBe(
      JSON.stringify(referenceCompactPageTaskHistory(history, { activeTabId: 1 }))
    );
    const cached = countJsonWork(() => compactPageTaskHistory(history, { activeTabId: 1 }));
    expect(cached.parses).toBe(0);
    oldMessage.content = toolSnapshotResult(2, { tabId: 1, title: 'Changed 漢字' });
    const mutated = countJsonWork(() => compactPageTaskHistory(history, { activeTabId: 1 }));
    expect(mutated.parses).toBe(1);
    expect(JSON.stringify(mutated.value)).toBe(
      JSON.stringify(referenceCompactPageTaskHistory(history, { activeTabId: 1 }))
    );
    expect(mutated.value.some((m) => String(m.content).includes('snap-2'))).toBe(true);
    malformed.content = toolSnapshotResult(4, { tabId: 1 });
    const mutatedAgain = countJsonWork(() => compactPageTaskHistory(history, { activeTabId: 1 }));
    expect(mutatedAgain.parses).toBe(1);
    expect(JSON.stringify(mutatedAgain.value)).toBe(
      JSON.stringify(referenceCompactPageTaskHistory(history, { activeTabId: 1 }))
    );
    const target = mutatedAgain.value.find((m) => m?.tool_call_id === 'old');
    const canonicalCompacted = target.content;
    target.content = JSON.stringify(JSON.parse(canonicalCompacted), null, 2);
    const mutatedCompacted = compactPageTaskHistory(mutatedAgain.value, { activeTabId: 1 });
    expect(JSON.stringify(mutatedCompacted)).toBe(
      JSON.stringify(referenceCompactPageTaskHistory(mutatedAgain.value, { activeTabId: 1 }))
    );
    expect(mutatedCompacted.find((m) => m?.tool_call_id === 'old').content).toBe(
      canonicalCompacted
    );
  });

  it('matches reference output for CJK snapshots and history size caps, omissions, and truncation', () => {
    const cjk = '漢字かなカナ 任务记录，包含标点。'.repeat(1200);
    const cjkSnapshotResult = (step) =>
      JSON.stringify({
        success: false,
        result: {
          tabId: 1,
          snapshot: {
            snapshotId: `快照-${step}-${'汉'.repeat(200)}`,
            url: `https://example.test/路径/${'文'.repeat(200)}`,
            title: `标题 ${'字'.repeat(300)}`,
            fingerprint: `指纹${'a'.repeat(300)}`,
            extra: cjk,
          },
        },
      });
    const smallHistory = [
      { role: 'user', content: '开始' },
      { role: 'tool', tool_call_id: 'c1', content: cjkSnapshotResult(1) },
      { role: 'tool', tool_call_id: 'c2', content: cjkSnapshotResult(2) },
    ];
    const smallResult = expectHistoryParity(smallHistory, { activeTabId: 1 });
    const compactedPayload = JSON.parse(smallResult[1].content);
    expect(compactedPayload.success).toBe(false);
    expect(compactedPayload.result.snapshot.snapshotId).toContain('快照-1-');
    expect(compactedPayload.result.snapshot.snapshotId).toHaveLength(128);
    expect(compactedPayload.result.snapshot.url).toHaveLength(120);
    expect(compactedPayload.result.snapshot.title).toHaveLength(160);
    expect(compactedPayload.result.snapshot.fingerprint).toHaveLength(160);
    const largeHistory = [
      { role: 'user', content: '开始' },
      { role: 'tool', tool_call_id: 't1', content: cjkSnapshotResult(1) },
      { role: 'tool', tool_call_id: 't2', content: cjkSnapshotResult(2) },
      { role: 'tool', tool_call_id: 't3', content: `compacted ${'x'.repeat(5000)}` },
      {
        role: 'assistant',
        content: '',
        tool_calls: [
          {
            id: 'tc',
            type: 'function',
            function: {
              name: 'page_click',
              arguments: '{"index":1,"reason":"漢字"}'.repeat(20),
            },
          },
        ],
      },
    ];
    for (let i = 0; i < 40; i += 1) largeHistory.push({ role: 'user', content: `${i} ${cjk}` });
    const largeResult = expectHistoryParity(largeHistory, { activeTabId: 1 });
    expect(
      largeResult.some(
        (m) =>
          typeof m?.content === 'string' &&
          m.content.includes('[Older message content truncated for this task.]')
      )
    ).toBe(true);
    expect(
      largeResult.some(
        (m) => typeof m?.content === 'string' && m.content.includes('[Older task context omitted.]')
      )
    ).toBe(true);
    const omissionHistory = [
      { role: 'user', content: 'Start' },
      { role: 'tool', tool_call_id: 'big', content: `compacted ${'x'.repeat(400_000)}` },
    ];
    const omissionResult = expectHistoryParity(omissionHistory, { activeTabId: 1 });
    expect(JSON.parse(omissionResult[1].content)).toEqual({
      success: true,
      result: { notice: 'Older page result omitted.' },
    });
  });

  it('matches reference output and parse counts for a sliding 150-message non-Act tool window', () => {
    const content = JSON.stringify({
      ok: true,
      code: `function snapshot(){ return "${'y'.repeat(2400)}"; }`,
    });
    const runWindow = (compact) => {
      let history = [{ role: 'user', content: 'long coding chat' }];
      for (let turn = 0; turn < 300; turn += 1) {
        history.push({
          role: 'assistant',
          content: '',
          tool_calls: [
            {
              id: `c${turn}`,
              type: 'function',
              function: { name: 'read_url', arguments: '{}' },
            },
          ],
        });
        history.push({
          role: 'tool',
          tool_call_id: `c${turn}`,
          name: 'read_url',
          content,
        });
        if (history.length > 150) history = history.slice(-150);
        history = compact(history, { activeTabId: null });
      }
      return history;
    };
    const baselineRun = countJsonWork(() => runWindow(referenceCompactPageTaskHistory));
    const optimizedRun = countJsonWork(() => runWindow(compactPageTaskHistory));
    expect(JSON.stringify(optimizedRun.value)).toBe(JSON.stringify(baselineRun.value));
    expect(optimizedRun.value).toHaveLength(150);
    expect(baselineRun.parses).toBeGreaterThan(10_000);
    expect(optimizedRun.parses).toBeLessThan(350);
    expect(optimizedRun.parses).toBeLessThan(baselineRun.parses / 30);
    const repeat = countJsonWork(() =>
      compactPageTaskHistory(optimizedRun.value, { activeTabId: null })
    );
    expect(repeat.parses).toBe(0);
  });
});
