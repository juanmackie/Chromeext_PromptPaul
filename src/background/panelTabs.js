/** @fileoverview Panel, chat-tab, media, and tab-selection helpers for the background worker. @module panelTabs */
import { isSafePublicHttpUrl, MEDIA_FETCH_TIMEOUT_MS, readMediaBlob } from '../utils/mediaFetch.js';
import {
  NOTCH_MAX_INSTRUCTION_CHARS,
  NOTCH_MAX_SELECTION_CHARS,
  PENDING_PANEL_ACTION_KEY,
  sendRuntimeMessage,
} from './messageUtils.js';
export const getExtensionOrigin = () => chrome.runtime.getURL('');
const trimText = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '');
export async function queuePendingPanelAction(payload) {
  if (!chrome.storage?.session) return false;
  try {
    await chrome.storage.session.set({
      [PENDING_PANEL_ACTION_KEY]: { ...payload, queuedAt: Date.now() },
    });
    return true;
  } catch (error) {
    console.error('Background: Failed to queue pending side panel action:', error.message);
    return false;
  }
}
export async function sendPanelMessage(payload) {
  const MAX_RETRIES = 2;
  const message = payload.actionId
    ? payload
    : { ...payload, actionId: `${Date.now()}-${Math.random().toString(36).slice(2, 10)}` };
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    const { response, error } = await sendRuntimeMessage(message);
    if (!error && response && response.ignored !== true) return { queuedFallback: false, response };
    if (attempt < MAX_RETRIES)
      await new Promise((resolve) => setTimeout(resolve, 150 * (attempt + 1)));
  }
  const queued = await queuePendingPanelAction(message);
  if (!queued)
    console.warn(
      `Background: sendMessage (${payload.action}) failed after ${MAX_RETRIES + 1} attempts and queue fallback failed`
    );
  return { queuedFallback: queued, response: null };
}
export async function openSidePanelForTab(tabId, windowId = null) {
  const resolvedWindowId = Number.isInteger(windowId)
    ? windowId
    : (await chrome.tabs.get(tabId))?.windowId;
  if (!Number.isInteger(resolvedWindowId)) throw new Error('The tab window could not be resolved.');
  await chrome.sidePanel.open({ windowId: resolvedWindowId });
}
export async function openPromptPaulForSelection(tabId, selectedText, windowId = null) {
  await openSidePanelForTab(tabId, windowId);
  await sendPanelMessage({ action: 'setSelectedText', selectedText: selectedText || '', tabId });
}
export function openChatInTab() {
  return new Promise((resolve) => {
    chrome.tabs.create({ url: chrome.runtime.getURL('chat.html') }, (tab) => {
      if (chrome.runtime.lastError || !tab?.id)
        resolve({
          success: false,
          error: chrome.runtime.lastError?.message || 'Unable to open chat',
        });
      else resolve({ success: true, mode: 'tab', tabId: tab.id });
    });
  });
}
export async function openChatWithContext(context = {}, options = {}) {
  const {
    tabId,
    windowId = null,
    selectedText = '',
    mediaUrl = '',
    mediaType = 'image',
    instruction = '',
  } = context && typeof context === 'object' && !Array.isArray(context) ? context : {};
  const tab = Number.isInteger(tabId) && tabId >= 0 ? tabId : null;
  const window = Number.isInteger(windowId) ? windowId : null;
  const selected = trimText(selectedText, NOTCH_MAX_SELECTION_CHARS);
  const media = typeof mediaUrl === 'string' ? mediaUrl.trim() : '';
  const prompt = trimText(instruction, NOTCH_MAX_INSTRUCTION_CHARS);
  const kind = ['image', 'video', 'audio'].includes(mediaType) ? mediaType : 'image';
  if (tab === null) return { success: false, error: 'No valid tab context for deep link' };
  if (media && !isSafePublicHttpUrl(media))
    return { success: false, error: 'Media URL must be a public HTTP(S) URL.' };
  if (options.panelOpenPromise) await options.panelOpenPromise;
  else await openSidePanelForTab(tab, window);
  if (media) {
    const { data: mediaData } = await buildMediaData(media, kind);
    await sendPanelMessage({
      action: 'setMediaForAnalysis',
      mediaData: {
        ...mediaData,
        actionType: prompt ? 'custom' : null,
        instructionId: null,
        promptRequest: {
          instruction: prompt || 'Analyze the attached media.',
          context: selected ? { type: 'selected_text', text: selected } : { type: 'media' },
        },
      },
      tabId: tab,
    });
    return { success: true, mode: 'media' };
  }
  await sendPanelMessage({
    action: 'setSelectedText',
    selectedText: selected,
    fromStartChat: true,
    textPrompt: prompt || null,
    tabId: tab,
  });
  return { success: true, mode: 'text' };
}
export function isUsablePanelTab(tab) {
  const url = String(tab?.url || '');
  return Boolean(
    tab &&
    tab.id !== undefined &&
    /^(https?:|file:)/i.test(url) &&
    !/^(chrome|chrome-extension|edge|about|devtools):/i.test(url)
  );
}
const pickPanelTab = (tabs, preferredTabId) =>
  [
    tabs.find((tab) => tab.id === preferredTabId),
    ...tabs.filter((tab) => tab.active),
    ...tabs,
  ].find(isUsablePanelTab);
