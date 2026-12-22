/**
 * @fileoverview Owned-tab registry for explicitly enabled page-action runs.
 * @module PageTabController
 */

import { sanitizePageActionUrl } from '../utils/pageDom.js';
import { ACT_TAB_CAPS, ACT_TAB_SETTLE } from '../act/index.js';

/**
 * Keep tab metadata small and free of query strings or fragments.
 * @param {object|null} tab
 * @returns {object|null}
 */
function safeTab(tab) {
  if (!tab?.id) return null;
  return {
    tabId: tab.id,
    title: String(tab.title || '').slice(0, 160),
    url: sanitizePageActionUrl(tab.url || ''),
    active: Boolean(tab.active),
  };
}

/**
 * Normalized comparison key for tab destinations: origin + path, ignoring query
 * strings and fragments so changing mail/search filters still match the tab
 * that already shows the destination. Returns '' for non-HTTP(S) URLs.
 * @param {unknown} url
 * @returns {string}
 */
function destinationKey(url) {
  try {
    const parsed = new URL(String(url || ''));
    if (!['http:', 'https:'].includes(parsed.protocol)) return '';
    return `${parsed.origin}${parsed.pathname}`;
  } catch (_) {
    return '';
  }
}

/**
 * HTTP(S) origin of a URL, or '' for unsafe/unparseable input.
 * @param {unknown} url
 * @returns {string}
 */
function destinationOrigin(url) {
  try {
    const parsed = new URL(String(url || ''));
    return ['http:', 'https:'].includes(parsed.protocol) ? parsed.origin : '';
  } catch (_) {
    return '';
  }
}

/** Stop a tab mutation once the run has been aborted. */
function assertTabActionActive(signal) {
  if (signal?.aborted) throw new DOMException('The run was aborted.', 'AbortError');
}

export class PageTabController {
  constructor(options = {}) {
    this.runs = new Map();
    this.ensureTabReady = options.ensureTabReady || null;
  }

  registerRun(runId, sourceTabId, options = {}) {
    const source = Number(sourceTabId);
    const errand = options?.errand === true;
    this.runs.set(String(runId), {
      sourceTabId: source,
      // An errand starts with no owned target and never owns the user's tab;
      // page_errand_start creates its dedicated background tab.
      targetTabId: errand ? null : source,
      ownedTabIds: errand ? new Set() : new Set([source]),
      tabStates: errand ? new Map() : new Map([[source, { status: 'unknown', failures: 0 }]]),
      errand,
      errandTargetTabId: null,
      tabGroupId: null,
      grouping: Promise.resolve(),
    });
  }

  disposeRun(runId) {
    this.runs.delete(String(runId));
  }

  getOwnedTabIds(runId) {
    return Array.from(this.runs.get(String(runId))?.ownedTabIds || []);
  }

  _get(runId) {
    const state = this.runs.get(String(runId));
    if (!state) {
      const error = new Error('The multi-tab page-action run is no longer active.');
      error.code = 'PAGE_TAB_RUN_NOT_FOUND';
      throw error;
    }
    return state;
  }

  _assertOwned(state, tabId) {
    if (!state.ownedTabIds.has(Number(tabId))) {
      const error = new Error('The requested tab is not owned by this run.');
      error.code = 'PAGE_TAB_NOT_OWNED';
      throw error;
    }
  }

  async _getOwnedTabs(state) {
    const ownedIds = Array.from(state.ownedTabIds);
    let tabsById;
    try {
      tabsById = new Map((await chrome.tabs.query({})).map((tab) => [tab.id, tab]));
    } catch (_) {
      const results = await Promise.all(
        ownedIds.map(async (tabId) => {
          try {
            return [tabId, await chrome.tabs.get(tabId)];
          } catch (_) {
            return [tabId, null];
          }
        })
      );
      tabsById = new Map(results);
    }
    const ownedTabs = [];
    for (const tabId of ownedIds) {
      const tab = tabsById.get(tabId);
      if (!tab) {
        state.ownedTabIds.delete(tabId);
        continue;
      }
      ownedTabs.push({ tabId, tab });
    }
    return ownedTabs;
  }

