/** @fileoverview Owned-tab registry for explicitly enabled page-action runs. @module PageTabController */
import { sanitizePageActionUrl } from '../utils/pageDom.js';
import { ACT_TAB_CAPS, ACT_TAB_SETTLE } from '../act/index.js';
import { P } from './RunConstants.js';
const HTTP = ['http:', 'https:'];
const TAB_LIMIT_MESSAGE = `A run may own at most ${ACT_TAB_CAPS.maxOwnedTabs} tabs.`;
function safeTab(tab) {
  if (!tab?.id) return null;
  return {
    tabId: tab.id,
    title: String(tab.title || '').slice(0, 160),
    url: sanitizePageActionUrl(tab.url || ''),
    active: Boolean(tab.active),
  };
}
function destination(url, withPath) {
  try {
    const parsed = new URL(String(url || ''));
    if (!HTTP.includes(parsed.protocol)) return '';
    return withPath ? `${parsed.origin}${parsed.pathname}` : parsed.origin;
  } catch (_) {
    return '';
  }
}
const destinationKey = (url) => destination(url, true);
const destinationOrigin = (url) => destination(url, false);
function assertTabActionActive(signal) {
  if (signal?.aborted) throw new DOMException('The run was aborted.', 'AbortError');
}
function parseNavigationUrl(raw, parseError, protocolError, requirePublic) {
  let parsed;
  try {
    parsed = new URL(String(raw || '').trim());
  } catch (_) {
    throw P.codedError(parseError, 'PAGE_NAVIGATION_BLOCKED');
  }
  if (!HTTP.includes(parsed.protocol) || (requirePublic && (parsed.username || parsed.password)))
    throw P.codedError(requirePublic ? parseError : protocolError, 'PAGE_NAVIGATION_BLOCKED');
  return parsed;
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
    if (!state)
      throw P.codedError(
        'The multi-tab page-action run is no longer active.',
        'PAGE_TAB_RUN_NOT_FOUND'
      );
    return state;
  }
  _assertOwned(state, tabId) {
    if (!state.ownedTabIds.has(Number(tabId)))
      throw P.codedError('The requested tab is not owned by this run.', 'PAGE_TAB_NOT_OWNED');
  }
  async _getOwnedTabs(state) {
    const owned = Array.from(state.ownedTabIds);
    let map;
    try {
      map = new Map((await chrome.tabs.query({})).map((tab) => [tab.id, tab]));
    } catch (_) {
      map = new Map(
        await Promise.all(
          owned.map(async (id) => {
            try {
              return [id, await chrome.tabs.get(id)];
            } catch (_) {
              return [id, null];
            }
          })
        )
      );
    }
    return owned.flatMap((id) => {
      const tab = map.get(id);
      if (!tab) {
        state.ownedTabIds.delete(id);
        return [];
      }
      return [{ tabId: id, tab }];
    });
  }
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
      if (status !== 'complete') return;
      return new Promise((resolve) => setTimeout(resolve, ACT_TAB_SETTLE.quietMs));
    }
  }
  async _ensureOwnedTab(state, tabId, signal) {
    let ready = true;
    let tabError = null;
    if (this.ensureTabReady)
      try {
        await this.ensureTabReady(tabId, signal);
        state.tabStates.set(tabId, { status: 'ready', failures: 0 });
      } catch (error) {
        ready = false;
        tabError = { code: error?.code || 'PAGE_TAB_UNAVAILABLE', message: error?.message };
        const current = state.tabStates.get(tabId) || { failures: 0 };
        state.tabStates.set(tabId, {
          status: 'unavailable',
          failures: Number(current.failures || 0) + 1,
          code: tabError.code,
        });
      }
    return { ready, tabError };
  }
  async _adoptOwnedTab(state, tabId, args, navigated = false) {
    if (args.background !== true) state.targetTabId = tabId;
    const { ready, tabError } = await this._ensureOwnedTab(state, tabId, args.signal);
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
      ...(tabError ? { tabError } : {}),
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
          /* ignore */
        }
      }
    });
    await state.grouping;
  }
  async _startErrandTab(state, args) {
    if (state.errandTargetTabId)
      throw P.codedError(
        'This errand already owns its background tab.',
        'PAGE_ERRAND_ALREADY_STARTED'
      );
    const parsed = parseNavigationUrl(args.url, P.ERRAND_URL_ERROR, P.ERRAND_URL_ERROR, true);
    const ownedWorkTabs = Array.from(state.ownedTabIds).filter((id) => id !== state.sourceTabId);
    if (ownedWorkTabs.length >= ACT_TAB_CAPS.maxOwnedTabs)
      throw P.codedError(TAB_LIMIT_MESSAGE, 'PAGE_TAB_LIMIT');
    assertTabActionActive(args.signal);
    let tab;
    try {
      tab = await chrome.tabs.create({ url: parsed.href, active: false });
    } catch (_) {
      throw P.codedError(
        'The background errand tab could not be opened. Try again.',
        'PAGE_ERRAND_TAB_NOT_READY'
      );
    }
    if (!tab?.id)
      throw P.codedError(
        'The browser did not return the new errand tab id.',
        'PAGE_ERRAND_TAB_NOT_READY'
      );
    Object.assign(state, {
      ownedTabIds: new Set([tab.id]),
      tabStates: new Map([[tab.id, { status: 'starting', failures: 0 }]]),
      targetTabId: null,
    });
    try {
      if (this.ensureTabReady) await this.ensureTabReady(tab.id, args.signal);
      if (args.signal?.aborted) throw new DOMException('The run was aborted.', 'AbortError');
      await this._settleAfterNavigation(tab.id, args.signal);
    } catch (error) {
      try {
        await chrome.tabs.remove(tab.id);
      } catch (_) {
        /* ignore */
      }
      Object.assign(state, { ownedTabIds: new Set(), tabStates: new Map(), targetTabId: null });
      if (error?.name === 'AbortError') throw error;
      throw P.codedError(
        'The background errand tab did not become ready. Try again.',
        'PAGE_ERRAND_TAB_NOT_READY'
      );
    }
    Object.assign(state, { errandTargetTabId: tab.id, targetTabId: tab.id });
    state.tabStates.set(tab.id, { status: 'ready', failures: 0 });
    await this._groupRunTab(state, tab.id);
    let settled = null;
    try {
      settled = await chrome.tabs.get(tab.id);
    } catch (_) {
      /* ignore */
    }
    return {
      errand: true,
      tab: safeTab(settled),
      openedTabId: tab.id,
      targetTabId: tab.id,
      ready: true,
    };
  }
  async _listTabs(state) {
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
  async _navigateTab(state, args) {
    const tabId = Number(args.tabId ?? state.targetTabId);
    this._assertOwned(state, tabId);
    const parsed = parseNavigationUrl(
      args.url,
      'A valid http(s) navigation URL is required.',
      'Only http(s) navigation URLs are allowed.',
      false
    );
    assertTabActionActive(args.signal);
    await chrome.tabs.update(tabId, { url: parsed.href });
    return this._adoptOwnedTab(state, tabId, args, true);
  }
  async _openTab(state, args) {
    const requestedKey = destinationKey(args.url);
    const requestedOrigin = destinationOrigin(args.url);
    if (requestedKey) {
      let sameOrigin = null;
      for (const { tabId, tab: existing } of await this._getOwnedTabs(state)) {
        if (destinationKey(existing?.url) === requestedKey)
          return this._adoptOwnedTab(state, tabId, args);
        if (
          !sameOrigin &&
          requestedOrigin &&
          tabId !== state.sourceTabId &&
          state.tabStates.get(tabId)?.status !== 'unavailable' &&
          destinationOrigin(existing?.url) === requestedOrigin
        )
          sameOrigin = tabId;
      }
      if (sameOrigin) {
        assertTabActionActive(args.signal);
        await chrome.tabs.update(sameOrigin, { url: args.url });
        return this._adoptOwnedTab(state, sameOrigin, args, true);
      }
    }
    if (state.ownedTabIds.size >= ACT_TAB_CAPS.maxOwnedTabs)
      throw P.codedError(TAB_LIMIT_MESSAGE, 'PAGE_TAB_LIMIT');
    assertTabActionActive(args.signal);
    const background = args.background === true || state.errand === true;
    const tab = await chrome.tabs.create({ url: args.url, active: !background });
    if (!tab?.id) throw new Error('The browser did not return the new tab id.');
    state.ownedTabIds.add(tab.id);
    state.tabStates.set(tab.id, { status: 'starting', failures: 0 });
    await this._groupRunTab(state, tab.id);
    if (args.background !== true) state.targetTabId = tab.id;
    const { ready, tabError } = await this._ensureOwnedTab(state, tab.id, args.signal);
    await this._settleAfterNavigation(tab.id, args.signal);
    let settled = null;
    try {
      settled = await chrome.tabs.get(tab.id);
    } catch (_) {
      /* ignore */
    }
    return {
      tab: safeTab(settled),
      openedTabId: tab.id,
      targetTabId: state.targetTabId,
      ready,
      ...(tabError ? { tabError } : {}),
    };
  }
  async _switchTab(state, args) {
    assertTabActionActive(args.signal);
    state.targetTabId = Number(args.tabId);
    const { ready, tabError } = await this._ensureOwnedTab(state, state.targetTabId, args.signal);
    let tab = null;
    try {
      tab = safeTab(await chrome.tabs.get(state.targetTabId));
    } catch (_) {
      /* ignore */
    }
    return {
      targetTabId: state.targetTabId,
      ready,
      ...(tab ? { tab } : {}),
      ...(tabError ? { tabError } : {}),
    };
  }
  _closeTab(state, args) {
    if (Number(args.tabId) === state.sourceTabId)
      throw P.codedError(
        'The source tab cannot be closed by a page-action run.',
        'PAGE_TAB_SOURCE_CLOSE_BLOCKED'
      );
    assertTabActionActive(args.signal);
    return Number(args.tabId);
  }
  async execute(runId, actionName, args = {}) {
    const state = this._get(runId);
    assertTabActionActive(args.signal);
    if (actionName === 'page_errand_start') return this._startErrandTab(state, args);
    if (actionName === 'page_list_tabs') return this._listTabs(state);
    if (actionName === 'page_navigate_tab') return this._navigateTab(state, args);
    if (actionName === 'page_open_tab') return this._openTab(state, args);
    this._assertOwned(state, args.tabId);
    if (actionName === 'page_go_back') {
      assertTabActionActive(args.signal);
      await chrome.tabs.goBack(Number(args.tabId));
      return this._adoptOwnedTab(state, Number(args.tabId), args, true);
    }
    if (actionName === 'page_switch_tab') return this._switchTab(state, args);
    if (actionName === 'page_close_tab') {
      const closedTabId = this._closeTab(state, args);
      await chrome.tabs.remove(closedTabId);
      state.ownedTabIds.delete(closedTabId);
      state.tabStates.delete(closedTabId);
      if (state.targetTabId === closedTabId)
        state.targetTabId = state.errand === true ? null : state.sourceTabId;
      return { closedTabId, targetTabId: state.targetTabId };
    }
    throw new Error('Unsupported multi-tab action.');
  }
  getTargetTabId(runId) {
    return this._get(runId).targetTabId;
  }
  quarantine(runId, tabId, failure = {}) {
    const state = this._get(runId);
    const id = Number(tabId);
    if (!state.ownedTabIds.has(id))
      return { tabId: id, nextTargetTabId: state.targetTabId || null, available: false };
    const previous = state.tabStates.get(id) || { failures: 0 };
    state.tabStates.set(id, {
      status: 'unavailable',
      failures: Number(previous.failures || 0) + 1,
      code: failure.code || 'PAGE_TAB_UNAVAILABLE',
    });
    const next =
      Array.from(state.ownedTabIds).find(
        (c) => c !== id && state.tabStates.get(c)?.status !== 'unavailable'
      ) || null;
    if (next) state.targetTabId = next;
    return { tabId: id, nextTargetTabId: next, available: Boolean(next) };
  }
  getTabStatus(runId, tabId) {
    const state = this._get(runId);
    return { ...(state.tabStates.get(Number(tabId)) || { status: 'unknown', failures: 0 }) };
  }
}
