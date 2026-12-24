/** @fileoverview Web search toggle state/provider status, source-safe formatting */
/** @module ChatGrounding */
const WEB_SEARCH_ENABLED_KEY = 'webSearchEnabled';
export async function isWebSearchEnabled() {
  const preferenceEnabled = await new Promise((resolve) => {
    chrome.storage.local.get([WEB_SEARCH_ENABLED_KEY], (result) => {
      resolve(Boolean(result[WEB_SEARCH_ENABLED_KEY]));
    });
  });
  if (!preferenceEnabled) return false;
  const status = await getSearchStatus();
  return status.configured;
}
const setWebSearchEnabled = (enabled) =>
  new Promise((resolve) => {
    chrome.storage.local.set({ [WEB_SEARCH_ENABLED_KEY]: enabled }, resolve);
  });
function getSearchStatus() {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ action: 'getWebSearchStatus' }, (response) => {
      if (chrome.runtime.lastError || !response) resolve({ configured: false });
      else resolve({ configured: Boolean(response.configured), provider: response.provider });
    });
  });
}
// prettier-ignore
function openWebSearchOptions() {
  chrome.runtime.openOptionsPage ? chrome.runtime.openOptionsPage() : chrome.tabs.create({ url: chrome.runtime.getURL('options.html') });
}
// prettier-ignore
function applyToggleState(toggle, enabled) {
  if (!toggle) return;
  toggle.setAttribute('aria-pressed', String(enabled));
  toggle.title = enabled ? 'Web search is on. Click to disable grounding.' : 'Web search is off. Click to enable grounding.';
}
export function initWebSearchToggle(toggleEl, loadingManagerRef) {
  if (!toggleEl) return;
  isWebSearchEnabled().then((enabled) => applyToggleState(toggleEl, enabled));
  toggleEl.addEventListener('click', async () => {
    const newState = toggleEl.getAttribute('aria-pressed') !== 'true';
    if (newState) {
      const status = await getSearchStatus();
      if (!status.configured) {
        loadingManagerRef.showToast('Configure a search provider in Options first', 'warning');
        openWebSearchOptions();
        return;
      }
    }
    await setWebSearchEnabled(newState);
    applyToggleState(toggleEl, newState);
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes[WEB_SEARCH_ENABLED_KEY])
      applyToggleState(toggleEl, Boolean(changes[WEB_SEARCH_ENABLED_KEY].newValue));
  });
}
const escapeMarkdownLabel = (value) =>
  String(value || '')
    .replace(/([\\`*_[\]{}()+#.!|>~])/g, '\\$1')
    .trim();
function safeMarkdownUrl(value) {
  try {
    const parsed = new URL(String(value || '').trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return encodeURI(parsed.href)
      .replace(/[()]/g, (character) => (character === '(' ? '%28' : '%29'))
      .replace(/[<>"']/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
  } catch {
    return '';
  }
}
export function formatSourcesBlock(sources, heading = 'Sources') {
  const normalized = normalizeSources(sources).slice(0, 10);
  if (normalized.length === 0) return '';
  const lines = ['---', `**${heading}:**`, ''];
  for (const source of normalized) {
    const title = escapeMarkdownLabel(source.title || source.url);
    const url = safeMarkdownUrl(source.url);
    if (url) lines.push(`- [${title}](${url})`);
  }
  return lines.length === 3 ? '' : lines.concat('').join('\n');
}
const URL_IN_TEXT_PATTERN = /https?:\/\/[^\s<>()[\]"'`]+/gi;
function citedSourceUrls(content) {
  const found = new Set();
  const text = typeof content === 'string' ? content : '';
  for (const match of text.match(URL_IN_TEXT_PATTERN) || []) {
    const trimmed = match.replace(/[.,;:!?]+$/u, '');
    if (trimmed) found.add(trimmed);
  }
  return found;
}
export function buildBodyWithSources(content, sources) {
  const text = typeof content === 'string' ? content : '';
  const normalized = normalizeSources(sources);
  const cited = citedSourceUrls(text);
  const attributed = normalized.filter((source) => cited.has(source.url));
  const sourcesMd = attributed.length
    ? formatSourcesBlock(attributed, 'Sources')
    : formatSourcesBlock(normalized, 'Retrieved sources (not cited in the answer)');
  return sourcesMd ? text + '\n\n' + sourcesMd : text;
}
// prettier-ignore
export function buildFinalResponseBody(eventContent, streamedText, sources, completion = null) {
  const content = eventContent || streamedText || '';
  let displayContent = content;
  if (!content.trim()) {
    if (completion?.hasReasoning === true)
      displayContent = completion?.exhausted
        ? '⚠️ No final answer. The model used its token budget thinking.'
        : '⚠️ The model returned reasoning but no final answer. Try again or choose a different model.';
    else if (completion?.reason) displayContent = '⚠️ The model returned no final answer. Try again or choose a different model.';
  }
  return buildBodyWithSources(displayContent, sources);
}
export function resolveAssistantHistoryContent(event, streamedText = '') {
  return String(event?.content || streamedText || '');
}
// prettier-ignore
export function buildRecoveredBody(event, streamedText = '') {
  const content = String(event?.content || streamedText || '');
  const display =
    event?.contentTruncated === true
      ? `⚠️ **Response truncated** — the recovered run journal kept only part of the full response, so this answer is partial.\n\n${content}`
      : content;
  return buildFinalResponseBody(display, '', event?.grounding?.sources || [], event?.completion || null);
}
export { classifyToolExecutionResult } from '../utils/toolResultOutcome.js';
export function normalizeSources(rawSources) {
  if (!Array.isArray(rawSources)) return [];
  const seen = new Set();
  const out = [];
  for (const source of rawSources) {
    if (!source || typeof source !== 'object') continue;
    const url = String(source.url || '').trim();
    if (!/^https?:\/\//i.test(url)) continue;
    const id = String(source.id || url).trim();
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({
      id: id.slice(0, 80),
      title: String(source.title || '')
        .trim()
        .slice(0, 200),
      url: url.slice(0, 2048),
    });
  }
  return out;
}