  /**
   * Bounded post-navigation settle: wait until the tab finishes loading, then a
   * short quiet window, so the first snapshot after a navigation does not race
   * a partially loaded page. Best effort only; it never fails the action and
   * it returns at once when the run is aborted.
   * @param {number} tabId
   * @param {AbortSignal|undefined} signal
   * @returns {Promise<void>}
   */
  async _settleAfterNavigation(tabId, signal) {
    const deadline = Date.now() + ACT_TAB_SETTLE.timeoutMs;
    while (Date.now() < deadline) {
      if (signal?.aborted) return;
      let status;
      try {
        status = (await chrome.tabs.get(tabId))?.status || '';
      } catch (_) {
        return;
      }
      if (status === 'loading') {
        await new Promise((resolve) => setTimeout(resolve, ACT_TAB_SETTLE.pollMs));
        continue;
      }
      // Unknown or discarded load state: proceed without waiting, which is no
      // worse than the pre-settle behavior.
      if (status !== 'complete') return;
      await new Promise((resolve) => setTimeout(resolve, ACT_TAB_SETTLE.quietMs));
      return;
    }
  }

  /**
   * Select an owned tab (foreground unless background was requested), run the
   * readiness check, and return the reused-tab result shape.
   * @param {object} state
   * @param {number} tabId
   * @param {{background?: boolean, signal?: AbortSignal}} args
   * @param {boolean} [navigated]
   * @returns {Promise<object>}
   */
  async _adoptOwnedTab(state, tabId, args, navigated = false) {
    const foreground = args.background !== true;
    if (foreground) state.targetTabId = tabId;
    let ready = true;
    let readinessError = null;
    if (this.ensureTabReady) {
      try {
        await this.ensureTabReady(tabId, args.signal);
        state.tabStates.set(tabId, { status: 'ready', failures: 0 });
      } catch (error) {
        ready = false;
        readinessError = error;
        const current = state.tabStates.get(tabId) || { failures: 0 };
        state.tabStates.set(tabId, {
          status: 'unavailable',
          failures: Number(current.failures || 0) + 1,
          code: error?.code || 'PAGE_TAB_UNAVAILABLE',
        });
      }
    }
    if (navigated) await this._settleAfterNavigation(tabId, args.signal);
    let tab;
    try {
      tab = await chrome.tabs.get(tabId);
    } catch (_) {
      tab = null;
    }
    return {
      tab: safeTab(tab),
      openedTabId: tabId,
      targetTabId: state.targetTabId,
      ready,
      reused: true,
      ...(navigated ? { navigated: true } : {}),
      ...(readinessError
        ? {
            tabError: {
              code: readinessError.code || 'PAGE_TAB_UNAVAILABLE',
              message: readinessError.message,
            },
          }
        : {}),
    };
  }

  async _groupRunTab(state, tabId) {
    if (typeof chrome.tabs.group !== 'function') return;
    state.grouping = state.grouping.then(async () => {
      try {
        const options = { tabIds: [tabId] };
        if (Number.isInteger(state.tabGroupId)) options.groupId = state.tabGroupId;
        state.tabGroupId = await chrome.tabs.group(options);
      } catch (_) {
        if (!Number.isInteger(state.tabGroupId)) return;
        try {
          state.tabGroupId = await chrome.tabs.group({ tabIds: [tabId] });
        } catch (_) {
          // Grouping is a convenience; tab creation remains successful.
        }
      }
    });
    await state.grouping;
  }