export async function resolvePanelTabId(preferredTabId = null, options = {}) {
  let tabs = await chrome.tabs.query({ lastFocusedWindow: true });
  if (
    options.rejectUnsupportedActive &&
    tabs.some(
      (tab) =>
        tab?.active &&
        tab.id !== preferredTabId &&
        !/^(chrome|edge|moz)-extension:/i.test(String(tab?.url || '')) &&
        (!String(tab?.url || '') ||
          /^(about:|chrome:|edge:|devtools:)/i.test(String(tab?.url || '')))
    )
  )
    return null;
  let candidate = pickPanelTab(tabs, preferredTabId);
  if (!candidate) {
    tabs = await chrome.tabs.query({});
    candidate = pickPanelTab(tabs, preferredTabId);
  }
  return candidate?.id ?? null;
}
export async function captureRunPageScreenshot(preferredTabId = null) {
  try {
    const preferred = Number.isInteger(preferredTabId) ? preferredTabId : null;
    const tabId = preferred !== null ? preferred : await resolvePanelTabId(null);
    if (tabId == null) return null;
    const tab = await chrome.tabs.get(tabId);
    if (tab?.active !== true || !Number.isInteger(tab.windowId) || !isUsablePanelTab(tab))
      return null;
    const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
    return typeof dataUrl === 'string' ? { dataUrl, url: String(tab.url || '') } : null;
  } catch (error) {
    console.warn('Background: Page screenshot unavailable:', error?.message || String(error));
    return null;
  }
}
const MIME_TYPES = Object.fromEntries(
  'jpg image/jpeg,jpeg image/jpeg,png image/png,gif image/gif,webp image/webp,svg image/svg+xml,bmp image/bmp,tiff image/tiff,mp4 video/mp4,webm video/webm,ogg video/ogg,mp3 audio/mpeg,wav audio/wav,flac audio/flac'
    .split(',')
    .map((pair) => pair.split(' '))
);
export function getMimeTypeFromUrl(url) {
  try {
    const extension = url.split('?')[0].split('#')[0].split('.').pop().toLowerCase();
    return MIME_TYPES[extension] || null;
  } catch (error) {
    console.error('Error determining MIME type:', error);
    return null;
  }
}
function readBlobAsBase64DataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = (error) => {
      console.error('FileReader error:', error);
      reject(error);
    };
    reader.readAsDataURL(blob);
  });
}
export async function fetchMediaAsBase64(url) {
  if (!isSafePublicHttpUrl(url)) throw new Error('Media URL must be a public HTTP(S) URL.');
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), MEDIA_FETCH_TIMEOUT_MS);
  try {
    const response = await fetch(url, { redirect: 'error', signal: controller.signal });
    if (!response.ok)
      throw new Error(`Failed to fetch media: ${response.status} ${response.statusText}`);
    const blob = await readMediaBlob(response);
    const mimeType = response.headers.get('content-type') || getMimeTypeFromUrl(url);
    const dataUrl = await readBlobAsBase64DataUrl(blob);
    return { base64: dataUrl.split(',')[1], mimeType };
  } catch (error) {
    if (error?.name === 'AbortError') throw new Error('Media request timed out.', { cause: error });
    console.error('Error fetching media:', error);
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}
export async function buildMediaData(url, type) {
  try {
    const media = await fetchMediaAsBase64(url);
    return { data: { type, base64: media.base64, url, mimeType: media.mimeType }, error: null };
  } catch (error) {
    return {
      data: { type, base64: null, url, mimeType: getMimeTypeFromUrl(url), error: error.message },
      error,
    };
  }
}
