import { describe, expect, it } from 'vitest';
import {
  buildPageActionReceipt,
  isAlreadySatisfiedPageAction,
} from '../src/act/ActActionSupport.js';
import { ActTabExecutionMethods } from '../src/act/ActTabExecution.js';
import { hasObservedPageScrollMovement } from '../src/act/ActScrollState.js';
import { pageActionReceipt } from './helpers/runOrchestrator.js';
import { eq } from './helpers/assertions.js';
it('overrides an executor supplied verified receipt on unexpected navigation', () => {
  const receipt = buildPageActionReceipt(
    'page_click',
    { actionReceipt: pageActionReceipt('delivered_verified', { kind: 'navigation_observed' }) },
    null,
    null,
    true,
    true
  );
  expect(receipt).toEqual(
    pageActionReceipt('delivered_unverified', { kind: 'page_changed_during_action', changed: true })
  );
});
it('preserves a supplied verified scroll receipt when top-frame scroll is unchanged', () => {
  const unchanged = { scroll: { x: 0, y: 0 } };
  const receipt = buildPageActionReceipt(
    'page_scroll',
    {
      actionReceipt: pageActionReceipt('delivered_verified', {
        kind: 'scroll_position',
        changed: true,
        scope: 'frame',
      }),
    },
    unchanged,
    unchanged,
    false,
    false
  );
  expect(receipt).toEqual(
    pageActionReceipt('delivered_verified', {
      kind: 'scroll_position',
      changed: true,
      scope: 'frame',
    })
  );
});
it('derives a page_scroll receipt from snapshots when none is supplied', () => {
  const before = { scroll: { x: 0, y: 0 } };
  const after = { scroll: { x: 0, y: 200 } };
  expect(buildPageActionReceipt('page_scroll', {}, before, after, false, false)).toEqual(
    pageActionReceipt('delivered_verified', { kind: 'scroll_position', changed: true })
  );
  expect(buildPageActionReceipt('page_scroll', {}, before, before, false, false)).toEqual(
    pageActionReceipt('delivered_unverified', { kind: 'scroll_position', changed: false })
  );
});
it('overrides a page_scroll supplied receipt on unexpected navigation', () => {
  const receipt = buildPageActionReceipt(
    'page_scroll',
    { actionReceipt: pageActionReceipt('delivered_verified', { kind: 'scroll_position' }) },
    null,
    null,
    true,
    true
  );
  expect(receipt).toEqual(
    pageActionReceipt('delivered_unverified', { kind: 'page_changed_during_action', changed: true })
  );
});
describe('already satisfied page actions', () => {
  const target = (overrides = {}) => ({
    tag: 'input',
    label: 'Name',
    value: 'Ada',
    sensitive: false,
    ...overrides,
  });
  it('treats matching non-sensitive input, select, and value targets as no-ops', () => {
    expect(isAlreadySatisfiedPageAction('page_input', { text: 'Ada' }, target())).toBe(true);
    expect(
      isAlreadySatisfiedPageAction(
        'page_select',
        { option: 'japan' },
        target({ tag: 'select', value: 'Japan' })
      )
    ).toBe(true);
    expect(
      isAlreadySatisfiedPageAction(
        'page_set_value',
        { value: '70' },
        target({ type: 'range', value: '70' })
      )
    ).toBe(true);
  });
  it('never treats an empty input or value as an already-satisfied no-op', () => {
    eq(isAlreadySatisfiedPageAction('page_input', { text: '' }, target({ value: '' })), false);
    eq(isAlreadySatisfiedPageAction('page_set_value', { value: '' }, target({ value: '' })), false);
  });
  it('never skips submit, append, sensitive, changed, or oversized values', () => {
    eq(isAlreadySatisfiedPageAction('page_input', { text: 'Ada', submit: true }, target()), false);
    expect(isAlreadySatisfiedPageAction('page_input', { text: ' Ada' }, target())).toBe(false);
    expect(
      isAlreadySatisfiedPageAction('page_input', { text: 'Ada', mode: 'append' }, target())
    ).toBe(false);
    expect(
      isAlreadySatisfiedPageAction('page_input', { text: 'Ada' }, target({ sensitive: true }))
    ).toBe(false);
    expect(isAlreadySatisfiedPageAction('page_input', { text: 'Birch' }, target())).toBe(false);
    expect(
      isAlreadySatisfiedPageAction(
        'page_input',
        { text: 'x'.repeat(200) },
        target({ value: 'x'.repeat(200) })
      )
    ).toBe(false);
    expect(isAlreadySatisfiedPageAction('page_click', { text: 'Ada' }, target())).toBe(false);
    expect(isAlreadySatisfiedPageAction('page_input', { text: 'Ada' }, null)).toBe(false);
  });
});
it('compares containers by stable key when indices reorder', () => {
  const before = { scrollContainers: [{ index: 0, key: 'a', top: 0, left: 0 }] };
  const after = {
    scrollContainers: [
      { index: 0, key: 'b', top: 0, left: 0 },
      { index: 1, key: 'a', top: 120, left: 0 },
    ],
  };
  expect(hasObservedPageScrollMovement(before, after)).toBe(true);
  expect(
    hasObservedPageScrollMovement(before, {
      scrollContainers: [
        { index: 0, key: 'b', top: 0, left: 0 },
        { index: 1, key: 'a', top: 0, left: 0 },
      ],
    })
  ).toBe(false);
});
it('does not stamp page_list_tabs receipts as owned_tab_closed', async () => {
  const pa = { enabled: true, budgets: { observation: 0 }, budgetWarnings: new Set(), actions: 0 };
  const run = {
    id: 'run-list',
    pageActions: pa,
    abortController: new AbortController(),
  };
  const ctx = Object.assign(Object.create(ActTabExecutionMethods.prototype), {
    activeRuns: new Map([['run-list', run]]),
    pageTabExecutor: async () => ({
      targetTabId: 7,
      tabs: [{ tabId: 7, title: 'Source', url: 'https://example.test/' }],
    }),
    _emitEvent: () => {},
    _parseToolArguments: () => ({}),
    _currentPageActionTabId: () => 7,
    _guardedPageActionSite: async () => null,
    _getPageActionSourceUrl: async () => 'https://example.test/',
    _readPageActionTabUrl: async () => 'https://example.test/',
    _pageActionBudgetBucket: () => 'observation',
    _savePageActionCheckpoint: async () => {},
    _assertPageActionRunActive: () => {},
    _settlePageActionCheckpoint: async () => {},
    _clearPageActionInFlight: () => {},
  });
  const response = await ctx._executePageTabAction('run-list', 'page_list_tabs', {
    id: 'tc-1',
    function: { name: 'page_list_tabs', arguments: '{}' },
  });
  expect(response.result.actionReceipt).toEqual(
    pageActionReceipt('delivered_verified', { kind: 'owned_tabs_listed' })
  );
  expect(response.result.actionReceipt.evidence.kind).not.toBe('owned_tab_closed');
});