  async execute(runId, actionName, args = {}) {
    const state = this._get(runId);
    assertTabActionActive(args.signal);
    if (actionName === 'page_errand_start') {
      if (state.errandTargetTabId) {
        const error = new Error('This errand already owns its background tab.');
        error.code = 'PAGE_ERRAND_ALREADY_STARTED';
        throw error;
      }
      let parsed;
      try {
        parsed = new URL(String(args.url || '').trim());
      } catch (_) {
        parsed = null;
      }
      if (
        !parsed ||
        !['http:', 'https:'].includes(parsed.protocol) ||
        parsed.username ||
        parsed.password
      ) {
        const error = new Error('A valid public http(s) errand URL is required.');
        error.code = 'PAGE_NAVIGATION_BLOCKED';
        throw error;
      }
      const ownedWorkTabs = Array.from(state.ownedTabIds).filter(
        (tabId) => tabId !== state.sourceTabId
      );
      if (ownedWorkTabs.length >= ACT_TAB_CAPS.maxOwnedTabs) {
        const error = new Error(`A run may own at most ${ACT_TAB_CAPS.maxOwnedTabs} tabs.`);
        error.code = 'PAGE_TAB_LIMIT';
        throw error;
      }
      assertTabActionActive(args.signal);
      let tab;
      try {
        tab = await chrome.tabs.create({ url: parsed.href, active: false });
      } catch (_) {
        const error = new Error('The background errand tab could not be opened. Try again.');
        error.code = 'PAGE_ERRAND_TAB_NOT_READY';
        throw error;
      }
      if (!tab?.id) {
        const error = new Error('The browser did not return the new errand tab id.');
        error.code = 'PAGE_ERRAND_TAB_NOT_READY';
        throw error;
      }
      // Replace any legacy source ownership immediately so a failed errand
      // start can never act on the user's tab.
      state.ownedTabIds = new Set([tab.id]);
      state.tabStates = new Map([[tab.id, { status: 'starting', failures: 0 }]]);
      state.targetTabId = null;
      try {
        if (this.ensureTabReady) await this.ensureTabReady(tab.id, args.signal);
        if (args.signal?.aborted) throw new DOMException('The run was aborted.', 'AbortError');
        await this._settleAfterNavigation(tab.id, args.signal);
      } catch (error) {
        try {
          await chrome.tabs.remove(tab.id);
        } catch (_) {
          // The tab may already be gone; the start still fails closed.
        }
        state.ownedTabIds = new Set();
        state.tabStates = new Map();
        state.targetTabId = null;
        if (error?.name === 'AbortError') throw error;
        const failure = new Error('The background errand tab did not become ready. Try again.');
        failure.code = 'PAGE_ERRAND_TAB_NOT_READY';
        throw failure;
      }
      state.errandTargetTabId = tab.id;
      state.targetTabId = tab.id;
      state.tabStates.set(tab.id, { status: 'ready', failures: 0 });
      await this._groupRunTab(state, tab.id);
      let settledTab = null;
      try {
        settledTab = await chrome.tabs.get(tab.id);
      } catch (_) {
        // Unknown after a failed read; the returned tab id still targets it.
      }
      return {
        errand: true,
        tab: safeTab(settledTab),
        openedTabId: tab.id,
        targetTabId: tab.id,
        ready: true,
      };
    }

    if (actionName === 'page_list_tabs') {
      const tabs = [];
      for (const { tabId, tab } of await this._getOwnedTabs(state)) {
        const metadata = safeTab(tab);
        if (metadata) tabs.push(metadata);
        if (!state.tabStates.has(tabId))
          state.tabStates.set(tabId, { status: 'unknown', failures: 0 });
      }
      return {
        tabs,
        targetTabId: state.targetTabId,
        unavailableTabIds: Array.from(state.tabStates.entries())
          .filter(([, tabState]) => tabState.status === 'unavailable')
          .map(([tabId]) => tabId),
      };
    }

    if (actionName === 'page_navigate_tab') {
      const tabId = Number(args.tabId ?? state.targetTabId);
      this._assertOwned(state, tabId);
      const url = String(args.url || '').trim();
      let parsed;
      try {
        parsed = new URL(url);
      } catch (_) {
        const error = new Error('A valid http(s) navigation URL is required.');
        error.code = 'PAGE_NAVIGATION_BLOCKED';
        throw error;
      }
      if (!['http:', 'https:'].includes(parsed.protocol)) {
        const error = new Error('Only http(s) navigation URLs are allowed.');
        error.code = 'PAGE_NAVIGATION_BLOCKED';
        throw error;
      }
      assertTabActionActive(args.signal);
      await chrome.tabs.update(tabId, { url: parsed.href });
      return this._adoptOwnedTab(state, tabId, args, true);
    }

    if (actionName === 'page_open_tab') {
      // One work tab per site: an exact destination is adopted idempotently,
      // and any other same-origin open navigates the run's existing non-source
      // tab in place instead of spawning another tab. Multi-page tasks (search
      // results, product pages, filters) stay on a single tab.
      const requestedKey = destinationKey(args.url);
      const requestedOrigin = destinationOrigin(args.url);
      if (requestedKey) {
        let sameOriginTabId = null;
        for (const { tabId, tab: existing } of await this._getOwnedTabs(state)) {
          if (destinationKey(existing?.url) === requestedKey) {
            return this._adoptOwnedTab(state, tabId, args);
          }
          if (
            !sameOriginTabId &&
            requestedOrigin &&
            tabId !== state.sourceTabId &&
            state.tabStates.get(tabId)?.status !== 'unavailable' &&
            destinationOrigin(existing?.url) === requestedOrigin
          ) {
            sameOriginTabId = tabId;
          }
        }
        if (sameOriginTabId) {
          assertTabActionActive(args.signal);
          await chrome.tabs.update(sameOriginTabId, { url: args.url });
          return this._adoptOwnedTab(state, sameOriginTabId, args, true);
        }
      }
      if (state.ownedTabIds.size >= ACT_TAB_CAPS.maxOwnedTabs) {
        const error = new Error(`A run may own at most ${ACT_TAB_CAPS.maxOwnedTabs} tabs.`);
        error.code = 'PAGE_TAB_LIMIT';
        throw error;
      }
      assertTabActionActive(args.signal);
      const effectiveBackground = args.background === true || state.errand === true;
      const tab = await chrome.tabs.create({ url: args.url, active: !effectiveBackground });
      if (!tab?.id) throw new Error('The browser did not return the new tab id.');
      state.ownedTabIds.add(tab.id);
      state.tabStates.set(tab.id, { status: 'starting', failures: 0 });
      await this._groupRunTab(state, tab.id);
      const foreground = args.background !== true;
      if (foreground) state.targetTabId = tab.id;
      let ready = true;
      let readinessError = null;
      if (this.ensureTabReady) {
        try {
          await this.ensureTabReady(tab.id, args.signal);
          state.tabStates.set(tab.id, { status: 'ready', failures: 0 });
        } catch (error) {
          ready = false;
          readinessError = error;
          const current = state.tabStates.get(tab.id) || { failures: 0 };
          state.tabStates.set(tab.id, {
            status: 'unavailable',
            failures: Number(current.failures || 0) + 1,
            code: error?.code || 'PAGE_TAB_UNAVAILABLE',
          });
        }
      }
      await this._settleAfterNavigation(tab.id, args.signal);
      let settledTab = null;
      try {
        settledTab = await chrome.tabs.get(tab.id);
      } catch (_) {
        // Unknown after a failed read; validation fails closed via the provider fallback.
      }
      return {
        tab: safeTab(settledTab),
        openedTabId: tab.id,
        targetTabId: state.targetTabId,
        ready,
        ...(readinessError
          ? {
              tabError: {
                code: readinessError.code || 'PAGE_TAB_UNAVAILABLE',
                message: readinessError.message,
              },
            }
          : {}),
      };
    }

    this._assertOwned(state, args.tabId);
    if (actionName === 'page_go_back') {
      assertTabActionActive(args.signal);
      await chrome.tabs.goBack(Number(args.tabId));
      return this._adoptOwnedTab(state, Number(args.tabId), args, true);
    }
    if (actionName === 'page_switch_tab') {
      assertTabActionActive(args.signal);
      state.targetTabId = Number(args.tabId);
      let ready = true;
      let tabError = null;
      if (this.ensureTabReady) {
        try {
          await this.ensureTabReady(state.targetTabId, args.signal);
          state.tabStates.set(state.targetTabId, { status: 'ready', failures: 0 });
        } catch (error) {
          ready = false;
          tabError = { code: error?.code || 'PAGE_TAB_UNAVAILABLE', message: error?.message };
          const current = state.tabStates.get(state.targetTabId) || { failures: 0 };
          state.tabStates.set(state.targetTabId, {
            status: 'unavailable',
            failures: Number(current.failures || 0) + 1,
            code: tabError.code,
          });
        }
      }
      let switchedTab = null;
      try {
        switchedTab = safeTab(await chrome.tabs.get(state.targetTabId));
      } catch (_) {
        // Keep null when the tab cannot be read.
      }
      return {
        targetTabId: state.targetTabId,
        ready,
        ...(switchedTab ? { tab: switchedTab } : {}),
        ...(tabError ? { tabError } : {}),
      };
    }
    if (actionName === 'page_close_tab') {
      if (Number(args.tabId) === state.sourceTabId) {
        const error = new Error('The source tab cannot be closed by a page-action run.');
        error.code = 'PAGE_TAB_SOURCE_CLOSE_BLOCKED';
        throw error;
      }
      assertTabActionActive(args.signal);
      await chrome.tabs.remove(Number(args.tabId));
      state.ownedTabIds.delete(Number(args.tabId));
      state.tabStates.delete(Number(args.tabId));
      if (state.targetTabId === Number(args.tabId)) {
        state.targetTabId = state.errand === true ? null : state.sourceTabId;
      }
      return { closedTabId: Number(args.tabId), targetTabId: state.targetTabId };
    }
    throw new Error('Unsupported multi-tab action.');
  }

