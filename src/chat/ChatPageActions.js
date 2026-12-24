/** @fileoverview Preset prompt assembly, site action cards, and preset analysis. */
/** @module ChatPageActions */
import { getSuggestionsForSite, extractSiteKey } from '../utils/suggestionStorage.js';
import { inferActionCards } from './ChatActionCards.js';
import { friendlyRuntimeErrorMessage } from '../utils/runtimeErrors.js';
import { requestBackground } from './ChatDom.js';
export const pageMetadata = (source = {}) => ({
  title: source.title,
  siteName: source.siteName,
  byline: source.byline,
  url: source.url,
  type: source.type,
});
export function buildCardPromptRequest(prompt, content, metadata) {
  return { instruction: prompt, context: { type: 'page_content', text: content, metadata } };
}
export function buildSmartPromptRequest(presetKey, content, metadata, presetModes) {
  const preset = presetModes[presetKey] || presetModes.summary;
  return buildCardPromptRequest(preset.prompt, content, metadata);
}
export async function buildSiteActions({ url, platform = null, platformInfo = null, onRun }) {
  const siteKey = extractSiteKey(url);
  const suggestions = siteKey ? await getSuggestionsForSite(siteKey) : [];
  const actionCards = inferActionCards({ url, platform, platformInfo });
  const action = (label, prompt, primary = false) => ({
    id: `site:${label}`,
    label,
    title: prompt || label,
    type: 'site',
    primary,
    run: () => onRun?.(prompt),
  });
  return [
    ...actionCards.map((card) => action(card.title, card.prompt, true)),
    ...suggestions.map((entry) => action(entry.command, entry.prompt)),
  ];
}
export async function executePresetAnalysis(input) {
  const {
    presetKey,
    loadingText,
    successText,
    presetModes,
    chatMainArea,
    oneoffInstructionArea,
    makeApiCall,
    loadingManager,
    chatUI,
    showSiteSuggestions,
  } = input;
  try {
    loadingManager.showToast(loadingText, 'info');
    const response = await requestBackground({ action: 'getTabContent' });
    if (!response || response.action !== 'tabContentResponse') {
      loadingManager.showToast('Unexpected response from background script', 'error');
      return;
    }
    if (!response.content) {
      loadingManager.showToast('No content received from tab.', 'error');
      return;
    }
    const metadata = pageMetadata(response);
    const promptRequest = buildSmartPromptRequest(
      presetKey,
      response.content,
      metadata,
      presetModes
    );
    chatMainArea.style.display = 'block';
    oneoffInstructionArea.style.display = 'none';
    makeApiCall(promptRequest);
    loadingManager.showToast(successText, 'success');
    showSiteSuggestions(response.url, response.platform, response.platformInfo);
    if (metadata.siteName === 'YouTube' || response.type?.includes('youtube'))
      chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
        if (!tabs[0]) return;
        chrome.tabs.sendMessage(tabs[0].id, { action: 'captureVideoFrames' }, (frameRes) => {
          if (frameRes?.success && frameRes.frame) {
            chatUI.addMessage('System', '📸 Visual context captured from video:');
            chatUI.addMediaPreview({
              type: 'image',
              mimeType: 'image/jpeg',
              base64: frameRes.frame.split(',')[1],
            });
          }
        });
      });
  } catch (error) {
    console.error('ChatPageActions: Execute preset error:', error.message);
    loadingManager.showToast(friendlyRuntimeErrorMessage(error), 'error');
  }
}
