/**
 * @fileoverview PageTabController contract: owned-tab bounds, source-tab
 * isolation, unsafe-URL rejection, and run cleanup.
 * @module pageTabControllerTest
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ACT_TAB_CAPS } from '../src/act/ActLimits.js';
import { PageTabController } from '../src/orchestrator/PageTabController.js';

describe('PageTabController', () => {
  let tabs;
  let controller;

  beforeEach(() => {
    tabs = new Map([
      [1, { id: 1, title: 'Source', url: 'https://example.com/start?secret=1', active: true }],
    ]);
    let nextTabId = 2;
    globalThis.chrome = {
      tabs: {
        query: vi.fn(async () => Array.from(tabs.values())),
        get: vi.fn(async (tabId) => {
          const tab = tabs.get(tabId);
          if (!tab) throw new Error('missing tab');
          return tab;
        }),
        create: vi.fn(async ({ url, active }) => {
          const tab = { id: nextTabId++, title: 'Opened', url, active };
          tabs.set(tab.id, tab);
          return tab;
        }),
        update: vi.fn(async (tabId, change) => {
          const tab = tabs.get(tabId);
          if (!tab) throw new Error('missing tab');
          Object.assign(tab, change);
          return tab;
        }),
        remove: vi.fn(async (tabId) => tabs.delete(tabId)),
        group: vi.fn(async ({ groupId }) => groupId || 7),
      },
    };
    controller = new PageTabController();
    controller.registerRun('run-1', 1);
  });

  it('lists bounded metadata and owns only registered tabs', async () => {
    const result = await controller.execute('run-1', 'page_list_tabs');
    expect(result.tabs).toEqual([
      { tabId: 1, title: 'Source', url: 'https://example.com/start', active: true },
    ]);
    expect(chrome.tabs.query).toHaveBeenCalledTimes(1);
    expect(chrome.tabs.get).not.toHaveBeenCalled();
  });

  it('goes back only in an owned tab and checks readiness before returning', async () => {
    chrome.tabs.goBack = vi.fn(async (tabId) => {
      tabs.get(tabId).url = 'https://example.com/previous';
    });
    controller.ensureTabReady = vi.fn(async () => {});
    await expect(controller.execute('run-1', 'page_go_back', { tabId: 99 })).rejects.toMatchObject({
      code: 'PAGE_TAB_NOT_OWNED',
    });
    expect(chrome.tabs.goBack).not.toHaveBeenCalled();
    const result = await controller.execute('run-1', 'page_go_back', { tabId: 1 });
    expect(chrome.tabs.goBack).toHaveBeenCalledWith(1);
    expect(controller.ensureTabReady).toHaveBeenCalledWith(1, undefined);
    expect(result).toMatchObject({ targetTabId: 1, ready: true, navigated: true });
  });

  it('opens, switches, and closes only owned non-source tabs', async () => {
    const opened = await controller.execute('run-1', 'page_open_tab', {
      url: 'https://other.example/path',
      background: true,
    });
    expect(opened.openedTabId).toBe(2);
    expect(opened.targetTabId).toBe(1);
    await controller.execute('run-1', 'page_switch_tab', { tabId: 1 });
    await expect(controller.execute('run-1', 'page_close_tab', { tabId: 1 })).rejects.toMatchObject(
      { code: 'PAGE_TAB_SOURCE_CLOSE_BLOCKED' }
    );
    await controller.execute('run-1', 'page_close_tab', { tabId: 2 });
    expect(chrome.tabs.remove).toHaveBeenCalledWith(2);
  });

  it('enforces the canonical per-run owned-tab cap', async () => {
    for (let index = 0; index < ACT_TAB_CAPS.maxOwnedTabs - 1; index += 1) {
      await controller.execute('run-1', 'page_open_tab', {
        url: `https://site-${index}.example/`,
        background: true,
      });
    }
    expect(controller.getOwnedTabIds('run-1')).toHaveLength(ACT_TAB_CAPS.maxOwnedTabs);
    await expect(
      controller.execute('run-1', 'page_open_tab', {
        url: 'https://one-more.example/',
        background: true,
      })
    ).rejects.toMatchObject({ code: 'PAGE_TAB_LIMIT' });
  });

  it('keeps one work tab per site and never hijacks the source tab', async () => {
    // Same origin as the source tab: a work tab is created once, then reused.
    const first = await controller.execute('run-1', 'page_open_tab', {
      url: 'https://example.com/search',
      background: true,
    });
    expect(first.openedTabId).toBe(2);
    const second = await controller.execute('run-1', 'page_open_tab', {
      url: 'https://example.com/item/9',
      background: true,
    });
    expect(chrome.tabs.create).toHaveBeenCalledTimes(1);
    expect(second.openedTabId).toBe(2);
    expect(chrome.tabs.update).toHaveBeenCalledWith(2, { url: 'https://example.com/item/9' });
    // The source tab URL is untouched.
    expect((await chrome.tabs.get(1)).url).toBe('https://example.com/start?secret=1');
    // A different origin still opens a new tab.
    const third = await controller.execute('run-1', 'page_open_tab', {
      url: 'https://mail.example/inbox',
      background: true,
    });
    expect(third.openedTabId).toBe(3);
    expect(chrome.tabs.create).toHaveBeenCalledTimes(2);
  });

  it('returns the settled tab URL and switch target metadata after redirects', async () => {
    chrome.tabs.create.mockImplementationOnce(async () => {
      const tab = {
        id: 99,
        title: 'Redirected',
        url: 'http://127.0.0.1:8080/admin',
        active: false,
        status: 'unknown',
      };
      tabs.set(99, tab);
      return { id: 99, title: 'Opened', url: 'https://public.example/start', active: false };
    });
    const opened = await controller.execute('run-1', 'page_open_tab', {
      url: 'https://public.example/start',
      background: true,
    });
    expect(opened.tab.url).toBe('http://127.0.0.1:8080/admin');

    const switched = await controller.execute('run-1', 'page_switch_tab', { tabId: 99 });
    expect(switched.tab).toMatchObject({ tabId: 99, url: 'http://127.0.0.1:8080/admin' });
  });

  it('rejects unsafe in-place navigation URLs', async () => {
    await expect(
      controller.execute('run-1', 'page_navigate_tab', {
        tabId: 1,
        url: 'javascript:alert(1)',
      })
    ).rejects.toMatchObject({ code: 'PAGE_NAVIGATION_BLOCKED' });
    expect(chrome.tabs.update).not.toHaveBeenCalled();
  });

  it('refuses tab mutations once the run signal is aborted', async () => {
    await controller.execute('run-1', 'page_open_tab', {
      url: 'https://other.example/path',
      background: true,
    });
    chrome.tabs.update.mockClear();
    chrome.tabs.create.mockClear();
    chrome.tabs.remove.mockClear();
    chrome.tabs.goBack = vi.fn();
    const aborted = new AbortController();
    aborted.abort();
    const signal = aborted.signal;

    await expect(
      controller.execute('run-1', 'page_navigate_tab', {
        tabId: 1,
        url: 'https://example.com/next',
        signal,
      })
    ).rejects.toMatchObject({ name: 'AbortError' });
    await expect(
      controller.execute('run-1', 'page_open_tab', {
        url: 'https://other.example/next',
        background: true,
        signal,
      })
    ).rejects.toMatchObject({ name: 'AbortError' });
    await expect(
      controller.execute('run-1', 'page_go_back', { tabId: 1, signal })
    ).rejects.toMatchObject({ name: 'AbortError' });
    await expect(
      controller.execute('run-1', 'page_close_tab', { tabId: 2, signal })
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(chrome.tabs.update).not.toHaveBeenCalled();
    expect(chrome.tabs.create).not.toHaveBeenCalled();
    expect(chrome.tabs.remove).not.toHaveBeenCalled();
    expect(chrome.tabs.goBack).not.toHaveBeenCalled();
  });

  it('returns owned tab IDs for run cleanup', async () => {
    await controller.execute('run-1', 'page_open_tab', {
      url: 'https://other.example/path',
      background: true,
    });

    expect(controller.getOwnedTabIds('run-1')).toEqual([1, 2]);
    controller.disposeRun('run-1');
    expect(controller.getOwnedTabIds('run-1')).toEqual([]);
  });

  it('quarantines a failed tab and selects another owned tab', async () => {
    await controller.execute('run-1', 'page_open_tab', {
      url: 'https://other.example/path',
      background: true,
    });
    const recovery = controller.quarantine('run-1', 1, { code: 'PAGE_ACTION_TIMEOUT' });
    expect(recovery).toMatchObject({ tabId: 1, nextTargetTabId: 2, available: true });
    expect(controller.getTargetTabId('run-1')).toBe(2);
    expect(controller.getTabStatus('run-1', 1)).toMatchObject({
      status: 'unavailable',
      code: 'PAGE_ACTION_TIMEOUT',
    });
  });

  it('starts an errand in a dedicated background tab without touching the source tab', async () => {
    controller.ensureTabReady = vi.fn(async () => {});
    controller.registerRun('errand-1', 1, { errand: true });
    const opened = await controller.execute('errand-1', 'page_errand_start', {
      url: 'https://errand.example/task',
    });
    expect(chrome.tabs.create).toHaveBeenCalledWith({
      url: 'https://errand.example/task',
      active: false,
    });
    expect(opened).toMatchObject({
      errand: true,
      openedTabId: 2,
      targetTabId: 2,
      ready: true,
    });
    expect(controller.getOwnedTabIds('errand-1')).toEqual([2]);
    expect(controller.getTargetTabId('errand-1')).toBe(2);
    expect(chrome.tabs.update).not.toHaveBeenCalled();
    expect((await chrome.tabs.get(1)).url).toBe('https://example.com/start?secret=1');
    expect((await chrome.tabs.get(1)).active).toBe(true);

    // Tabs opened by the errand model also stay in the background.
    await controller.execute('errand-1', 'page_open_tab', {
      url: 'https://other.example/path',
    });
    expect(chrome.tabs.create).toHaveBeenLastCalledWith({
      url: 'https://other.example/path',
      active: false,
    });
    expect(chrome.tabs.update).not.toHaveBeenCalled();

    // Disposing the run leaves the errand tab open for review.
    controller.disposeRun('errand-1');
    expect(tabs.has(2)).toBe(true);
    expect(tabs.has(3)).toBe(true);
    expect(chrome.tabs.remove).not.toHaveBeenCalled();
  });

  it('closes an unready errand tab and returns a bounded failure without owning the source', async () => {
    controller.ensureTabReady = vi.fn(async () => {
      const error = new Error('bridge unavailable');
      error.code = 'PAGE_ACTION_NO_CONTENT_SCRIPT';
      throw error;
    });
    controller.registerRun('errand-fail', 1, { errand: true });
    await expect(
      controller.execute('errand-fail', 'page_errand_start', {
        url: 'https://errand.example/task',
      })
    ).rejects.toMatchObject({
      code: 'PAGE_ERRAND_TAB_NOT_READY',
      message: 'The background errand tab did not become ready. Try again.',
    });
    expect(chrome.tabs.remove).toHaveBeenCalledWith(2);
    expect(controller.getOwnedTabIds('errand-fail')).toEqual([]);
    expect(controller.getTargetTabId('errand-fail')).toBeNull();
    expect((await chrome.tabs.get(1)).url).toBe('https://example.com/start?secret=1');
  });
});