  getTargetTabId(runId) {
    return this._get(runId).targetTabId;
  }

  /**
   * Mark one owned tab unavailable and select the first remaining healthy tab.
   * A page-action failure is isolated to the tab that caused it; the run can
   * continue on another owned tab.
   * @param {string} runId
   * @param {number} tabId
   * @param {{code?: string, message?: string}} [failure]
   * @returns {{tabId: number, nextTargetTabId: number|null, available: boolean}}
   */
  quarantine(runId, tabId, failure = {}) {
    const state = this._get(runId);
    const normalizedTabId = Number(tabId);
    if (!state.ownedTabIds.has(normalizedTabId)) {
      return {
        tabId: normalizedTabId,
        nextTargetTabId: state.targetTabId || null,
        available: false,
      };
    }
    const previous = state.tabStates.get(normalizedTabId) || { failures: 0 };
    state.tabStates.set(normalizedTabId, {
      status: 'unavailable',
      failures: Number(previous.failures || 0) + 1,
      code: failure.code || 'PAGE_TAB_UNAVAILABLE',
    });
    const candidates = Array.from(state.ownedTabIds).filter((candidate) => {
      if (candidate === normalizedTabId) return false;
      return state.tabStates.get(candidate)?.status !== 'unavailable';
    });
    const nextTargetTabId = candidates[0] || null;
    if (nextTargetTabId) state.targetTabId = nextTargetTabId;
    return { tabId: normalizedTabId, nextTargetTabId, available: Boolean(nextTargetTabId) };
  }

  getTabStatus(runId, tabId) {
    const state = this._get(runId);
    return { ...(state.tabStates.get(Number(tabId)) || { status: 'unknown', failures: 0 }) };
  }
}
