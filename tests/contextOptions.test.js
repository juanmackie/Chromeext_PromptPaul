/**
 * @fileoverview Options recent-work manager rendering and handlers.
 * @module contextOptions.test
 */

import { describe, expect, it, vi } from 'vitest';
import { FakeElement, fakeDocument } from './helpers/fakeDom.js';
import { setupRecentWorkHandlers } from '../src/options/OptionsRecentWork.js';
import {
  RECENT_WORK_ENABLED_KEY,
  RECENT_WORK_ENTRIES_KEY,
  sanitizeRecentWorkVisit,
} from '../src/context/index.js';

const NOW = Date.UTC(2026, 0, 5, 12, 0, 0);

function createFakeStorage(initial = {}) {
  const data = { ...initial };
  return {
    data,
    async get(keys) {
      const list = Array.isArray(keys) ? keys : [keys];
      const out = {};
      for (const key of list) {
        if (Object.prototype.hasOwnProperty.call(data, key)) out[key] = data[key];
      }
      return out;
    },
    async set(values) {
      Object.assign(data, values);
    },
  };
}

function findById(root, id) {
  if (root.id === id) return root;
  for (const child of root.children || []) {
    const found = findById(child, id);
    if (found) return found;
  }
  return null;
}

function setup(overrides = {}) {
  const container = new FakeElement('div');
  const storage =
    overrides.storage ||
    createFakeStorage({
      [RECENT_WORK_ENABLED_KEY]: true,
      [RECENT_WORK_ENTRIES_KEY]: [
        sanitizeRecentWorkVisit(
          {
            url: 'https://stripe.com/invoices?token=secret#frag',
            title: 'Stripe Invoices',
            visitedAt: NOW - 5 * 60_000,
          },
          NOW
        ),
      ],
    });
  const toasts = [];
  const controller = setupRecentWorkHandlers({
    container,
    storage,
    document: fakeDocument,
    loadingManager: {
      showToast: (message, type) => toasts.push({ message, type }),
    },
    confirm: overrides.confirm || (() => false),
    now: () => NOW,
  });
  return { container, storage, controller, toasts };
}

describe('OptionsRecentWork', () => {
  it('renders the privacy explanation, toggle, bounded list, and empty state', async () => {
    const { container, controller } = setup();
    await controller.refresh();

    const toggle = findById(container, 'recentWorkEnabledToggle');
    const list = findById(container, 'recentWorkList');
    const empty = findById(container, 'recentWorkEmpty');
    const clear = findById(container, 'recentWorkClear');
    const text = container.text();

    expect(toggle.checked).toBe(true);
    expect(clear.disabled).toBe(false);
    expect(list.hidden).toBe(false);
    expect(empty.hidden).toBe(true);
    expect(list.children).toHaveLength(1);
    expect(list.text()).toContain('Stripe Invoices');
    expect(list.text()).toContain('stripe.com');
    expect(list.text()).not.toContain('secret');
    expect(text).toContain('Page text is never recorded');
    expect(text).toContain('incognito');
  });

  it('saves the enable/pause toggle and shows an empty state when no entries exist', async () => {
    const { container, storage, controller } = setup({ storage: createFakeStorage() });
    await controller.refresh();

    const toggle = findById(container, 'recentWorkEnabledToggle');
    const empty = findById(container, 'recentWorkEmpty');
    const list = findById(container, 'recentWorkList');
    expect(empty.hidden).toBe(false);
    expect(list.hidden).toBe(true);
    expect(findById(container, 'recentWorkClear').disabled).toBe(true);

    toggle.checked = false;
    toggle.dispatch('change');
    await vi.waitFor(() => expect(storage.data[RECENT_WORK_ENABLED_KEY]).toBe(false));
    await vi.waitFor(() =>
      expect(findById(container, 'recentWorkStatus').textContent).toContain('paused')
    );
    expect(toggle.disabled).toBe(false);
  });

  it('requires confirmation before clearing all stored entries', async () => {
    let confirmed = false;
    const confirmations = [];
    const { container, storage, controller, toasts } = setup({
      confirm: (message) => {
        confirmations.push(message);
        return confirmed;
      },
    });
    await controller.refresh();

    const clear = findById(container, 'recentWorkClear');
    await clear.click();
    expect(confirmations).toHaveLength(1);
    expect(storage.data[RECENT_WORK_ENTRIES_KEY]).toHaveLength(1);

    confirmed = true;
    await clear.click();
    await vi.waitFor(() => expect(storage.data[RECENT_WORK_ENTRIES_KEY]).toEqual([]));
    await vi.waitFor(() => expect(findById(container, 'recentWorkList').hidden).toBe(true));
    expect(findById(container, 'recentWorkEmpty').hidden).toBe(false);
    expect(toasts.at(-1)).toEqual({ message: 'Recent work cleared.', type: 'success' });
  });
});
