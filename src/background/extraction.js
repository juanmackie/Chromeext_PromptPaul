/** @fileoverview Active-tab content extraction and web-search services with bounded temporary-tab reading. @module extraction */
import {
  classifyRuntimeMessageError,
  friendlyRuntimeErrorMessage,
} from '../utils/runtimeErrors.js';
import { getCurrentPageSupport } from '../utils/permissionGuards.js';
import { getPdfSourceUrl, isLikelyPdfUrl, probePdfUrl } from '../utils/pdfDetection.js';
import { sendTabMessage } from './messageUtils.js';
import { executeBraveSearch, BraveSearchError } from '../utils/braveSearch.js';
import { executeKeylessSearch } from '../utils/keylessSearch.js';
import { isSafePublicHttpUrl } from '../utils/mediaFetch.js';
const failResult = (error, extra = {}) => ({
  success: false,
  error,
  readStrategy: 'auto',
  ...extra,
});
export function createExtractionService({ injectScripts }) {
  const dependencyPromises = new Map();
  const ensureExtractionDependencies = (tabId, documentUrl) => {
    const key = `${tabId}:${String(documentUrl || '').split(/[?#]/, 1)[0]}`;
    if (dependencyPromises.has(key)) return dependencyPromises.get(key);
    const promise = Promise.resolve()
      .then(() => injectScripts(tabId))
      .then(() => true)
      .catch((error) => {
        dependencyPromises.delete(key);
        throw error;
      });
    dependencyPromises.set(key, promise);
    return promise;
  };
  const invalidateExtractionDependencies = (tabId) => {
    for (const key of dependencyPromises.keys())
      if (key.startsWith(`${tabId}:`)) dependencyPromises.delete(key);
  };
  const isPdfTab = (tab) => isLikelyPdfUrl(tab?.url, tab?.title) || probePdfUrl(tab?.url);
  const createPdfExtractionResult = (tab) => ({
    success: false,
    isPdf: true,
    pdfUrl: getPdfSourceUrl(tab.url) || tab.url,
    title: tab.title || '',
  });
  const getTab = (tabId) =>
    new Promise((resolve) => {
      try {
        chrome.tabs.get(tabId, (tab) => resolve(tab));
      } catch (_) {
        resolve(null);
      }
    });
  const requestTabContent = (tabId) => sendTabMessage(tabId, { action: 'getTabContent' });
  async function executeTabContentExtraction(tabId) {
    const tab = await getTab(tabId);
    if (isLikelyPdfUrl(tab?.url, tab?.title)) return createPdfExtractionResult(tab);
    if (!tab?.url)
      return failResult(
        'Prompt Paul can’t read this tab. If it’s a local file (e.g. a PDF from your ' +
          'computer), enable "Allow access to file URLs" for Prompt Paul in chrome://extensions.',
        { errorKind: 'no-url' }
      );
    const support = getCurrentPageSupport(getPdfSourceUrl(tab?.url) || tab?.url);
    if (!support.available) return failResult(support.blockedReason);
    let timeoutId;
    const timeout = new Promise((resolve) => {
      timeoutId = setTimeout(() => resolve(failResult('Extraction timed out')), 15000);
    });
    const read = (async () => {
      try {
        await ensureExtractionDependencies(tabId, tab.url);
      } catch (error) {
        return failResult(
          friendlyRuntimeErrorMessage(error?.message || 'Could not prepare extraction.')
        );
      }
      const first = await requestTabContent(tabId);
      clearTimeout(timeoutId);
      if (!first.error) {
        const result = first.response || failResult('Empty response from content script');
        if (result.success && result.content) return result;
        return (await isPdfTab(tab)) ? createPdfExtractionResult(tab) : result;
      }
      const runtimeError = first.error;
      const errorKind = classifyRuntimeMessageError(runtimeError);
      console.warn('Background: Tab message failed (script might not be loaded):', runtimeError);
      if (await isPdfTab(tab)) return createPdfExtractionResult(tab);
      try {
        await injectScripts(tabId);
      } catch (_) {
        return failResult(friendlyRuntimeErrorMessage(runtimeError), { errorKind });
      }
      const retry = await requestTabContent(tabId);
      if (retry.error)
        return failResult(friendlyRuntimeErrorMessage(retry.error), {
          errorKind: classifyRuntimeMessageError(retry.error),
        });
      return retry.response || failResult('Empty response after injection');
    })();
    try {
      return await Promise.race([read, timeout]);
    } catch (error) {
      return failResult(
        friendlyRuntimeErrorMessage(error?.message || 'Could not extract tab content.')
      );
    } finally {
      clearTimeout(timeoutId);
    }
  }
  return { executeTabContentExtraction, invalidateExtractionDependencies };
}
const DEFAULT_SEARCH_PROVIDER = 'exa';
const TEMP_TAB_LOAD_TIMEOUT_MS = 15_000;
const TEMP_TAB_LOAD_POLL_MS = 100;
// Temporary search tabs need only extraction: wait for the document to load
// instead of injecting the page-action bundle.
const waitForTemporaryTabLoad = async (tabId, signal) => {
  const deadline = Date.now() + TEMP_TAB_LOAD_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new DOMException('The run was aborted.', 'AbortError');
    const tab = await chrome.tabs.get(tabId);
    if (tab?.status !== 'loading') return tab;
    await new Promise((resolve) => setTimeout(resolve, TEMP_TAB_LOAD_POLL_MS));
  }
  throw new Error('The search result page did not finish loading in time.');
};
const removeTemporarySearchTab = (tabId) =>
  new Promise((resolve) => {
    if (!Number.isInteger(tabId)) {
      resolve();
      return;
    }
    try {
      chrome.tabs.remove(tabId, () => resolve());
    } catch (_) {
      resolve();
    }
  });
