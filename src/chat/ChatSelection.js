/** @fileoverview Reads the live browser-page selection for explicit chat actions. */
/** @module ChatSelection */
// prettier-ignore
const queryActiveTabId = () =>
  new Promise((resolve) => {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => resolve(tabs?.[0]?.id || null));
  });
export async function readCurrentPageSelection(sourceTabId = null) {
  const tabId = sourceTabId || (await queryActiveTabId());
  if (!tabId) return '';
  const results = await chrome.scripting
    .executeScript({
      target: { tabId, allFrames: true },
      func: () => String(window.getSelection?.()?.toString() || '').trim(),
    })
    .catch(() => []);
  return results.map((entry) => String(entry?.result || '').trim()).find(Boolean) || '';
}
