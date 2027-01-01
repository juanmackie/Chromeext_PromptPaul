import { afterEach, describe, expect, it, vi } from 'vitest';
import { ensurePageActionContentScript } from '../src/background/pageAction.js';
import { createExtractionService, createSearchService } from '../src/background/extraction.js';

const PAGE = 'https://example.test/page';
const EXTRACTION_SCRIPTS = [
  'libs/readability.js',
  'libs/turndown.js',
  'content_script_site_formatters.js',
  'content_script_unified.js',
];

function stubPageActionChrome({ connected = true } = {}) {
  let loaded = connected;
  const executeScript = vi.fn((_details, callback) => {
    loaded = true;
    if (typeof callback === 'function') {
      callback([]);
      return undefined;
    }
    return Promise.resolve([]);
  });
  const chrome = {
    runtime: { lastError: null },
    tabs: {
      get: vi.fn(async (tabId) => ({
        id: tabId,
        url: PAGE,
        status: 'complete',
      })),
      sendMessage: vi.fn((_tabId, message, options, callback) => {
        const respond = typeof options === 'function' ? options : callback;
        if (message.action !== 'pageActionPing') return respond({ success: true });
        respond(loaded ? { success: true } : null);
      }),
    },
    scripting: { executeScript },
  };
  return { chrome, executeScript };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('page-action content-script readiness', () => {
  it('does not inject page-action scripts when the top-frame bridge already answers', async () => {
    const { chrome, executeScript } = stubPageActionChrome();
    vi.stubGlobal('chrome', chrome);

    expect(await ensurePageActionContentScript(7)).toBe(true);
    expect(await ensurePageActionContentScript(7)).toBe(true);

    expect(executeScript).not.toHaveBeenCalled();
  });

  it('injects the top-frame page-action bundle once on first connection without injecting every frame', async () => {
    vi.useFakeTimers();
    const { chrome, executeScript } = stubPageActionChrome({ connected: false });
    vi.stubGlobal('chrome', chrome);

    const ready = ensurePageActionContentScript(7);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await ready).toBe(true);

    expect(executeScript).toHaveBeenCalledTimes(1);
    const [details] = executeScript.mock.calls[0];
    expect(details.target).toEqual({ tabId: 7 });
    expect(details.files).toContain('content_script_page_actions.js');
    expect(details.files).toHaveLength(7);
    expect(executeScript.mock.calls.some(([call]) => call.target.allFrames === true)).toBe(false);
    expect(executeScript.mock.calls.some(([call]) => Array.isArray(call.target.documentIds))).toBe(
      false
    );
  });
});

describe('temporary search-tab reading', () => {
  it('waits for the temp tab to load and injects only extraction scripts', async () => {
    let loadPolls = 0;
    const chrome = {
      runtime: { lastError: null },
      storage: {
        local: { get: vi.fn(async () => ({})), set: vi.fn(async () => {}) },
      },
      tabs: {
        create: vi.fn(async ({ url }) => ({ id: 42, url, status: 'loading' })),
        get: vi.fn((tabId, callback) => {
          const ready = loadPolls > 0;
          loadPolls += 1;
          const tab = {
            id: tabId,
            url: ready ? PAGE : '',
            status: ready ? 'complete' : 'loading',
            title: 'Article',
          };
          if (typeof callback === 'function') {
            callback(tab);
            return undefined;
          }
          return Promise.resolve(tab);
        }),
        sendMessage: vi.fn((_tabId, _message, options, callback) => {
          const respond = typeof options === 'function' ? options : callback;
          respond({ success: true, content: 'Article body', title: 'Article', url: PAGE });
        }),
        remove: vi.fn((_tabId, callback) => callback?.()),
      },
      scripting: {
        executeScript: vi.fn(() => Promise.resolve([])),
      },
    };
    vi.stubGlobal('chrome', chrome);
    const extractionService = createExtractionService({
      injectScripts: (tabId) =>
        chrome.scripting.executeScript({ target: { tabId }, files: EXTRACTION_SCRIPTS }),
    });
    const searchService = createSearchService({
      executeTabContentExtraction: extractionService.executeTabContentExtraction,
    });

    const page = await searchService.webSearchPageReader(PAGE);

    expect(page).toEqual({ content: 'Article body', title: 'Article', url: PAGE });
    expect(chrome.tabs.create).toHaveBeenCalledWith({ url: PAGE, active: false });
    expect(loadPolls).toBeGreaterThanOrEqual(2);
    expect(chrome.scripting.executeScript).toHaveBeenCalledTimes(1);
    expect(chrome.scripting.executeScript).toHaveBeenCalledWith({
      target: { tabId: 42 },
      files: EXTRACTION_SCRIPTS,
    });
    expect(
      chrome.scripting.executeScript.mock.calls.some(
        ([details]) =>
          details.target?.allFrames === true ||
          Array.isArray(details.target?.documentIds) ||
          details.files?.includes('content_script_page_actions.js')
      )
    ).toBe(false);
    expect(chrome.tabs.remove).toHaveBeenCalledWith(42, expect.any(Function));
  });
});
