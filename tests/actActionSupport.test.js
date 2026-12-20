/**
 * @fileoverview Act action receipt precedence and unexpected navigation.
 * @module actActionSupport.test
 */

import { describe, expect, it } from 'vitest';
import {
  buildPageActionReceipt,
  isAlreadySatisfiedPageAction,
} from '../src/act/ActActionSupport.js';
import { hasObservedPageScrollMovement } from '../src/act/ActScrollState.js';

describe('buildPageActionReceipt', () => {
  it('overrides an executor supplied verified receipt on unexpected navigation', () => {
    const receipt = buildPageActionReceipt(
      'page_click',
      {
        actionReceipt: {
          disposition: 'delivered_verified',
          evidence: { kind: 'navigation_observed' },
        },
      },
      null,
      null,
      true,
      true
    );

    expect(receipt).toEqual({
      disposition: 'delivered_unverified',
      evidence: { kind: 'page_changed_during_action', changed: true },
    });
  });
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
    expect(isAlreadySatisfiedPageAction('page_input', { text: '' }, target({ value: '' }))).toBe(
      false
    );
    expect(
      isAlreadySatisfiedPageAction('page_set_value', { value: '' }, target({ value: '' }))
    ).toBe(false);
  });

  it('never skips submit, append, sensitive, changed, or oversized values', () => {
    expect(
      isAlreadySatisfiedPageAction('page_input', { text: 'Ada', submit: true }, target())
    ).toBe(false);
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

describe('keyed scroll container movement', () => {
  it('compares containers by stable key when indices reorder', () => {
    const before = {
      scrollContainers: [{ index: 0, key: 'a', top: 0, left: 0 }],
    };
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
});