export function createSearchService({ executeTabContentExtraction }) {
  const readKey = async (key) => (await chrome.storage.local.get([key]))[key] || '';
  const getSearchProvider = async () => {
    const { searchProvider } = await chrome.storage.local.get(['searchProvider']);
    if (searchProvider === 'brave') return 'brave';
    if (searchProvider === 'duckduckgo') void chrome.storage.local.set({ searchProvider: 'exa' });
    return DEFAULT_SEARCH_PROVIDER;
  };
  const braveSearchExecutor = async (query, options = {}) => {
    if ((await getSearchProvider()) === 'brave') {
      const apiKey = await readKey('braveSearchApiKey');
      if (!apiKey)
        throw new BraveSearchError(
          'Web search requires a Brave Search API key. Configure it in Options.',
          { code: 'NO_KEY' }
        );
      return executeBraveSearch(query, apiKey, options);
    }
    return executeKeylessSearch(query, { ...options, exaApiKey: await readKey('exaSearchApiKey') });
  };
  const webSearchStatusProvider = async () =>
    (await getSearchProvider()) === 'exa' ? true : Boolean(await readKey('braveSearchApiKey'));
  const readSearchResultPage = async (url, { signal } = {}) => {
    if (!isSafePublicHttpUrl(url)) return null;
    let tabId = null;
    try {
      if (signal?.aborted) throw new DOMException('The run was aborted.', 'AbortError');
      const tab = await chrome.tabs.create({ url, active: false });
      tabId = Number.isInteger(tab?.id) ? tab.id : null;
      if (tabId === null) return null;
      const current = await waitForTemporaryTabLoad(tabId, signal);
      if (!isSafePublicHttpUrl(current?.url)) return null;
      const extracted = await executeTabContentExtraction(tabId);
      if (!extracted?.success || typeof extracted.content !== 'string') return null;
      return {
        content: extracted.content,
        title: String(extracted.title || current.title || ''),
        url: String(extracted.url || current.url || url),
      };
    } finally {
      await removeTemporarySearchTab(tabId);
    }
  };
  return {
    braveSearchExecutor,
    webSearchStatusProvider,
    webSearchPageReader: readSearchResultPage,
  };
}
