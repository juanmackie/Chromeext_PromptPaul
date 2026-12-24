/** @fileoverview Loaded page/PDF context controller: loading, applying, and */
/** @module ChatPageController */
import { loadingManager } from '../../loadingManager.js';
import { prepareLoadedPageContext } from './PageContext.js';
import { extractPdfText } from '../utils/pdfExtractor.js';
import { friendlyRuntimeErrorMessage } from '../utils/runtimeErrors.js';
import { requestBackground, showChatArea } from './ChatDom.js';
import { isPageActionsEnabled, setPageActionsEnabled } from './ChatPageAutomation.js';
// prettier-ignore
export function createPageController(chat) {
  const { refs, state, streamState, chatUI } = chat;
  function removePageContextHistory() {
    if (state.pageContextHistoryMessage) {
      const history = streamState.getConversationHistory();
      const index = history.indexOf(state.pageContextHistoryMessage);
      if (index >= 0) history.splice(index, 1);
    }
    state.pageContextHistoryMessage = null;
    state.lastLoadedPageRequest = null;
  }
  function applyLoadedPageContent(response) {
    const prepared = prepareLoadedPageContext(response, {
      hasMediaContext: Boolean(streamState.getMediaData()),
    });
    removePageContextHistory();
    document.querySelectorAll('.loaded-content-container').forEach((container) => {
      container.remove();
    });
    chatUI.addLoadedContentMessage(prepared.sourceInfo, response.content);
    chat.showSiteSuggestions(response.url, response.platform, response.platformInfo);
    state.lastLoadedPageContext = prepared.pageContext;
    state.lastLoadedPageRequest = {
      text: prepared.fitted.text,
      truncated: prepared.fitted.truncated,
      sourceTabId: Number.isInteger(response.sourceTabId) && response.sourceTabId > 0 ? response.sourceTabId : null,
      metadata: {
        title: response.title,
        siteName: response.siteName,
        byline: response.byline,
        url: response.url,
        type: response.type || response.platform,
      },
    };
    chat.composer.setPageContext({
      title: prepared.sourceInfo,
      details: prepared.details,
      type: response.siteName && response.siteName !== 'Unknown' ? response.siteName : 'Page content',
      truncated: prepared.fitted.truncated,
    });
    state.pageContextHistoryMessage = prepared.historyMessage;
    streamState.getConversationHistory().push(state.pageContextHistoryMessage);
    showChatArea(refs.chatMainArea, refs.oneoffInstructionArea);
    refs.userInput.focus();
    const statusParts = ['Content loaded.'];
    if (prepared.fitted.truncated)
      statusParts.push(`Trimmed to fit context budget (${prepared.fitted.includedTokens}/${prepared.fitted.originalTokens} estimated tokens).`);
    if (Number.isFinite(Number(response.loadMs))) statusParts.push(`Page read in ${Math.max(0, Math.round(Number(response.loadMs)))} ms.`);
    chatUI.addMessage('System', statusParts.join(' '));
    chat.syncChatAreaHeight();
  }
  async function loadPdfContent(response, loadingToast, followUpInstruction = '') {
    loadingManager.hideToast(loadingToast);
    const pdfToast = loadingManager.showToast('Reading PDF…', 'info');
    try {
      const pdfStartedAt = Date.now();
      const { text, title, numPages, truncated } = await extractPdfText(response.pdfUrl);
      const pdfMs = Date.now() - pdfStartedAt;
      loadingManager.hideToast(pdfToast);
      applyLoadedPageContent({
        success: true,
        content: text,
        title: title || response.title || 'PDF document',
        siteName: 'PDF document',
        url: response.pdfUrl,
        sourceTabId: response.sourceTabId,
        platform: 'pdf',
        platformInfo: null,
        readStrategy: 'auto',
        loadMs: Number(response.loadMs || 0) + pdfMs,
      });
      if (truncated) chatUI.addMessage('System', `Note: only the first 300 pages were read (PDF has ${numPages} pages).`);
      if (followUpInstruction) void chat.makeApiCall(followUpInstruction, 'auto');
    } catch (pdfError) {
      loadingManager.hideToast(pdfToast);
      console.error('Chat.js: Add page button - PDF failed:', pdfError.message);
      loadingManager.showToast(pdfError.message, 'error');
    }
  }
  async function handleAddPageClick() {
    let loadingToast = null;
    try {
      loadingToast = loadingManager.showToast('Loading tab content...', 'info');
      const loadStartedAt = Date.now();
      const response = await requestBackground({ action: 'getLoadContent' });
      if (response && response.action === 'loadContentResponse') {
        const loadMs = Date.now() - loadStartedAt;
        if (response.isPdf) await loadPdfContent({ ...response, loadMs }, loadingToast);
        else if (response.success && response.content) {
          loadingManager.hideToast(loadingToast);
          applyLoadedPageContent({ ...response, loadMs });
        } else {
          loadingManager.hideToast(loadingToast);
          const errorMsg = response.error || 'Content not available';
          console.error('Chat.js: Add page button - Failed:', errorMsg);
          loadingManager.showToast('No content received: ' + errorMsg, 'error');
        }
      } else {
        loadingManager.hideToast(loadingToast);
        loadingManager.showToast('Unexpected response from background script', 'error');
      }
    } catch (error) {
      if (loadingToast) loadingManager.hideToast(loadingToast);
      console.error('Chat.js: Add page button - Error:', error.message);
      loadingManager.showToast(friendlyRuntimeErrorMessage(error), 'error');
    }
  }
  function detachPageContext(silent = false) {
    removePageContextHistory();
    state.lastLoadedPageContext = null;
    chat.composer?.setSiteActions?.([]);
    document.querySelectorAll('.loaded-content-container').forEach((container) => {
      container.remove();
    });
    chat.composer.setPageContext(null);
    chat.syncChatAreaHeight();
    if (!silent) loadingManager.showToast('Page content detached', 'info');
  }
  async function loadCurrentPageContext(loadingToast = null) {
    const response = await requestBackground({ action: 'getLoadContent' });
    if (!response || response.action !== 'loadContentResponse') throw new Error('Unexpected response from background script');
    if (response.isPdf) {
      await loadPdfContent(response, loadingToast);
      return;
    }
    if (loadingToast) loadingManager.hideToast(loadingToast);
    if (!response.success || !response.content) throw new Error(response.error || 'Content not available');
    applyLoadedPageContent(response);
  }
  async function runStarterPageSummary() {
    const toast = loadingManager.showToast('Loading page content…', 'info');
    try {
      await loadCurrentPageContext(toast);
      await chat.executePagePresetMode('summary');
    } catch (error) {
      if (toast) loadingManager.hideToast(toast);
      loadingManager.showToast(friendlyRuntimeErrorMessage(error), 'error');
    }
  }
  async function runStarterAskPage() {
    const toast = loadingManager.showToast('Loading page content…', 'info');
    try {
      await loadCurrentPageContext(toast);
      refs.userInput.focus();
    } catch (error) {
      if (toast) loadingManager.hideToast(toast);
      loadingManager.showToast(friendlyRuntimeErrorMessage(error), 'error');
    }
  }
  async function toggleActStarter() {
    let enabled;
    try {
      enabled = await isPageActionsEnabled();
      const warning = await setPageActionsEnabled(!enabled);
      chat.composer.setActEnabled(!enabled);
      loadingManager.showToast(
        warning ||
          (enabled
            ? 'Page actions disabled for this browser session.'
            : 'Page actions enabled for this browser session. Risky actions still require approval.'),
        warning ? 'warning' : 'info'
      );
    } catch (error) {
      loadingManager.showToast(error.message || 'Could not update Act permission.', 'error');
      return;
    }
    if (!enabled) refs.userInput.focus();
  }
  refs.addPageButton?.addEventListener('click', handleAddPageClick);
  return {
    applyLoadedPageContent,
    loadPdfContent,
    detachPageContext,
    loadCurrentPageContext,
    runStarterPageSummary,
    runStarterAskPage,
    toggleActStarter,
  };
}
