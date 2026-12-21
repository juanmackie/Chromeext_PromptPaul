/**
 * @fileoverview Chat Interface for Prompt Paul Chrome Extension
 *
 * This module handles the side panel chat interface including:
 * - Message sending and receiving
 * - Streaming API response handling
 * - Quick actions (load content, summarize, explain)
 * - Pinned custom instructions
 * - Copy functionality for messages
 * - Voice input support
 *
 * @module chat
 * @requires ./themeUtils.js
 * @requires ./loadingManager.js
 */
import { setupThemeToggle } from './themeUtils.js';
import { loadingManager } from './loadingManager.js';
import { normalizeToolChoice } from './src/utils/toolChoiceBuilder.js';
import { PAGE_ACTION_NAMES, PAGE_TAB_ACTION_NAMES } from './src/utils/pageActionPolicy.js';
import { chatUI } from './src/chat/ChatUI.js';
import './src/chat/ChatAnswerRenderer.js';
import { attachCopyListeners, postProcessRenderedContent } from './src/chat/ChatClipboard.js';
import {
  getApiConfig,
  getApiConfigCached,
  getTools,
  prepareRunMessages,
  startRun,
  executeRun,
  abortRun,
  pauseActRunForChange,
  resumeActRun,
  resumeActCorrection,
  getRunAuth,
  refreshRunOwnerToken,
  setRunOwnerToken,
  clearRunOwnerToken,
  selectOptimalProfile,
} from './src/chat/ChatAPI.js';
import {
  isWebSearchEnabled,
  initWebSearchToggle,
  buildFinalResponseBody,
  buildRecoveredBody,
  resolveAssistantHistoryContent,
  classifyToolExecutionResult,
} from './src/chat/ChatGrounding.js';
import { MediaType, getMediaAnalysisPrompt } from './src/chat/ChatMedia.js';
import { trackInstructionUsage } from './src/chat/ChatUsageAnalytics.js';
import { initChatModelStatus, setEffectiveProfile } from './src/chat/ChatModelStatus.js';
import { StreamStateManager } from './src/chat/ChatStream.js';
import { prepareLoadedPageContext } from './src/chat/PageContext.js';
import { extractPdfText } from './src/utils/pdfExtractor.js';
import { friendlyRuntimeErrorMessage } from './src/utils/runtimeErrors.js';
import { RUN_STATES, setRunState } from './src/utils/runState.js';
import { chatComposer } from './src/chat/ChatComposer.js';
import { buildEffectivePromptRequest } from './src/chat/ChatContextAssembly.js';
import { openWorkflowSkillDialog } from './src/chat/ChatWorkflowSkillDialog.js';
import { openProcedurePreview } from './src/chat/ChatProcedurePreview.js';
import {
  buildWorkflowSkillDraft,
  buildWorkflowSkillMarkdown,
  formatPermissionPreview,
  readWorkflowProcedure,
  summarizeWorkflowProcedure,
} from './src/chat/ChatWorkflowSkills.js';
import { initChatSetupGuide } from './src/chat/ChatSetupGuide.js';
import {
  createSubmissionDraft,
  planDraftRestoration,
  shouldClearSubmittedInput,
} from './src/chat/ChatDraftPreservation.js';
import { SandboxHost, SANDBOX_ACTION } from './src/sandbox/index.js';
import { renderMarkdown } from './src/utils/domSanitizer.js';
import {
  buildExplainPrompt,
  buildSummarizePrompt,
  PROOFREAD_PROMPT,
  composeUserPrompt,
  getPromptInstruction,
} from './src/prompts.js';
import {
  buildCardPromptRequest,
  buildSmartPromptRequest,
  buildSiteActions,
  executePresetAnalysis,
} from './src/chat/ChatPageActions.js';
import {
  isPageActionsEnabled,
  setPageActionsEnabled,
  setPageActionsRunActive,
  initPageActionsToggle,
  renderPageActionConfirmation,
  resolvePageActionConfirmation,
  cancelPageActionConfirmations,
  updatePageActionActivity,
  updatePageTaskProgress,
  handlePageUserInputRequest,
} from './src/chat/ChatPageAutomation.js';
import {
  clearActiveRun,
  inspectRunLiveness,
  loadActiveRunJournal,
  loadSelectedActCheckpoint,
  refreshActMissionCards,
  renderDestinationChoice,
  restoreRunJournal,
} from './src/chat/ChatRunRecovery.js';
import * as hermesChat from './src/chat/ChatHermes.js';
import { initQuickActionsMenu } from './src/chat/ChatActionMenu.js';
import { readCurrentPageSelection } from './src/chat/ChatSelection.js';
import { PanelActionTracker } from './src/chat/PanelActionTracker.js';
import { shouldReleaseSelectionTabId } from './src/chat/ChatTabOwnership.js';
import {
  initializeDevDiagnostics,
  installDevErrorHandlers,
  recordDevDiagnostic,
} from './src/utils/devDiagnostics.js';
import { resolveResumeInstruction } from './src/utils/pageActionCheckpoint.js';

void initializeDevDiagnostics('chat');
installDevErrorHandlers('chat');
// Panel-open timing is measured locally from module evaluation to the end of
// DOM initialization and reported only to the opt-in local diagnostics tracer.
const PANEL_OPENED_AT =
  typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
// ── Lazy Module Loaders ───────────────────────────────────────────
// Non-critical modules are loaded on demand to reduce initial startup cost.
/** @type {import('./src/chat/ChatSkills.js') | null} */
let _chatSkillsModule = null;
/**
 * Lazy-load the ChatSkills module.
 * Loaded on first "/" keypress or skill command invocation.
 * @returns {Promise<import('./src/chat/ChatSkills.js')>}
 */
async function getChatSkills() {
  if (!_chatSkillsModule) {
    _chatSkillsModule = await import('./src/chat/ChatSkills.js');
  }
  return _chatSkillsModule;
}
/** @type {import('./src/chat/ChatVoice.js') | null} */
let _chatVoiceModule = null;
/**
 * Lazy-load the ChatVoice module.
 * Loaded on first voice-toggle button click.
 * @returns {Promise<import('./src/chat/ChatVoice.js')>}
 */
async function getChatVoice() {
  if (!_chatVoiceModule) {
    _chatVoiceModule = await import('./src/chat/ChatVoice.js');
  }
  return _chatVoiceModule;
}
/** @type {import('./src/chat/ChatMedia.js') | null} */
let _chatMediaModule = null;
/**
 * Lazy-load the ChatMedia module for media-heavy operations.
 * @returns {Promise<import('./src/chat/ChatMedia.js')>}
 */
async function getChatMedia() {
  if (!_chatMediaModule) {
    _chatMediaModule = await import('./src/chat/ChatMedia.js');
  }
  return _chatMediaModule;
}
const PAGE_ACTIVITY_TOOL_NAMES = new Set([...PAGE_ACTION_NAMES, ...PAGE_TAB_ACTION_NAMES]);

function renderMarkdownInto(element, markdown) {
  if (!element) return;
  const safeHtml = renderMarkdown(markdown);
  if (typeof DOMParser !== 'function') {
    element.textContent = String(markdown || '');
    return;
  }
  const parsed = new DOMParser().parseFromString(safeHtml, 'text/html');
  const fragment = document.createDocumentFragment();
  for (const node of parsed.body.childNodes) {
    fragment.appendChild(document.importNode(node, true));
  }
  element.replaceChildren(fragment);
}
function formatUserMessageForDisplay(message) {
  const text = String(message || '');
  const firstLine = text.split(/\r?\n/)[0];
  const maxInlineLength = 240;
  if (firstLine.length <= maxInlineLength) return firstLine;
  return `${firstLine.slice(0, maxInlineLength)}…`;
}
document.addEventListener('DOMContentLoaded', () => {
  recordDevDiagnostic('chat_loaded', {
    href: window.location.href,
    userAgent: navigator.userAgent,
  });
  const chatArea = document.getElementById('chat-area');
  const userInput = document.getElementById('user-input');
  const sendButton = document.getElementById('send-button');
  const selectedTextDiv = document.getElementById('selectedText');
  const selectedTextStrip = document.getElementById('selected-text-strip');
  const selectedTextSnippet = document.getElementById('selected-text-snippet');
  const selectedTextRemoveButton = document.getElementById('selected-text-remove-button');
  const instructionInput = document.getElementById('instructionInput');
  const submitBtn = document.getElementById('submitBtn');
  const chatMainArea = document.getElementById('chat-main-area');
  const oneoffInstructionArea = document.getElementById('oneoff-instruction-area');
  // Quick Actions Sidebar Elements
  const addPageButton = document.getElementById('add-page-button');
  const analyzeButton = document.getElementById('analyze-button');
  const analyzeDropdown = document.getElementById('analyze-dropdown');
  const proofreadButton = document.getElementById('proofread-button');
  const explainButton = document.getElementById('explain-button');

  // Initialize chatUI DOM references
  chatUI.initialize();
  const pinnedActionsContainer = document.getElementById('pinned-actions-container');
  initQuickActionsMenu(document.getElementById('quick-actions-sidebar'));
  // Preset registry for analysis modes
  const PRESET_MODES = {
    summary: {
      key: 'summary',
      label: 'Summary',
      icon: 'auto_awesome',
      prompt: buildSummarizePrompt('content'),
    },
    tldr: {
      key: 'tldr',
      label: 'TL;DR',
      icon: 'short_text',
      prompt: 'Provide a very brief TL;DR (3-4 sentences) of this content.',
    },
    technical: {
      key: 'technical',
      label: 'Technical',
      icon: 'code',
      prompt: 'Provide a technical deep dive of this content.',
    },
    proofread: {
      key: 'proofread',
      label: 'Proofread',
      icon: 'spellcheck',
      prompt: PROOFREAD_PROMPT,
    },
    executive: {
      key: 'executive',
      label: 'Executive',
      icon: 'assignment',
      prompt: 'Provide an executive summary of this content.',
    },
  };

  let lastUsedPreset = 'summary'; // Default preset mode
  let lastLoadedPageContext = null;
  // Bounded page text + identity for the attached page, kept so page-scoped
  // quick actions (action cards, page presets) can carry the page content in
  // the current request instead of relying on an earlier history turn.
  let lastLoadedPageRequest = null;
  let pageContextHistoryMessage = null;

  /**
   * Helper to execute a preset analysis.
   */
  async function executePreset(presetKey, loadingText, successText) {
    await executePresetAnalysis({
      presetKey,
      loadingText,
      successText,
      presetModes: PRESET_MODES,
      chatMainArea,
      oneoffInstructionArea,
      makeApiCall,
      loadingManager,
      chatUI,
      showSiteSuggestions,
    });
  }

  /**
   * Helper to execute a specific preset mode.
   */
  async function executePagePresetMode(modeKey) {
    const preset = PRESET_MODES[modeKey];
    if (!preset) {
      console.warn('Unknown preset mode:', modeKey);
      return;
    }
    executePreset(modeKey, `Generating ${preset.label}...`, `${preset.label} started`);
  }

  // Page-scoped quick actions (site cards, page presets) send the attached page
  // text inside the request, matching the preset and notch paths. Without
  // attached page content the instruction is passed through unchanged.
  function buildPageScopedRequest(instruction) {
    if (!lastLoadedPageRequest) return instruction;
    return buildCardPromptRequest(
      instruction,
      lastLoadedPageRequest.text,
      lastLoadedPageRequest.metadata
    );
  }

  /**
   * Pin the currently attached sources for the rest of this panel session so
   * a later task can reuse them. The text stays in composer memory; nothing
   * is written to storage, a run record, or a journal.
   */
  function pinAttachedContext() {
    const entries = [];
    const selected = getSelectedText();
    if (selected) {
      entries.push({ type: 'selected_text', text: selected, label: 'Selected text' });
    }
    const pendingDocument = composer?.getPendingDocument?.();
    if (pendingDocument) {
      entries.push({
        type: 'document',
        text: pendingDocument.text,
        metadata: { name: pendingDocument.name },
        label: pendingDocument.name,
        truncated: pendingDocument.truncated === true,
      });
    }
    if (lastLoadedPageRequest) {
      entries.push({
        type: 'page_content',
        text: lastLoadedPageRequest.text,
        metadata: lastLoadedPageRequest.metadata,
        label: lastLoadedPageRequest.metadata?.title || 'Page content',
        truncated: lastLoadedPageRequest.truncated === true,
      });
    }
    const added = composer?.pinContexts?.(entries) || 0;
    if (added > 0) {
      loadingManager.showToast(
        `${added} source${added === 1 ? '' : 's'} pinned for this session. Unpin from the context tray.`,
        'info'
      );
    } else if (entries.length === 0) {
      loadingManager.showToast('Attach a page, selection, or document before pinning.', 'warning');
    } else {
      loadingManager.showToast(
        'Those sources are already pinned or the pin limit is reached.',
        'info'
      );
    }
  }

  /**
   * Read a saved skill's verified fast path, if it has one.
   * @param {string} name
   * @returns {Promise<object|null>}
   */
  async function getSavedSkillProcedure(name) {
    if (!name) return null;
    const response = await new Promise((resolve) => {
      chrome.runtime.sendMessage({ action: 'getSkillContent', name }, (result) => {
        if (chrome.runtime.lastError) resolve(null);
        else resolve(result || null);
      });
    });
    return readWorkflowProcedure(response?.content?.instructions || '');
  }

  /**
   * Offer to save one finished workflow as a reusable skill. The draft holds the
   * user's instruction and the names of tools the run used; the dialog shows a
   * permission preview and never reads page content or credentials.
   * @param {{instruction:string, runId:string|null}} input
   */
  function openSaveWorkflowSkillDialog({ instruction, runId }) {
    const toolsUsed = Array.from(toolsUsedByRun.get(runId) || []);
    const procedure = (runId && proceduresByRunId.get(runId)) || null;
    const procedurePreview = procedure ? summarizeWorkflowProcedure(procedure) : null;
    const draft = buildWorkflowSkillDraft({ instruction, toolsUsed });
    openWorkflowSkillDialog({
      host: inputArea,
      draft,
      procedurePreview,
      permissionPreview: formatPermissionPreview({ toolsUsed, procedure }),
      onSave: async (current) => {
        const built = buildWorkflowSkillMarkdown(current, {
          procedure: current.includeProcedure ? procedure : null,
        });
        if (!built.valid) return { success: false, error: built.error };
        const response = await new Promise((resolve) => {
          chrome.runtime.sendMessage(
            { action: 'saveCustomSkill', skillMd: built.skillMd },
            (result) => {
              if (chrome.runtime.lastError) {
                resolve({
                  success: false,
                  error: friendlyRuntimeErrorMessage(chrome.runtime.lastError.message),
                });
              } else {
                resolve(result || { success: false, error: 'No response from the background.' });
              }
            }
          );
        });
        if (response?.success) {
          loadingManager.showToast(
            `Saved skill "${response.name}"${response.updated ? ' (updated)' : ''}. Edit it in Options.`,
            'success'
          );
        }
        return response;
      },
      onRun: async (current, saved, runInput) => {
        // The saved skill already carries its instructions into the system
        // prompt. An empty per-run input would leave the previous assistant
        // message as the last turn (Hermes rejects it; Anthropic reads it as a
        // prefill), so send a short neutral instruction instead of replaying
        // the stored or earlier intent.
        const perRunInput = String(runInput || '').trim();
        const instruction = perRunInput || 'Apply the saved skill to this conversation.';
        if (current.includeProcedure && procedurePreview) {
          // No slots: the save dialog already listed the steps, so one action
          // can start the replay. With slots, collect their values first.
          if (procedurePreview.slots.length === 0) {
            await makeApiCall({ instruction }, 'auto', saved.name, undefined, null, {});
            return;
          }
          openProcedurePreview({
            host: inputArea,
            preview: procedurePreview,
            onRun: (values) =>
              makeApiCall({ instruction }, 'auto', saved.name, undefined, null, values),
            onRunWithModel: () => makeApiCall({ instruction }, 'auto', saved.name),
          });
          return;
        }
        await makeApiCall({ instruction }, 'auto', saved.name);
      },
    });
  }

  async function showSiteSuggestions(url, platform = null, platformInfo = null) {
    if (!url) {
      composer?.setSiteActions?.([]);
      return;
    }
    const actions = await buildSiteActions({
      url,
      platform,
      platformInfo,
      onRun: (prompt) => {
        activateSelectedTextActionView();
        // Cards only render while page context is attached, so the page content
        // travels with the instruction rather than relying on history.
        makeApiCall(buildPageScopedRequest(prompt));
      },
    });
    composer.setSiteActions(actions);
  }

  function activateSelectedTextActionView() {
    chatMainArea.classList.remove('hidden');
    oneoffInstructionArea.classList.add('hidden');
  }

  function clearSelectedTextState() {
    composer?.clearAnswerFollowup?.();
    selectedText = null;
    // Clearing the sticky selection normally releases the source-tab identity
    // that arrived with it (so the next live selection read follows the
    // browser's active tab), but the tab is shared with page/media/document
    // attachments: while one is still attached it keeps the identity and the
    // selection simply stops owning it.
    if (selectionOwnsTabId) {
      if (
        shouldReleaseSelectionTabId({
          selectionOwnsTabId,
          pageAttached: Boolean(lastLoadedPageRequest || lastLoadedPageContext),
          mediaAttached: Boolean(streamState.getMediaData()),
          documentAttached: Boolean(composer?.getPendingDocument?.()),
        })
      ) {
        tabId = null;
      }
      selectionOwnsTabId = false;
    }
    selectedTextDiv.textContent = '';
    refreshSelectedTextActionState();
    syncChatAreaHeight();
  }

  function getSelectedText() {
    return String(selectedText || '').trim();
  }

  function getSelectedTextForAction(actionLabel) {
    const text = getSelectedText();
    if (!text) {
      loadingManager.showToast(`Please select text first to ${actionLabel}.`, 'warning');
      return null;
    }

    return text;
  }

  function hasConversation() {
    const history = streamState.getConversationHistory();
    return Array.isArray(history) && history.length > 0;
  }

  // A previous-response follow-up needs an actual assistant turn. Loaded page
  // content is a user message, so hasConversation() alone is not enough.
  function hasPreviousAssistantResponse() {
    const history = streamState.getConversationHistory();
    return Array.isArray(history) && history.some((message) => message?.role === 'assistant');
  }

  function updateSelectedTextActionButtons() {
    [analyzeButton, proofreadButton, explainButton, analyzeDropdown, customPromptsDropdown].forEach(
      (button) => {
        if (!button) return;
        button.disabled = false;
        button.title = button.dataset.enabledTitle || button.title;
      }
    );
  }

  function updateSelectedTextChip() {
    if (!selectedTextStrip) return;
    const text = getSelectedText();
    if (text) {
      if (selectedTextSnippet) {
        selectedTextSnippet.textContent = text.length > 140 ? `${text.slice(0, 140)}…` : text;
      }
      selectedTextStrip.hidden = false;
    } else {
      selectedTextStrip.hidden = true;
      if (selectedTextSnippet) selectedTextSnippet.textContent = '';
    }
  }

  function refreshSelectedTextActionState() {
    updateSelectedTextActionButtons();
    updateSelectedTextChip();
  }

  // Restores the originating selected-text context into the tray so an Edit
  // replays the same request the original response used, not the current one.
  function applySelectedTextContext(text) {
    composer?.clearAnswerFollowup?.();
    selectedText = String(text || '').trim();
    if (selectedText) {
      activateSelectedTextActionView();
      refreshSelectedTextActionState();
    }
  }

  async function composeActionPrompt(basePrompt, actionLabel) {
    if (!getSelectedText()) {
      selectedText = await readCurrentPageSelection(getRunSourceTabId());
      if (selectedText) refreshSelectedTextActionState();
    }
    const text = getSelectedText();
    if (text) {
      return {
        instruction: basePrompt,
        context: {
          type: 'selected_text',
          text,
        },
      };
    }
    if (lastLoadedPageRequest) {
      // A page-scoped mode runs against the attached page, not against a
      // previous assistant response.
      return buildPageScopedRequest(basePrompt);
    }
    if (hasPreviousAssistantResponse()) {
      return {
        instruction: basePrompt,
        context: {
          type: 'previous_response',
        },
      };
    }
    getSelectedTextForAction(actionLabel);
    return null;
  }

  async function runSelectedTextPrompt(prompt, toolChoice, actionLabel) {
    const composed = await composeActionPrompt(prompt, actionLabel);
    if (composed === null) {
      return false;
    }

    activateSelectedTextActionView();
    await makeApiCall(composed, toolChoice);
    // Keep the selection sticky so further actions can run on the same text.
    return true;
  }

  async function executeSelectedTextMode(modeKey) {
    const preset = PRESET_MODES[modeKey];
    if (!preset) {
      console.warn('Unknown preset mode:', modeKey);
      return false;
    }

    const composed = await composeActionPrompt(preset.prompt, `run ${preset.label}`);
    if (composed === null) {
      return false;
    }

    lastUsedPreset = modeKey;
    activateSelectedTextActionView();
    loadingManager.showToast(`${preset.label} started`, 'info');
    await makeApiCall(composed, 'auto');
    // Keep the selection sticky so further actions can run on the same text.
    return true;
  }

  async function executeSelectedTextInstruction(instruction, source = 'side_panel') {
    const actionName = instruction.name || 'this prompt';
    const composed = await composeActionPrompt(instruction.content, `run ${actionName}`);
    if (composed === null) {
      return false;
    }

    trackInstructionUsage(instruction.id, source);
    activateSelectedTextActionView();
    await makeApiCall(composed, normalizeToolChoice(instruction.tool_choice));
    // Keep the selection sticky so further actions can run on the same text.
    return true;
  }

  function removePageContextHistory() {
    if (pageContextHistoryMessage) {
      const history = streamState.getConversationHistory();
      const index = history.indexOf(pageContextHistoryMessage);
      if (index >= 0) history.splice(index, 1);
    }
    pageContextHistoryMessage = null;
    lastLoadedPageRequest = null;
  }

  // Inserts already-extracted page content into the chat context. Shared by the
  // normal DOM path and the PDF path (which supplies a response-shaped object).
  function applyLoadedPageContent(response) {
    // Prepare everything first so a budget or prompt error cannot leave a
    // visible page card without matching model context.
    const prepared = prepareLoadedPageContext(response, {
      hasMediaContext: Boolean(streamState.getMediaData()),
    });

    removePageContextHistory();
    document.querySelectorAll('.loaded-content-container').forEach((container) => {
      container.remove();
    });
    chatUI.addLoadedContentMessage(prepared.sourceInfo, response.content);
    showSiteSuggestions(response.url, response.platform, response.platformInfo);

    lastLoadedPageContext = prepared.pageContext;
    lastLoadedPageRequest = {
      text: prepared.fitted.text,
      truncated: prepared.fitted.truncated,
      sourceTabId:
        Number.isInteger(response.sourceTabId) && response.sourceTabId > 0
          ? response.sourceTabId
          : null,
      metadata: {
        title: response.title,
        siteName: response.siteName,
        byline: response.byline,
        url: response.url,
        type: response.type || response.platform,
      },
    };
    composer.setPageContext({
      title: prepared.sourceInfo,
      details: prepared.details,
      type:
        response.siteName && response.siteName !== 'Unknown' ? response.siteName : 'Page content',
      truncated: prepared.fitted.truncated,
    });
    pageContextHistoryMessage = prepared.historyMessage;
    streamState.getConversationHistory().push(pageContextHistoryMessage);

    chatMainArea.classList.remove('hidden');
    oneoffInstructionArea.classList.add('hidden');
    userInput.focus();
    const statusParts = ['Content loaded.'];
    if (prepared.fitted.truncated) {
      statusParts.push(
        `Trimmed to fit context budget (${prepared.fitted.includedTokens}/${prepared.fitted.originalTokens} estimated tokens).`
      );
    }
    if (Number.isFinite(Number(response.loadMs))) {
      statusParts.push(`Page read in ${Math.max(0, Math.round(Number(response.loadMs)))} ms.`);
    }
    chatUI.addMessage('System', statusParts.join(' '));
    syncChatAreaHeight();
  }

  // Reads a PDF in the chat page via pdf.js and feeds the text into the chat.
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
      if (truncated) {
        chatUI.addMessage(
          'System',
          `Note: only the first 300 pages were read (PDF has ${numPages} pages).`
        );
      }
      if (followUpInstruction) void makeApiCall(followUpInstruction, 'auto');
    } catch (pdfError) {
      loadingManager.hideToast(pdfToast);
      console.error('Chat.js: Add page button - PDF failed:', pdfError.message);
      loadingManager.showToast(pdfError.message, 'error');
    }
  }

  // Add event listeners for quick action buttons
  if (addPageButton) {
    addPageButton.addEventListener('click', async () => {
      let loadingToast = null;
      try {
        loadingToast = loadingManager.showToast('Loading tab content...', 'info');

        const loadStartedAt = Date.now();
        const response = await new Promise((resolve, reject) => {
          chrome.runtime.sendMessage({ action: 'getLoadContent' }, (res) => {
            if (chrome.runtime.lastError) {
              reject(new Error(friendlyRuntimeErrorMessage(chrome.runtime.lastError.message)));
            } else {
              resolve(res);
            }
          });
        });

        if (response && response.action === 'loadContentResponse') {
          const loadMs = Date.now() - loadStartedAt;
          if (response.isPdf) {
            await loadPdfContent({ ...response, loadMs }, loadingToast);
          } else if (response.success && response.content) {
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
    });
  }

  if (analyzeButton) {
    analyzeButton.addEventListener('click', () => {
      executeSelectedTextMode(lastUsedPreset);
    });
  }

  if (proofreadButton) {
    proofreadButton.addEventListener('click', () => {
      executeSelectedTextMode('proofread');
    });
  }

  // ── Slash-command typeahead picker ────────────────────────────
  let slashMenuVisible = false;
  let slashMenu = null;
  let slashCandidates = [];
  let slashActiveIndex = 0;
  let cachedSkills = [];
  let cachedSlashCommands = [];
  let slashLoaded = false;

  // Analyze dropdown - shows preset menu
  let presetMenuVisible = false;
  let presetMenu = null;

  function createPresetMenu() {
    if (presetMenu) return presetMenu;

    presetMenu = document.createElement('div');
    presetMenu.id = 'preset-menu';

    Object.values(PRESET_MODES).forEach((preset) => {
      const item = document.createElement('button');
      item.className = 'preset-menu-item';
      item.dataset.mode = preset.key;
      item.textContent = preset.label;

      item.addEventListener('click', () => {
        hidePresetMenu();
        executeSelectedTextMode(preset.key);
      });

      presetMenu.appendChild(item);
    });

    document.body.appendChild(presetMenu);
    return presetMenu;
  }

  function positionMenu(menu, anchor) {
    const rect = anchor.getBoundingClientRect();
    menu.style.left = `${rect.left}px`;
    menu.style.top = `${rect.bottom + 4}px`;
  }

  function showPresetMenu() {
    const menu = createPresetMenu();
    positionMenu(menu, analyzeDropdown);
    menu.style.display = 'block';
    presetMenuVisible = true;
  }

  function hidePresetMenu() {
    if (presetMenu) {
      presetMenu.style.display = 'none';
    }
    presetMenuVisible = false;
  }

  if (analyzeDropdown) {
    analyzeDropdown.addEventListener('click', (e) => {
      e.stopPropagation();
      if (presetMenuVisible) {
        hidePresetMenu();
      } else {
        showPresetMenu();
      }
    });
  }

  // Close menu when clicking outside
  document.addEventListener('click', (e) => {
    if (presetMenuVisible && !presetMenu?.contains(e.target)) {
      hidePresetMenu();
    }
  });

  // Custom Prompts Dropdown
  let customPromptsMenuVisible = false;
  let customPromptsMenu = null;

  async function createCustomPromptsMenu() {
    if (customPromptsMenu) return customPromptsMenu;
    customPromptsMenu = document.createElement('div');
    customPromptsMenu.id = 'custom-prompts-menu';
    document.body.appendChild(customPromptsMenu);
    return customPromptsMenu;
  }

  async function populateCustomPromptsMenu() {
    const menu = await createCustomPromptsMenu();
    menu.innerHTML = '';

    const { instructions, pinnedQuickActions } = await new Promise((resolve) => {
      chrome.storage.local.get(['instructions', 'pinnedQuickActions'], resolve);
    });

    const allInstructions = instructions || [];
    const pinnedIds = new Set(pinnedQuickActions || []);

    if (allInstructions.length === 0) {
      menu.innerHTML =
        '<div class="custom-prompt-item" style="color:var(--ext-muted-foreground);font-style:italic;cursor:default;">No custom prompts</div>';
      return;
    }

    const sorted = [...allInstructions].sort((a, b) => {
      const aPinned = pinnedIds.has(a.id);
      const bPinned = pinnedIds.has(b.id);
      if (aPinned && !bPinned) return -1;
      if (!aPinned && bPinned) return 1;
      return (a.name || '').localeCompare(b.name || '');
    });

    sorted.forEach((instruction) => {
      const isPinned = pinnedIds.has(instruction.id);
      const item = document.createElement('button');
      item.className = 'custom-prompt-item' + (isPinned ? ' pinned' : '');
      const iconLetter = instruction.name ? instruction.name[0].toUpperCase() : '?';
      const icon = document.createElement('span');
      icon.className = 'custom-prompt-icon';
      icon.textContent = iconLetter;
      item.appendChild(icon);
      item.appendChild(document.createTextNode(instruction.name || 'Untitled prompt'));
      item.addEventListener('click', () => {
        hideCustomPromptsMenu();
        executeSelectedTextInstruction(instruction);
      });
      menu.appendChild(item);
    });
  }

  async function showCustomPromptsMenu() {
    await populateCustomPromptsMenu();
    positionMenu(customPromptsMenu, customPromptsDropdown);
    customPromptsMenu.style.display = 'block';
    customPromptsMenuVisible = true;
  }

  function hideCustomPromptsMenu() {
    if (customPromptsMenu) customPromptsMenu.style.display = 'none';
    customPromptsMenuVisible = false;
  }

  const customPromptsDropdown = document.getElementById('custom-prompts-dropdown');
  if (customPromptsDropdown) {
    customPromptsDropdown.addEventListener('click', (e) => {
      e.stopPropagation();
      customPromptsMenuVisible ? hideCustomPromptsMenu() : showCustomPromptsMenu();
    });
  }

  document.addEventListener('click', (e) => {
    if (
      customPromptsMenuVisible &&
      !customPromptsMenu?.contains(e.target) &&
      !customPromptsDropdown?.contains(e.target)
    ) {
      hideCustomPromptsMenu();
    }
  });

  window.addEventListener(
    'scroll',
    () => {
      if (presetMenuVisible && presetMenu && analyzeDropdown)
        positionMenu(presetMenu, analyzeDropdown);
      if (customPromptsMenuVisible && customPromptsMenu && customPromptsDropdown) {
        positionMenu(customPromptsMenu, customPromptsDropdown);
      }
    },
    true
  );
  window.addEventListener('resize', () => {
    if (presetMenuVisible && presetMenu && analyzeDropdown)
      positionMenu(presetMenu, analyzeDropdown);
    if (customPromptsMenuVisible && customPromptsMenu && customPromptsDropdown) {
      positionMenu(customPromptsMenu, customPromptsDropdown);
    }
  });

  // ── Slash-command typeahead picker functions ─────────────────

  async function refreshSlashCandidates() {
    try {
      const resp = await new Promise((resolve) => {
        chrome.runtime.sendMessage({ action: 'getSkills' }, (response) => {
          if (chrome.runtime.lastError) resolve({ skills: [], slashCommands: [] });
          else resolve(response || { skills: [], slashCommands: [] });
        });
      });
      cachedSkills = resp.skills || [];
      cachedSlashCommands = resp.slashCommands || [];
    } catch {
      cachedSkills = [];
      cachedSlashCommands = [];
    }
  }

  function createSlashMenu() {
    if (slashMenu) return slashMenu;
    slashMenu = document.createElement('div');
    slashMenu.id = 'slash-command-menu';
    document.body.appendChild(slashMenu);
    return slashMenu;
  }

  function positionSlashMenu() {
    if (!slashMenu) return;
    const wrapper = document.getElementById('input-wrapper');
    if (!wrapper) return;
    const rect = wrapper.getBoundingClientRect();
    slashMenu.style.left = `${rect.left}px`;
    slashMenu.style.bottom = `${window.innerHeight - rect.top + 4}px`;
    slashMenu.style.top = 'auto';
  }

  function updateSlashMenu(query) {
    const menu = createSlashMenu();

    const { buildSlashCandidates: build, filterSlashCandidates: filter } = _chatSkillsModule || {};
    if (!build || !filter) return;

    const allCandidates = build(cachedSkills, cachedSlashCommands);
    const filtered = filter(query, allCandidates);

    menu.innerHTML = '';
    slashActiveIndex = 0;

    if (filtered.length === 0) {
      menu.style.display = 'none';
      slashMenuVisible = false;
      return;
    }

    filtered.forEach((candidate, idx) => {
      const item = document.createElement('button');
      item.className = 'slash-menu-item' + (idx === 0 ? ' active' : '');
      item.dataset.index = idx;

      const nameSpan = document.createElement('span');
      nameSpan.className = 'slash-menu-name';
      nameSpan.textContent = candidate.label;
      item.appendChild(nameSpan);

      if (candidate.description) {
        const descSpan = document.createElement('span');
        descSpan.className = 'slash-menu-desc';
        descSpan.textContent = candidate.description;
        item.appendChild(descSpan);
      }

      item.addEventListener('click', () => {
        acceptSlash(candidate);
      });

      menu.appendChild(item);
    });

    slashCandidates = filtered;
    positionSlashMenu();
    menu.style.display = 'block';
    slashMenuVisible = true;
  }

  function moveSlashActive(delta) {
    if (!slashMenuVisible || slashCandidates.length === 0) return;
    const items = slashMenu.querySelectorAll('.slash-menu-item');
    if (items.length === 0) return;

    items[slashActiveIndex]?.classList.remove('active');
    slashActiveIndex = (slashActiveIndex + delta + items.length) % items.length;
    items[slashActiveIndex]?.classList.add('active');
    items[slashActiveIndex]?.scrollIntoView({ block: 'nearest' });
  }

  function acceptSlash(candidate) {
    if (!candidate) return;
    const input = document.getElementById('user-input');
    if (!input) return;

    const val = input.value;
    const slashIdx = val.indexOf('/');
    if (slashIdx !== -1) {
      input.value = val.slice(0, slashIdx) + candidate.label + ' ';
    } else {
      input.value = candidate.label + ' ';
    }

    hideSlashMenu();
    input.focus();
  }

  function hideSlashMenu() {
    if (slashMenu) {
      slashMenu.style.display = 'none';
    }
    slashMenuVisible = false;
    slashActiveIndex = 0;
    slashLoaded = false;
  }

  function isSlashMenuVisible() {
    return slashMenuVisible;
  }

  if (explainButton) {
    explainButton.addEventListener('click', async () => {
      await runSelectedTextPrompt(buildExplainPrompt('selected text'), 'auto', 'run Explain');
    });
  }

  if (selectedTextRemoveButton) {
    selectedTextRemoveButton.addEventListener('click', () => {
      clearSelectedTextState();
      loadingManager.showToast(
        'Selected text detached: actions now continue the conversation',
        'info'
      );
    });
  }

  // Initialize opt-in page action and web grounding toggles.
  initPageActionsToggle(document.getElementById('page-actions-toggle'), loadingManager);
  initWebSearchToggle(document.getElementById('web-search-toggle'), loadingManager);

  const darkThemeToggle = document.getElementById('darkThemeToggle');
  if (darkThemeToggle) {
    setupThemeToggle(darkThemeToggle);
  }

  initChatModelStatus({
    statusElement: document.getElementById('sidebar-model-status'),
    modeElement: document.getElementById('sidebar-mode-value'),
    modelElement: document.getElementById('sidebar-model-value'),
    reasoningElement: document.getElementById('sidebar-reasoning-value'),
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && (changes.pinnedQuickActions || changes.instructions)) {
      renderPinnedActions();
    }
    if (area === 'local' && (changes.profiles || changes.lastSelectedProfileId)) {
      void conversationControls?.refresh();
    }
  });
  const PENDING_PANEL_ACTION_KEY = 'pendingPanelAction';

  let selectedText = null;
  let tabId = null;
  // Tracks whether the current tabId was established by a sticky-selection
  // handoff. When true, clearing the selection also releases the tab identity;
  // when false the tab came from a media/page/notch handoff and survives a
  // later selection-chip clear, so getRunSourceTabId keeps following it.
  let selectionOwnsTabId = false;
  let panelTabId = null; // Owning tab for this side panel (set from message sender)
  // Bounded set of recent panel action ids. A retried or queued delivery can
  // repeat an action that already ran, and one scalar id forgot A once B came.
  const processedPanelActions = new PanelActionTracker();
  let isResponseInFlight = false;
  let submissionInFlight = false;
  let setupGuide = null;
  const submittedDrafts = new Map();
  let conversationControls = null;
  // Terminal Act outcome facts from the latest page_task_progress event, used by
  // the composer's recovery row so a generic Retry never blindly replays an Act
  // run that ended with an unverified/in-flight mutation. Resets each new run.
  let lastActOutcome = null;
  // The same facts keyed by run id, so a delayed recovery row for an older
  // response can never be attributed to a newer run's outcome.
  const actOutcomesByRunId = new Map();
  // Value-free compiled procedures keyed by the finished run that produced
  // them. They live in this panel session only and feed the save dialog.
  const proceduresByRunId = new Map();
  // Tool names each recent run actually used, for the save-as-skill permission
  // preview. Bounded to the latest runs and tool names; names only, no results.
  const toolsUsedByRun = new Map();
  const MAX_TRACKED_RUN_TOOLS = 20;
  const MAX_TOOLS_PER_RUN = 20;
  function recordToolUsed(runId, toolName) {
    const id = String(runId || '').trim();
    const name = String(toolName || '').trim();
    if (!id || !name) return;
    const used = toolsUsedByRun.get(id) || new Set();
    if (used.size < MAX_TOOLS_PER_RUN) used.add(name.slice(0, 80));
    toolsUsedByRun.set(id, used);
    while (toolsUsedByRun.size > MAX_TRACKED_RUN_TOOLS) {
      toolsUsedByRun.delete(toolsUsedByRun.keys().next().value);
    }
  }
  let progressiveAnswerTurn = null;
  let progressiveAnswerSeen = false;
  const inputArea = document.getElementById('input-area');
  let currentAttachmentPreviewUrl = null;
  const contextTray = document.getElementById('context-tray');
  const quickActionsRow = document.getElementById('quick-actions-row');
  const streamState = new StreamStateManager();
  streamState.setChatAreaRef(chatArea);
  function hasLiveStreamingRun() {
    return (
      Boolean(streamState.getRunId()) && Boolean(streamState.getCurrentStreamingContentElement())
    );
  }

  function isResponseBusy() {
    return isResponseInFlight || hasLiveStreamingRun();
  }

  // The guard is token-scoped so a late `finally` from an older run can never
  // release a newer run's claim. `0` means no run holds the guard.
  let responseRunToken = 0;
  let activeResponseRunToken = 0;

  function beginResponseRun() {
    if (isResponseBusy()) return 0;

    // A run id without a streaming bubble is already stranded: no terminal
    // event can target it, so clear it and its reconnect pointer before
    // claiming. A stranded bubble is handled by settleStrandedRun() instead.
    if (streamState.getRunId()) {
      console.warn('Chat: clearing stranded run state before starting a new run', {
        strandedRunId: streamState.getRunId(),
        sourceTabId: streamState.getSourceTabId(),
      });
      streamState.clearStreamingElements();
      streamState.clearStreamedText();
      streamState.setActiveToolCall(null);
      streamState.setRunId(null);
      streamState.setSourceTabId(null);
      void clearActiveRun();
    }

    activeResponseRunToken = ++responseRunToken;
    isResponseInFlight = true;
    lastActOutcome = null;
    progressiveAnswerTurn = null;
    progressiveAnswerSeen = false;
    return activeResponseRunToken;
  }

  /**
   * Release the guard. A token releases only its own claim; omit it to force a
   * release for a run this panel no longer owns (stranded settlement).
   * @param {number|null} [token]
   */
  function endResponseRun(token = null) {
    if (token != null && token !== activeResponseRunToken) return;
    activeResponseRunToken = 0;
    isResponseInFlight = false;
    void conversationControls?.refresh();
  }

  function rejectResponseRun() {
    console.warn('Chat: run start rejected - response already in flight', {
      currentRunId: streamState.getRunId(),
      sourceTabId: streamState.getSourceTabId(),
    });
    loadingManager.showToast('A response is already in progress', 'warning');
  }

  let strandedRunSettlement = null;

  /**
   * Clear a streaming bubble whose run can no longer emit events. A stranded
   * run happens when the worker restarts or a terminal message is lost: the
   * panel keeps its bubble, but the background no longer owns the run. Only a
   * definite "inactive" answer from the background clears local state, and only
   * while the bubble still belongs to the inspected run.
   * @returns {Promise<boolean>} True when stranded state was cleared.
   */
  function settleStrandedRun() {
    if (!strandedRunSettlement) {
      strandedRunSettlement = settleStrandedRunOnce().finally(() => {
        strandedRunSettlement = null;
      });
    }
    return strandedRunSettlement;
  }

  async function settleStrandedRunOnce() {
    const runId = streamState.getRunId();
    if (!runId || !streamState.getCurrentStreamingContentElement()) return false;
    let liveness;
    try {
      liveness = await inspectRunLiveness(runId);
    } catch (_) {
      return false;
    }
    if (liveness.state !== 'inactive') return false;
    // A terminal event or a different run may have settled the bubble while the
    // journal request was in flight; never clear output that is no longer ours.
    if (streamState.getRunId() !== runId) return false;

    console.warn('Chat: clearing stranded run state before starting a new run', {
      strandedRunId: runId,
      sourceTabId: streamState.getSourceTabId(),
    });
    // The run cannot answer a pending approval or clarification anymore, so
    // settle those cards instead of leaving them actionable-looking.
    hermesChat.settleHermesApprovals(chatArea, 'aborted');
    cancelPageActionConfirmations(chatArea);
    const terminalEvent = [...(liveness.journal?.events || [])]
      .reverse()
      .find((entry) => ['complete', 'error', 'aborted'].includes(entry.type));
    if (terminalEvent) {
      finalizeStreamingBubbleForTerminal(terminalEvent);
    } else {
      settleStreamingBubble(interruptedAnswerText('Response interrupted before it finished.'));
    }
    resetRunUi(RUN_STATES.IDLE);
    streamState.clearStreamingElements();
    streamState.clearStreamedText();
    streamState.setActiveToolCall(null);
    clearRunOwnerToken(runId);
    streamState.setRunId(null);
    streamState.setSourceTabId(null);
    progressiveAnswerTurn = null;
    progressiveAnswerSeen = false;
    // The stranded run can no longer emit a terminal event, so its in-process
    // claim is stale too. Force-release it; a late finally from that run is
    // token-scoped and cannot release a newer run.
    endResponseRun();
    return true;
  }

  /**
   * Single owner of the response guard. Every run entry point starts here so
   * begin/end can never drift apart, and a busy guard first checks whether the
   * previous run is actually still alive before warning the user.
   * @param {Function} run
   * @returns {Promise<{started: boolean, value?: *}>}
   */
  async function runWithResponseGuard(run) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = beginResponseRun();
      if (token) {
        try {
          return { started: true, value: await run() };
        } finally {
          endResponseRun(token);
        }
      }
      if (attempt > 0 || !(await settleStrandedRun())) break;
    }
    rejectResponseRun();
    return { started: false };
  }

  function resetRunUi(runState) {
    setEffectiveProfile(null);
    setPageActionsRunActive(false);
    userInput.disabled = false;
    sendButton.disabled = false;
    clearButton.textContent = 'Clear';
    // A pending document consumed into a successful run is spent: follow-ups
    // rely on conversation history. Failed or stopped runs retain it.
    if (runState === RUN_STATES.COMPLETE) {
      composer.finishDocumentSend();
    } else {
      composer.cancelDocumentSend();
    }
    setRunState(inputArea, runState);
    void clearActiveRun();
  }

  function beginRunUi() {
    userInput.disabled = true;
    sendButton.disabled = true;
    clearButton.textContent = 'Stop';
    setRunState(inputArea, RUN_STATES.STREAMING);
  }

  async function watchActiveRun(recovery) {
    const latestRecovery = (await loadActiveRunJournal()) || recovery;
    if (!latestRecovery?.active) throw new Error('This run is no longer active.');
    if (isResponseBusy()) {
      loadingManager.showToast('A response is already in progress.', 'warning');
      throw new Error('A response is already in progress.');
    }
    const runId = String(
      latestRecovery.pointer?.runId || latestRecovery.journal?.runId || ''
    ).trim();
    const ownerToken = String(latestRecovery.ownerToken || '');
    if (!runId || !ownerToken || !setRunOwnerToken(runId, ownerToken)) {
      throw new Error('Run reconnect authorization was not established. Reload Prompt Paul.');
    }
    const { messageDiv, contentElement, uniqueIdString } = chatUI.addMessage('LLM', '');
    streamState.initStreamingElements(messageDiv, contentElement, uniqueIdString);
    streamState.setRunId(runId);
    messageDiv.dataset.runId = runId;
    streamState.setSourceTabId(
      latestRecovery.pointer?.sourceTabId ?? latestRecovery.journal?.sourceTabId ?? null
    );
    messageDiv.answerFollowupIdentity = chatComposer.buildAnswerFollowupIdentity(
      chatComposer.getLastUserRequest(chatArea),
      streamState.getSourceTabId()
    );
    streamState.setNextOrchestratorEventSequence(latestRecovery.journal?.eventSequence || 0);
    setPageActionsRunActive(latestRecovery.journal?.pageActions?.enabled === true);
    beginRunUi();
    // P1-05: replay pending user interactions so controls return after a
    // reconnect. A terminal event observed before a pending interaction means
    // the run already ended; do not render a stale control that can no longer
    // be resolved. Decisions and secret arguments are never restored from the
    // journal.
    let replaySawTerminal = false;
    for (const event of latestRecovery.journal?.events || []) {
      if (['complete', 'error', 'aborted'].includes(event.type)) {
        replaySawTerminal = true;
        continue;
      }
      if (event.type === 'page_task_progress') {
        updatePageTaskProgress(chatArea, { ...event, runId }, runId, {
          onStop: handlePageTaskStop,
          onChangeTask: handlePageTaskChange,
          onResumeMission: (missionRunId) => resumeActCheckpoint({ runId: missionRunId }),
        });
      } else if (event.type === 'page_action_state') {
        updatePageActionActivity(chatArea, { ...event, runId });
      } else if (event.type === 'page_action_warning' || event.type === 'page_action_notice') {
        updatePageActionActivity(chatArea, { ...event, runId, state: event.state || 'notice' });
      } else if (event.type === 'page_action_confirmation' && !replaySawTerminal) {
        renderPageActionConfirmation(
          chatArea,
          event,
          async (confirmationId, approved, approveAll, allowSite = false) => {
            if (!(await refreshRunOwnerToken(runId))) {
              throw new Error(
                'Run reconnect authorization was not established. Reload Prompt Paul.'
              );
            }
            const response = await chrome.runtime.sendMessage({
              action: 'pageActionDecision',
              runId,
              confirmationId,
              approved,
              approveAll,
              allowSite,
              ...getRunAuth(runId, streamState.getSourceTabId()),
            });
            if (!response?.success) {
              const error = new Error(response?.error || 'Approval was not accepted.');
              error.expired = response?.expired === true;
              throw error;
            }
            return response;
          },
          () => abortRun(runId)
        );
      } else if (event.type === 'page_action_decision') {
        resolvePageActionConfirmation(chatArea, event);
        updatePageActionActivity(chatArea, {
          ...event,
          runId: event.runId || '',
          action: event.action || 'page action',
          state: event.timedOut ? 'no answer' : event.approved ? 'approved' : 'declined',
        });
      } else if (!replaySawTerminal) {
        // Replay pending interactions through the same renderer used for live
        // events. The owner token is re-established from the run auth, never
        // persisted in the journal.
        if (
          event.type === 'page_user_input_request' ||
          event.type === 'page_manual_intervention_request'
        ) {
          event.ownerToken = getRunAuth(runId).ownerToken;
          handlePageUserInputRequest(
            chatArea,
            event,
            runId,
            streamState.getSourceTabId(),
            async () => {
              await refreshRunOwnerToken(runId);
              return getRunAuth(runId, streamState.getSourceTabId());
            }
          );
        } else if (event.type === 'hermes_approval_required') {
          hermesChat.renderHermesApproval(
            chatArea,
            event,
            async (choice) => {
              if (!(await refreshRunOwnerToken(runId))) {
                throw new Error(
                  'Run reconnect authorization was not established. Reload Prompt Paul.'
                );
              }
              const response = await chrome.runtime.sendMessage({
                action: 'hermesApprovalDecision',
                runId,
                approvalId: event.approvalId,
                choice,
                ...getRunAuth(runId, streamState.getSourceTabId()),
              });
              if (!response?.success)
                throw new Error(response?.error || 'This Hermes approval is no longer active.');
              return response;
            },
            () => abortRun(runId)
          );
        }
      }
    }
  }

  function restoreTerminalRun(recovery) {
    const event = [...(recovery?.journal?.events || [])]
      .reverse()
      .find((entry) => ['complete', 'error', 'aborted'].includes(entry.type));
    if (!event) return;
    if (event.type === 'complete' && event.content) {
      // Route the recovered answer through the canonical safe final renderer so
      // a truncated journal never shows as complete and grounding sources are
      // preserved alongside any visible partial-notice.
      const body = buildRecoveredBody(event);
      // Journals persist readable text and grounding metadata only; cards are
      // a live terminal projection and are intentionally not recovered.
      const recoveredMessage = chatUI.addMessage('LLM', body);
      chatUI.appendRunTiming(recoveredMessage?.messageDiv, event.timing, event.completion);
      // History carries the model's answer, not the presentation appended for
      // display (truncation notice, sources), so later turns do not read it back.
      const answer = resolveAssistantHistoryContent(event);
      if (answer.trim()) streamState.addMessageToHistory({ role: 'assistant', content: answer });
    } else if (event.type === 'aborted') {
      chatUI.addMessage('System', 'Response stopped');
    } else {
      chatUI.addMessage('System', `❌ Error: ${event.error || event.message || 'The run failed.'}`);
    }
    void clearActiveRun();
  }

  async function resumeActCheckpoint(checkpoint, recoveryCard, options = {}) {
    if (!checkpoint) return;
    await runWithResponseGuard(async () => {
      let pendingBubble = null;
      try {
        if (composer.getActCorrection()) composer.clearActCorrection();
        const instruction = String(checkpoint.instruction || '').trim();
        if (instruction) {
          // A redacted mission resumes with the generic continuation; its
          // original detail is gone and is never reconstructed.
          const resumeInstruction = resolveResumeInstruction(instruction);
          chatUI.addMessage(
            'User',
            formatUserMessageForDisplay(resumeInstruction),
            chatComposer.buildUserRequestIdentity(resumeInstruction)
          );
          streamState.addMessageToHistory({ role: 'user', content: resumeInstruction });
        }
        const { messageDiv, contentElement, uniqueIdString } = chatUI.addMessage('LLM', '');
        pendingBubble = messageDiv;
        streamState.initStreamingElements(messageDiv, contentElement, uniqueIdString);
        beginRunUi();
        const resumed = await resumeActRun(checkpoint, options);
        streamState.setRunId(resumed.runId);
        messageDiv.dataset.runId = resumed.runId;
        streamState.setSourceTabId(resumed.sourceTabId);
        setPageActionsRunActive(true);
        recoveryCard?.remove();
        await executeRun(resumed.runId, []);
        // The background cleared this mission's checkpoint on resume.
        // Re-render the remaining saved missions so none linger or vanish.
        try {
          await refreshActMissionCards(chatArea, resumeActCheckpoint);
        } catch (_) {
          // The resumed run is already started; remaining mission cards
          // refresh again on the next panel restore.
        }
      } catch (error) {
        if (error?.destinationChoice && !options.confirmedSourceTabId) {
          // The saved page is gone or changed. Never guess: drop the empty
          // answer bubble and let the user choose the destination. The run
          // never started, so restore the idle UI instead of leaving the
          // composer disabled (this path does not reach handleRunFailure).
          pendingBubble?.remove();
          resetRunUi(RUN_STATES.IDLE);
          renderDestinationChoice(
            chatArea,
            error.destinationChoice,
            (tabId) =>
              resumeActCheckpoint(checkpoint, recoveryCard, { confirmedSourceTabId: tabId }),
            () => {}
          );
          return;
        }
        handleRunFailure(error, 'resumeActCheckpoint');
        throw error;
      }
    });
  }

  async function makeActCorrectionCall(correction, text) {
    const instruction = String(text || '').trim();
    const outcome = await runWithResponseGuard(async () => {
      try {
        if (!instruction) return false;
        beginRunUi();
        // Start the successor before adding its user turn. A rejected entry
        // (missing page, changed origin, missing checkpoint) leaves the
        // transcript clean so an explicit retry does not duplicate messages.
        const resumed = await resumeActCorrection({
          checkpointRunId: correction.runId,
          instruction,
        });
        chatUI.addMessage(
          'User',
          formatUserMessageForDisplay(instruction),
          chatComposer.buildUserRequestIdentity(instruction)
        );
        streamState.addMessageToHistory({ role: 'user', content: instruction });
        const { messageDiv, contentElement, uniqueIdString } = chatUI.addMessage('LLM', '');
        streamState.initStreamingElements(messageDiv, contentElement, uniqueIdString);
        streamState.setRunId(resumed.runId);
        messageDiv.dataset.runId = resumed.runId;
        streamState.setSourceTabId(resumed.sourceTabId);
        setPageActionsRunActive(true);
        await executeRun(resumed.runId, []);
        return true;
      } catch (error) {
        handleRunFailure(error, 'makeActCorrectionCall');
        return false;
      }
    });
    return outcome.started ? outcome.value === true : false;
  }

  // Gated Retry recovery for an Act run that ended with an unverified/in-flight
  // mutation. Reuses the existing checkpoint/Resume path (which clears stale
  // page state and forces page_get_state). NEVER blindly replays the mutation.
  // Bound to the exact mission the Re-inspect control was rendered for (its
  // run id is threaded through the captured Act outcome): when that identity
  // cannot be established, pause with an explicit message instead of silently
  // substituting the latest checkpoint, which may be a different task/page.
  async function onActFreshInspection(selectedOutcome) {
    let checkpoint;
    try {
      checkpoint = await loadSelectedActCheckpoint(selectedOutcome);
    } catch (error) {
      loadingManager.showToast(
        error?.message || 'This Act task could not be identified.',
        'warning'
      );
      return;
    }
    await resumeActCheckpoint(checkpoint, null);
  }

  // Shared failure cleanup for both run entry points.
  function handleRunFailure(error, source, draft = null) {
    console.error(`${source} Error:`, error);
    chatUI.clearProgressiveAnswer(streamState.getCurrentStreamingMessageDiv());
    chatUI.addMessage('System', 'Error: ' + friendlyRuntimeErrorMessage(error));
    resetRunUi(RUN_STATES.ERROR);
    if (draft) restoreDraftRecord(draft);
    userInput.focus();
    streamState.clearStreamingElements();
    streamState.clearStreamedText();
    streamState.appendStreamedText('');
    streamState.setActiveToolCall(null);
    streamState.setRunId(null);
    streamState.setSourceTabId(null);
  }

  // The composer is fixed over the transcript, so #chat-area reserves its
  // height as bottom padding. Track the last applied value: the reserved space
  // must follow every composer height change (quick-action row, context tray,
  // attachment strip, expanded input) or the end of an answer stays hidden
  // behind the composer with no scroll range left to reveal it.
  let appliedChatAreaReservedHeight = -1;

  function syncChatAreaHeight() {
    if (!inputArea) return;
    const height = inputArea.offsetHeight;
    if (height === appliedChatAreaReservedHeight) return;
    appliedChatAreaReservedHeight = height;
    document.documentElement.style.setProperty('--chat-input-area-height', `${height}px`);
  }

  function revokeAttachmentPreviewUrl() {
    if (currentAttachmentPreviewUrl && currentAttachmentPreviewUrl.startsWith('blob:')) {
      URL.revokeObjectURL(currentAttachmentPreviewUrl);
    }
    currentAttachmentPreviewUrl = null;
  }

  function clearCurrentMediaData() {
    streamState.clearMediaData();
    chatUI.clearAttachmentPreview();
    revokeAttachmentPreviewUrl();
    syncChatAreaHeight();
  }

  function releaseDraftPreviewUrl(draft) {
    const previewUrl = draft?.mediaData?.previewUrl;
    if (!previewUrl || !String(previewUrl).startsWith('blob:')) return;
    if (currentAttachmentPreviewUrl === previewUrl) currentAttachmentPreviewUrl = null;
    try {
      URL.revokeObjectURL(previewUrl);
    } catch (_) {
      // The URL is already released.
    }
  }

  function restoreDraftRecord(draft) {
    if (!draft) return null;
    const plan = planDraftRestoration({
      draft,
      currentInputValue: userInput?.value || '',
      currentMedia: streamState.getMediaData(),
      currentDocument: composer?.getPendingDocument?.() || null,
    });
    if (plan.restoreInput) {
      userInput.value = draft.text;
      userInput.dispatchEvent(new Event('input', { bubbles: true }));
    }
    if (plan.restoreMedia) setCurrentMediaData(draft.mediaData);
    if (plan.restoreDocument) composer?.setPendingDocument?.(draft.document);
    syncChatAreaHeight();
    return plan;
  }

  function commitSubmittedDraft(runId, draft) {
    if (!draft) return;
    const entry = { ...draft, runId };
    if (draft.text && shouldClearSubmittedInput(userInput?.value || '', draft.text)) {
      userInput.value = '';
      userInput.dispatchEvent(new Event('input', { bubbles: true }));
    }
    if (draft.mediaData && streamState.getMediaData() === draft.mediaData) {
      // Keep the object URL alive until the run settles so a failure can
      // restore the exact attachment without a broken preview.
      streamState.clearMediaData();
      chatUI.clearAttachmentPreview();
      syncChatAreaHeight();
    }
    if (draft.document && composer?.getPendingDocument?.() === draft.document) {
      composer.beginDocumentSend();
    }
    if (runId) {
      submittedDrafts.set(runId, entry);
      while (submittedDrafts.size > 8) {
        submittedDrafts.delete(submittedDrafts.keys().next().value);
      }
    }
  }

  function finalizeSubmittedDraft(runId, outcome) {
    const draft = submittedDrafts.get(runId);
    if (!draft) return;
    submittedDrafts.delete(runId);
    if (outcome === 'error') {
      const plan = restoreDraftRecord(draft);
      if (!plan?.restoreMedia) releaseDraftPreviewUrl(draft);
      return;
    }
    releaseDraftPreviewUrl(draft);
  }

  function handleAttachmentRemove() {
    clearCurrentMediaData();
    loadingManager.showToast('Pasted image attachment removed', 'info');
  }

  function setCurrentMediaData(data) {
    composer?.clearAnswerFollowup?.();
    if (!data?.previewUrl || data.previewUrl !== currentAttachmentPreviewUrl) {
      revokeAttachmentPreviewUrl();
    }
    streamState.setMediaData(data);
    currentAttachmentPreviewUrl = data?.previewUrl || null;

    if (data && data.source === 'clipboard') {
      chatUI.setAttachmentPreview(data, handleAttachmentRemove);
    } else {
      chatUI.clearAttachmentPreview();
    }

    syncChatAreaHeight();
  }

  async function handleUserInputPaste(event) {
    const clipboardData = event.clipboardData;
    if (!clipboardData || userInput.disabled) return;

    const items = Array.from(clipboardData.items || []);
    const imageItem = items.find((item) => item.kind === 'file' && item.type.startsWith('image/'));
    const imageFile =
      imageItem?.getAsFile?.() ||
      Array.from(clipboardData.files || []).find((file) => file.type.startsWith('image/'));

    if (!imageFile) return;

    event.preventDefault();

    try {
      const mediaModule = await getChatMedia();
      const fileData = await mediaModule.readBlobAsBase64(imageFile, 'pasted-image');
      const fileName =
        imageFile.name && imageFile.name.trim() ? imageFile.name.trim() : 'Pasted image';
      const previewUrl = URL.createObjectURL(imageFile);

      setCurrentMediaData({
        type: MediaType.IMAGE,
        mimeType: fileData.mimeType || imageFile.type || 'image/png',
        base64: fileData.base64,
        name: fileName,
        previewUrl,
        source: 'clipboard',
      });

      loadingManager.showToast('Pasted image attached', 'success');
    } catch (error) {
      console.error('Chat: Failed to process pasted image:', error);
      clearCurrentMediaData();
      chatUI.addMessage('System', `❌ Failed to attach pasted image: ${error.message}`);
    }
  }

  syncChatAreaHeight();
  window.addEventListener('resize', syncChatAreaHeight);
  // The composer grows and shrinks without a window resize (composer.refresh(),
  // site actions, attachments, expanded input), so observe it directly.
  if (typeof ResizeObserver === 'function' && inputArea) {
    new ResizeObserver(() => syncChatAreaHeight()).observe(inputArea);
  }

  const inputExpandToggle = document.getElementById('input-expand-toggle');
  const inputExpandIcon = inputExpandToggle?.querySelector('.material-symbols-outlined');
  if (inputExpandToggle && inputArea && userInput) {
    const setInputExpanded = (expanded) => {
      inputArea.classList.toggle('input-area-expanded', expanded);
      inputExpandToggle.setAttribute('aria-expanded', String(expanded));
      inputExpandToggle.title = expanded ? 'Collapse prompt input' : 'Expand prompt input';
      inputExpandToggle.setAttribute(
        'aria-label',
        expanded ? 'Collapse prompt input' : 'Expand prompt input'
      );
      if (inputExpandIcon) {
        inputExpandIcon.textContent = expanded ? 'close_fullscreen' : 'open_in_full';
      }
      syncChatAreaHeight();
    };

    inputExpandToggle.addEventListener('click', () => {
      const expanded = !inputArea.classList.contains('input-area-expanded');
      setInputExpanded(expanded);
      userInput.focus();
    });
  }

  /**
   * Stops the current API request by aborting the orchestrator run.
   */
  async function stopApiRequest() {
    setRunState(inputArea, RUN_STATES.STOPPING);
    if (streamState.getRunId()) {
      await abortRun(streamState.getRunId());
    }
  }

  function isCurrentProgressRun(targetRunId) {
    return Boolean(targetRunId) && streamState.getRunId() === targetRunId;
  }

  function handlePageTaskStop(targetRunId) {
    if (!isCurrentProgressRun(targetRunId)) return;
    void stopApiRequest();
  }

  async function handlePageTaskChange(targetRunId) {
    if (!isCurrentProgressRun(targetRunId)) return;
    const response = await pauseActRunForChange(targetRunId);
    if (!response?.success) {
      loadingManager.showToast(response?.error || 'Could not pause this Act task.', 'warning');
      return;
    }
    const instruction =
      response.instruction || chatComposer.getLastUserPrompt(chatArea) || 'Continue the Act task.';
    composer.prefillActCorrection({ instruction, runId: targetRunId });
  }

  function getRunSourceTabId() {
    return tabId || panelTabId || null;
  }

  // Removes the loaded page context: clears state, hides the tray item, and
  // removes the expandable content message from the chat DOM. Site
  // suggestions are page-scoped, so they leave the composer row on detach.
  function detachPageContext(silent = false) {
    removePageContextHistory();
    lastLoadedPageContext = null;
    composer?.setSiteActions?.([]);
    document.querySelectorAll('.loaded-content-container').forEach((container) => {
      container.remove();
    });
    composer.setPageContext(null);
    syncChatAreaHeight();
    if (!silent) loadingManager.showToast('Page content detached', 'info');
  }

  // Reuses the existing current-page loading mechanism (the same backdrop the
  // sidebar Load-page button uses) to attach bounded page content to the tray.
  async function loadCurrentPageContext(loadingToast = null) {
    const response = await new Promise((resolve, reject) => {
      chrome.runtime.sendMessage({ action: 'getLoadContent' }, (res) => {
        if (chrome.runtime.lastError) {
          reject(new Error(friendlyRuntimeErrorMessage(chrome.runtime.lastError.message)));
        } else {
          resolve(res);
        }
      });
    });
    if (!response || response.action !== 'loadContentResponse') {
      throw new Error('Unexpected response from background script');
    }
    if (response.isPdf) {
      await loadPdfContent(response, loadingToast);
      return;
    }
    if (loadingToast) loadingManager.hideToast(loadingToast);
    if (!response.success || !response.content) {
      throw new Error(response.error || 'Content not available');
    }
    applyLoadedPageContent(response);
  }

  // Starter: load bounded current-page context, attach it, then summarize
  // through the canonical page-preset flow (one click after opening the panel).
  async function runStarterPageSummary() {
    const toast = loadingManager.showToast('Loading page content…', 'info');
    try {
      await loadCurrentPageContext(toast);
      await executePagePresetMode('summary');
    } catch (error) {
      if (toast) loadingManager.hideToast(toast);
      loadingManager.showToast(friendlyRuntimeErrorMessage(error), 'error');
    }
  }

  // Starter: attach bounded current-page context and focus the composer so
  // the user can ask about the page without sending anything automatically.
  async function runStarterAskPage() {
    const toast = loadingManager.showToast('Loading page content…', 'info');
    try {
      await loadCurrentPageContext(toast);
      userInput.focus();
    } catch (error) {
      if (toast) loadingManager.hideToast(toast);
      loadingManager.showToast(friendlyRuntimeErrorMessage(error), 'error');
    }
  }

  // Starts no run: toggles the sticky session Act permission and focuses the
  // composer so the user can type an Act task. The permission stays visible in
  // the composer context while idle via composer.setActEnabled.
  async function toggleActStarter() {
    let enabled;
    try {
      enabled = await isPageActionsEnabled();
      const warning = await setPageActionsEnabled(!enabled);
      composer.setActEnabled(!enabled);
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
    if (!enabled) userInput.focus();
  }

  // Composer recovery: Continue always builds on the previous response;
  // other quick actions reuse the sticky-selection prompt path.
  async function sendComposerPrompt(instruction, actionLabel) {
    // Retry of an earlier response carries its originating structured
    // request/context identity (attachments, selection, page content). Replay
    // that exact request instead of rebuilding from the (possibly changed)
    // current context.
    if (instruction && typeof instruction === 'object' && instruction.request) {
      const replay = instruction.request;
      if (replay && replay.promptRequest && replay.mediaData) {
        await makeApiCallWithMedia(replay.promptRequest, replay.mediaData, 'auto');
      } else {
        await makeApiCall(replay, 'auto');
      }
      return;
    }
    if (actionLabel === 'continue' && hasConversation()) {
      await makeApiCall({ instruction, context: { type: 'previous_response' } }, 'auto');
      return;
    }
    await runSelectedTextPrompt(instruction, 'auto', actionLabel);
  }

  async function runAnswerCards(kind) {
    const label = kind === 'comparison' ? 'Compare cards' : 'Summary cards';
    const instruction =
      kind === 'comparison'
        ? 'Compare the main options, entities, or approaches in the attached material.'
        : 'Summarize the attached material with its key findings.';
    let promptRequest;
    let sourceTabIdOverride;
    const selected = getSelectedText();
    const pendingDocument = composer.getPendingDocument();
    if (selected) {
      promptRequest = { instruction, context: { type: 'selected_text', text: selected } };
    } else if (pendingDocument) {
      promptRequest = chatComposer.buildDocumentPromptRequest(instruction, pendingDocument);
      composer.beginDocumentSend();
    } else if (lastLoadedPageRequest) {
      promptRequest = buildPageScopedRequest(instruction);
      sourceTabIdOverride = lastLoadedPageRequest.sourceTabId;
    } else {
      loadingManager.showToast(
        `Attach page, selected text, or a document to ${label.toLowerCase()}.`,
        'warning'
      );
      return;
    }
    activateSelectedTextActionView();
    await makeApiCall(
      { ...promptRequest, answerFormat: 'cards' },
      'auto',
      null,
      sourceTabIdOverride
    );
  }

  // Composer-led UI: context tray, quick actions, inline recovery. All new
  // composer logic lives in ChatComposer.js; chat.js only supplies handlers.
  const composer = chatComposer.initComposer({
    container: inputArea,
    tray: contextTray,
    row: quickActionsRow,
    chatArea: document.getElementById('chat-area'),
    inputField: userInput,
    overflowMenu: document.getElementById('quick-actions-menu'),
    handlers: {
      onStop: () => stopApiRequest(),
      onCancelActCorrection: () => composer.clearActCorrection(),
      onAnalyze: () => executePagePresetMode(lastUsedPreset),
      onMode: (modeKey) => executeSelectedTextMode(modeKey),
      onPrompt: (instruction, actionLabel) => {
        composer.clearAnswerFollowup();
        return sendComposerPrompt(instruction, actionLabel);
      },
      onAnswerCards: (kind) => void runAnswerCards(kind),
      getRunActOutcome: (runId) => {
        const id = String(runId || '').trim();
        return id ? (actOutcomesByRunId.get(id) ?? null) : lastActOutcome;
      },
      onActFreshInspection: (actOutcome) => onActFreshInspection(actOutcome),
      onPageSummary: () => void runStarterPageSummary(),
      onAskPage: () => void runStarterAskPage(),
      onActPage: () => void toggleActStarter(),
      onEdit: (instruction, request) => {
        composer.clearAnswerFollowup();
        // Edit replays the ORIGINAL request context: restore the originating
        // selection/attachment context into the composer tray alongside the
        // prompt text so the user edits the same request that produced it.
        if (request && request.context && request.context.type === 'selected_text') {
          applySelectedTextContext(request.context.text);
        }
        if (
          request &&
          request.context &&
          request.context.type === 'document' &&
          !composer.getPendingDocument()
        ) {
          // Re-attach the original document identity (memory only) unless a
          // document is already pending, which would force a replace choice.
          composer.setPendingDocument({
            name: request.context.metadata?.name || 'document',
            text: String(request.context.text || ''),
            truncated: false,
          });
        }
        userInput.value = instruction || '';
        userInput.dispatchEvent(new Event('input'));
        userInput.focus();
      },
      onDetachPage: () => detachPageContext(),
      onPinContext: () => pinAttachedContext(),
      onSaveSkill: (instruction, request, runId) => {
        const sourceRequest = request?.promptRequest || request;
        const fullInstruction =
          typeof sourceRequest?.instruction === 'string' ? sourceRequest.instruction : instruction;
        openSaveWorkflowSkillDialog({ instruction: fullInstruction, runId });
      },
    },
  });

  setupGuide = initChatSetupGuide({
    container: document.getElementById('setup-guide'),
    toggleButton: document.getElementById('setup-guide-toggle'),
    onSuggestion: (suggestion) => {
      if (suggestion.id === 'page-summarize') return runStarterPageSummary();
      if (suggestion.id === 'ask-page') return runStarterAskPage();
      if (suggestion.id === 'act-page') return toggleActStarter();
    },
  });

  // Surface the sticky session Act permission beside the composer while idle,
  // and keep it in sync with the sidebar Act toggle and the starter action.
  isPageActionsEnabled().then((enabled) => composer.setActEnabled(enabled));
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'session' && changes.pageActionsEnabled) {
      const enabled = Boolean(changes.pageActionsEnabled.newValue);
      composer.setActEnabled(enabled);
      if (!enabled && composer.getActCorrection()) {
        composer.clearActCorrection({ clearInput: false });
      }
    }
  });

  /**
   * Retrieves the API configuration from Chrome storage.
   * @returns {Promise<Object>} The selected profile configuration.
   * @throws {Error} If configuration is incomplete or cannot be read.
   */
  /**
   * Attaches click event listeners to copy icons for copying message content.
   * @param {string} rawMessage - The raw text message to copy.
   * @param {HTMLElement} contentElement - The element containing the formatted content.
   * @param {HTMLElement} copyIconElement - The copy icon element for plain text.
   * @param {HTMLElement} copyFormattedIconElement - The copy icon element for formatted text.
   */

  function applySetSelectedTextAction(request) {
    if (!processedPanelActions.accept(request.actionId)) {
      return false;
    }

    selectedText = request.selectedText || '';
    tabId = request.tabId;
    selectionOwnsTabId = true;
    refreshSelectedTextActionState();

    // Deep-link instruction: run it immediately against the attached context.
    if (request.textPrompt && request.textPrompt.trim()) {
      const instruction = request.textPrompt.trim();
      const text = getSelectedText();
      if (text) {
        void runSelectedTextPrompt(instruction, 'auto', 'deep link');
      } else {
        void makeApiCall({ instruction, context: { type: 'previous_response' } }, 'auto');
      }
    }

    // Handle media data from context menu
    if (request.mediaData) {
      setCurrentMediaData(request.mediaData);

      // Show chat area with media preview
      chatMainArea.classList.remove('hidden');
      oneoffInstructionArea.classList.add('hidden');

      if (streamState.getMediaData().error) {
        chatUI.addMessage(
          'System',
          `❌ Error loading ${streamState.getMediaData().type}: ${streamState.getMediaData().error}`
        );
      } else if (streamState.getMediaData().base64) {
        chatUI.addMediaPreview(streamState.getMediaData());
      }
    } else if (request.fromStartChat) {
      chatMainArea.classList.remove('hidden');
      oneoffInstructionArea.classList.add('hidden');
      streamState.startNewConversation();
      clearCurrentMediaData();
    } else {
      selectedTextDiv.textContent = selectedText;
      chatMainArea.classList.add('hidden');
      oneoffInstructionArea.classList.remove('hidden');
    }

    return true;
  }

  function applySetMediaForAnalysisAction(request) {
    if (!processedPanelActions.accept(request.actionId)) {
      console.log('Chat: Ignoring duplicate setMediaForAnalysis actionId:', request.actionId);
      return false;
    }

    const mediaData = request.mediaData || {};
    tabId = request.tabId;
    selectionOwnsTabId = false;

    chatMainArea.classList.remove('hidden');
    oneoffInstructionArea.classList.add('hidden');

    if (mediaData.loading) {
      chatUI.addMessage('System', `Loading ${mediaData.type} for analysis...`);
    } else if (mediaData.error) {
      chatUI.addMessage('System', `Error loading ${mediaData.type}: ${mediaData.error}`);
    } else if (mediaData.base64 || mediaData.textPrompt || mediaData.promptRequest) {
      if (mediaData.base64) {
        setCurrentMediaData(mediaData);
        chatUI.addMediaPreview(streamState.getMediaData());
      }

      let analysisPrompt;
      if (mediaData.actionType === 'custom' && mediaData.instructionId) {
        chrome.storage.local.get(['instructions'], (result) => {
          const instructions = result.instructions || [];
          const instruction = instructions.find((i) => i.id === mediaData.instructionId);
          let instructionToolChoice = 'auto';
          let promptRequest = mediaData.promptRequest;
          if (instruction) {
            analysisPrompt = mediaData.textPrompt || instruction.content;
            instructionToolChoice = normalizeToolChoice(instruction.tool_choice);
            promptRequest = promptRequest
              ? { ...promptRequest, instruction: instruction.content }
              : { instruction: analysisPrompt, context: { type: 'media' } };
            chatUI.addMessage('System', `Using custom instruction: "${instruction.name}"`);
          } else {
            analysisPrompt =
              mediaData.textPrompt || getMediaAnalysisPrompt('default', streamState.getMediaData());
            promptRequest = promptRequest || {
              instruction: analysisPrompt,
              context: { type: 'media' },
            };
          }

          if (streamState.getMediaData()) {
            makeApiCallWithMedia(promptRequest, streamState.getMediaData(), instructionToolChoice);
          } else {
            makeApiCall(promptRequest, instructionToolChoice);
          }
        });
        return true;
      } else if (mediaData.actionType === 'summarize') {
        analysisPrompt =
          mediaData.textPrompt || getMediaAnalysisPrompt('summarize', streamState.getMediaData());
        chatUI.addMessage('System', `Summarizing...`);
      } else if (mediaData.actionType === 'explain') {
        analysisPrompt =
          mediaData.textPrompt || getMediaAnalysisPrompt('explain', streamState.getMediaData());
        chatUI.addMessage('System', `Explaining...`);
      } else {
        analysisPrompt =
          mediaData.textPrompt || getMediaAnalysisPrompt('default', streamState.getMediaData());
        chatUI.addMessage('System', `Analyzing...`);
      }

      const promptRequest = mediaData.promptRequest || {
        instruction: analysisPrompt,
        context: { type: 'media' },
      };
      if (streamState.getMediaData()) {
        makeApiCallWithMedia(promptRequest, streamState.getMediaData());
      } else {
        makeApiCall(promptRequest);
      }
    }

    return true;
  }

  function applyNotchOpenActions(request) {
    if (!processedPanelActions.accept(request.actionId)) return false;

    tabId = request.tabId;
    selectionOwnsTabId = false;
    chatMainArea.classList.remove('hidden');
    oneoffInstructionArea.classList.add('hidden');
    const actionMenu = document.getElementById('quick-actions-more');
    if (actionMenu && actionMenu.getAttribute('aria-expanded') !== 'true') actionMenu.click();
    return true;
  }

  function applyNotchInstructionAction(request) {
    if (!processedPanelActions.accept(request.actionId)) return false;

    const textPrompt = String(request.textPrompt || '')
      .trim()
      .slice(0, 20_000);
    if (!textPrompt) {
      loadingManager.showToast('An instruction is required.', 'warning');
      return false;
    }

    tabId = request.tabId;
    selectionOwnsTabId = false;
    const selected = String(request.selectedText || '')
      .trim()
      .slice(0, 20_000);
    const pageData = request.pageData || {};
    if (request.includePageContext === true) {
      if (pageData.isPdf && pageData.pdfUrl) {
        void (async () => {
          if (request.act === true) await setPageActionsEnabled(true, loadingManager);
          await loadPdfContent(pageData, null, textPrompt);
        })();
        return true;
      }
      if (!pageData.success || !pageData.content) {
        loadingManager.showToast('No page content was available for dictation.', 'error');
        return false;
      }
      const metadata = {
        title: pageData.title,
        siteName: pageData.siteName,
        byline: pageData.byline,
        url: pageData.url,
        type: pageData.type,
      };
      void (async () => {
        if (request.act === true) await setPageActionsEnabled(true, loadingManager);
        await makeApiCall(
          {
            instruction: textPrompt,
            context: {
              type: 'page_content',
              text: String(pageData.content).slice(0, 200_000),
              metadata,
            },
          },
          'auto'
        );
      })();
      return true;
    }
    if (selected && request.act !== true) {
      chatMainArea.classList.remove('hidden');
      oneoffInstructionArea.classList.add('hidden');
      void makeApiCall(
        {
          instruction: textPrompt,
          context: { type: 'selected_text', text: selected },
        },
        'auto'
      );
      return true;
    }

    chatMainArea.classList.remove('hidden');
    oneoffInstructionArea.classList.add('hidden');
    void (async () => {
      if (request.act === true) await setPageActionsEnabled(true, loadingManager);
      userInput.value = textPrompt;
      userInput.dispatchEvent(new Event('input'));
      await sendMessage();
    })().catch((error) => {
      loadingManager.showToast(`Could not send instruction: ${error.message}`, 'error');
    });
    return true;
  }

  function applyNotchPinnedAction(request) {
    if (!processedPanelActions.accept(request.actionId)) return false;

    const instructionId = String(request.instructionId || '').trim();
    if (!instructionId) {
      loadingManager.showToast('Pinned prompt is not available.', 'warning');
      return false;
    }

    tabId = request.tabId;
    const pinnedSelection = String(request.selectedText || '')
      .trim()
      .slice(0, 20_000);
    if (pinnedSelection) {
      selectedText = pinnedSelection;
      refreshSelectedTextActionState();
    }
    selectionOwnsTabId = Boolean(pinnedSelection);
    chatMainArea.classList.remove('hidden');
    oneoffInstructionArea.classList.add('hidden');
    chrome.storage.local.get(['instructions'], (result) => {
      if (chrome.runtime.lastError) {
        loadingManager.showToast('Could not load the pinned prompt.', 'error');
        return;
      }
      const instruction = (result.instructions || []).find(
        (entry) => String(entry?.id || '') === instructionId
      );
      if (!instruction) {
        loadingManager.showToast('Pinned prompt is no longer available.', 'warning');
        return;
      }
      const pageData = request.pageData || {};
      if (!pinnedSelection && !hasConversation() && pageData.success && pageData.content) {
        const metadata = {
          title: pageData.title,
          siteName: pageData.siteName,
          byline: pageData.byline,
          url: pageData.url,
          type: pageData.type,
        };
        trackInstructionUsage(instruction.id, 'notch');
        void makeApiCall(
          {
            instruction: instruction.content,
            context: {
              type: 'page_content',
              text: String(pageData.content).slice(0, 200_000),
              metadata,
            },
          },
          normalizeToolChoice(instruction.tool_choice)
        );
        return;
      }
      void executeSelectedTextInstruction(instruction, 'notch');
    });
    return true;
  }

  function applyNotchSelectionAction(request) {
    if (!processedPanelActions.accept(request.actionId)) return false;

    const text = String(request.selectedText || '')
      .trim()
      .slice(0, 20_000);
    if (!text) {
      loadingManager.showToast('Select text first.', 'warning');
      return false;
    }

    selectedText = text;
    tabId = request.tabId;
    selectionOwnsTabId = true;
    refreshSelectedTextActionState();
    chatMainArea.classList.remove('hidden');
    oneoffInstructionArea.classList.add('hidden');
    void runSelectedTextPrompt(
      buildExplainPrompt('selected text'),
      'auto',
      'explain selected text'
    );
    return true;
  }

  function applyNotchPageAction(request) {
    if (!processedPanelActions.accept(request.actionId)) return false;

    const response = request.pageData || {};
    if (response.isPdf) {
      tabId = request.tabId;
      selectionOwnsTabId = false;
      chatMainArea.classList.remove('hidden');
      oneoffInstructionArea.classList.add('hidden');
      void executePagePresetMode('summary');
      return true;
    }
    if (!response.success || !response.content) {
      loadingManager.showToast(response.error || 'No page content was available.', 'error');
      return false;
    }

    const metadata = {
      title: response.title,
      siteName: response.siteName,
      byline: response.byline,
      url: response.url,
      type: response.type,
    };
    const promptRequest = buildSmartPromptRequest(
      'summary',
      String(response.content).slice(0, 200_000),
      metadata,
      PRESET_MODES
    );
    tabId = request.tabId;
    selectionOwnsTabId = false;
    chatMainArea.classList.remove('hidden');
    oneoffInstructionArea.classList.add('hidden');
    chatUI.addMessage('System', 'Summarizing page…');
    void makeApiCall(promptRequest, 'auto');
    return true;
  }

  function consumePendingPanelAction(pendingAction) {
    const pendingPanelActions = [
      'setSelectedText',
      'setMediaForAnalysis',
      'notchOpenActions',
      'notchInstructionAction',
      'notchPinnedAction',
      'notchSelectionAction',
      'notchPageAction',
    ];
    if (!pendingAction || !pendingPanelActions.includes(pendingAction.action)) {
      return;
    }
    // Drop stale queued actions older than 30 seconds
    if (pendingAction.queuedAt && Date.now() - pendingAction.queuedAt > 30000) {
      console.warn('Chat: Dropping stale queued action:', pendingAction.action);
      if (chrome.storage?.session) {
        chrome.storage.session.remove([PENDING_PANEL_ACTION_KEY]);
      }
      return;
    }
    // Filter: only process pending actions for our panel
    if (pendingAction.tabId && panelTabId && pendingAction.tabId !== panelTabId) {
      console.log('Chat: Ignoring pending action for other panel');
      // Keep the action queued. The panel for the target tab may be opening
      // and will consume it during its own load.
      return;
    }
    let consumed = false;
    if (pendingAction.action === 'setSelectedText') {
      consumed = applySetSelectedTextAction(pendingAction);
    } else if (pendingAction.action === 'setMediaForAnalysis') {
      consumed = applySetMediaForAnalysisAction(pendingAction);
    } else if (pendingAction.action === 'notchOpenActions') {
      consumed = applyNotchOpenActions(pendingAction);
    } else if (pendingAction.action === 'notchInstructionAction') {
      consumed = applyNotchInstructionAction(pendingAction);
    } else if (pendingAction.action === 'notchPinnedAction') {
      consumed = applyNotchPinnedAction(pendingAction);
    } else if (pendingAction.action === 'notchSelectionAction') {
      consumed = applyNotchSelectionAction(pendingAction);
    } else if (pendingAction.action === 'notchPageAction') {
      consumed = applyNotchPageAction(pendingAction);
    }

    if (chrome.storage?.session) {
      chrome.storage.session.remove([PENDING_PANEL_ACTION_KEY]);
    }
    console.log('Chat: Consumed pending panel action:', pendingAction.action, { consumed });
  }

  function consumePendingPanelActionOnLoad() {
    if (!chrome.storage?.session) return;
    chrome.storage.session.get([PENDING_PANEL_ACTION_KEY], (result) => {
      consumePendingPanelAction(result?.[PENDING_PANEL_ACTION_KEY]);
    });
  }
  // Consume queued panel actions whenever written to session storage
  if (chrome.storage?.session) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'session') return;
      const pending = changes[PENDING_PANEL_ACTION_KEY];
      if (!pending?.newValue) return;
      consumePendingPanelAction(pending.newValue);
    });
  }
  function isSkillLoaderTool(toolName) {
    return toolName === 'skill_view';
  }

  function tryParseToolPayload(value) {
    if (value == null || value === '') return {};
    if (typeof value === 'object') return value;

    const normalized = String(value).trim();
    if (!normalized) return {};

    try {
      return JSON.parse(normalized);
    } catch (error) {
      for (let i = normalized.length - 1; i >= 0; i--) {
        const char = normalized[i];
        if (char !== '{' && char !== '[') continue;

        try {
          return JSON.parse(normalized.slice(i));
        } catch {
          // Keep scanning for a recoverable trailing JSON payload.
        }
      }
      throw error;
    }
  }

  /**
   * Apply a terminal event to the visible streaming bubble. Used by the
   * ownership fallback and by stranded-run settlement so both paths render the
   * same bounded terminal output.
   * @param {Object} event
   * @returns {boolean} True when a bubble was finalized.
   */
  function finalizeStreamingBubbleForTerminal(event) {
    const messageDiv = streamState.getCurrentStreamingMessageDiv();
    const contentElement = streamState.getCurrentStreamingContentElement();
    if (!messageDiv || !contentElement) return false;
    if (event.type === 'complete') {
      const body = buildFinalResponseBody(
        event.content,
        streamState.getStreamedText(),
        event.grounding?.sources || [],
        event.completion
      );
      renderMarkdownInto(contentElement, body);
      chatUI.clearProgressiveAnswer(messageDiv);
      // Persist the answer itself, never the appended sources or notice.
      const answer = resolveAssistantHistoryContent(event, streamState.getStreamedText());
      if (answer.trim()) streamState.addMessageToHistory({ role: 'assistant', content: answer });
    } else if (event.type === 'error') {
      chatUI.clearProgressiveAnswer(messageDiv);
      renderMarkdownInto(contentElement, '❌ Error: ' + (event.error || 'unknown error'));
    } else if (event.type === 'aborted') {
      chatUI.clearProgressiveAnswer(messageDiv);
      renderMarkdownInto(contentElement, 'Response stopped');
    } else {
      return false;
    }
    chatUI.moveMessageToEnd(messageDiv);
    return true;
  }

  function settleStreamingBubble(content) {
    const messageDiv = streamState.getCurrentStreamingMessageDiv();
    const contentElement = streamState.getCurrentStreamingContentElement();
    if (!messageDiv || !contentElement) return false;
    if (streamState.getReasoningContentElement()) {
      streamState.finalizeReasoning();
      chatUI.finalizeReasoningPanel(messageDiv, streamState.getReasoningElapsedMs());
      streamState.setReasoningContentElement(null);
    }
    renderMarkdownInto(contentElement, content);
    postProcessRenderedContent(contentElement);
    return chatUI.moveMessageToEnd(messageDiv);
  }

  function interruptedAnswerText(message) {
    if (!progressiveAnswerSeen) return message;
    const contentElement = streamState.getCurrentStreamingContentElement();
    const readable = String(
      streamState.getStreamedText() || contentElement?.textContent || ''
    ).trim();
    return readable ? `${readable}\n\n${message}` : message;
  }

  const sandboxHost = new SandboxHost({
    container: document.getElementById('sandbox-host'),
    window,
    document,
    extensionOrigin: chrome.runtime.getURL(''),
    logger: console,
  });
  if (!sandboxHost.attach()) {
    console.warn('Chat: code sandbox host could not attach');
  }

  chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    // Capture panel's owning tab on first message (establishes identity)
    if (sender.tab?.id && panelTabId === null) {
      panelTabId = sender.tab.id;
      console.log('Chat: Panel registered with tabId:', panelTabId);
    }

    // Helper: check if this message belongs to our panel
    const isPanelAction =
      request.tabId != null && panelTabId != null && request.tabId !== panelTabId;

    if (request.action === 'setSelectedText') {
      // Filter out messages for other panels
      if (isPanelAction) {
        console.log(
          'Chat: Ignoring setSelectedText for other panel',
          request.tabId,
          'vs',
          panelTabId
        );
        if (sendResponse) sendResponse({ success: true, ignored: true });
        return true;
      }
      const consumed = applySetSelectedTextAction(request);
      if (sendResponse) sendResponse({ success: true, ignored: !consumed });
      return true;
    } else if (request.action === 'notchOpenActions') {
      if (isPanelAction) {
        if (sendResponse) sendResponse({ success: true, ignored: true });
        return true;
      }
      const consumed = applyNotchOpenActions(request);
      if (sendResponse) sendResponse({ success: true, ignored: !consumed });
      return true;
    } else if (request.action === 'notchInstructionAction') {
      if (isPanelAction) {
        if (sendResponse) sendResponse({ success: true, ignored: true });
        return true;
      }
      const consumed = applyNotchInstructionAction(request);
      if (sendResponse) sendResponse({ success: true, ignored: !consumed });
      return true;
    } else if (request.action === 'notchPinnedAction') {
      if (isPanelAction) {
        if (sendResponse) sendResponse({ success: true, ignored: true });
        return true;
      }
      const consumed = applyNotchPinnedAction(request);
      if (sendResponse) sendResponse({ success: true, ignored: !consumed });
      return true;
    } else if (request.action === 'notchSelectionAction') {
      if (isPanelAction) {
        if (sendResponse) sendResponse({ success: true, ignored: true });
        return true;
      }
      const consumed = applyNotchSelectionAction(request);
      if (sendResponse) sendResponse({ success: true, ignored: !consumed });
      return true;
    } else if (request.action === 'notchPageAction') {
      if (isPanelAction) {
        if (sendResponse) sendResponse({ success: true, ignored: true });
        return true;
      }
      const consumed = applyNotchPageAction(request);
      if (sendResponse) sendResponse({ success: true, ignored: !consumed });
      return true;
    } else if (request.action === 'setMediaForAnalysis') {
      // Filter out messages for other panels
      if (isPanelAction) {
        console.log(
          'Chat: Ignoring setMediaForAnalysis for other panel',
          request.tabId,
          'vs',
          panelTabId
        );
        if (sendResponse) sendResponse({ success: true, ignored: true });
        return true;
      }

      const consumed = applySetMediaForAnalysisAction(request);
      if (sendResponse) sendResponse({ success: true, ignored: !consumed });
      return true;
    } else if (request.action === SANDBOX_ACTION) {
      sandboxHost.handleRuntimeMessage(request, sender).then((response) => sendResponse(response));
      return true;
    } else if (request.action === 'orchestratorEvent') {
      let { runId, sourceTabId, event } = request;

      const currentRunId = streamState.getRunId();
      const currentSourceTabId = streamState.getSourceTabId();
      const sourceTabsMatch =
        sourceTabId == null || currentSourceTabId == null || sourceTabId === currentSourceTabId;
      const isOwnedEvent = currentRunId && runId === currentRunId && sourceTabsMatch;

      if (!isOwnedEvent) {
        const terminalTypes = ['complete', 'error', 'aborted'];
        // A terminal event may finalize the visible bubble only when it cannot
        // belong to a newer run: either the panel holds no run at all (no id and
        // no start in progress), or the event names the panel's own run but its
        // source-tab metadata did not match. A stale run's terminal must never
        // finalize a live run's bubble or release its response guard.
        const terminalTargetsPanelRun =
          (!currentRunId && !isResponseInFlight) || runId === currentRunId;
        if (
          terminalTypes.includes(event.type) &&
          terminalTargetsPanelRun &&
          finalizeStreamingBubbleForTerminal(event)
        ) {
          console.log('Chat: Finalizing stranded bubble for terminal event', {
            runId,
            eventType: event.type,
            currentRunId,
            sourceTabId,
            currentSourceTabId,
          });
          resetRunUi(RUN_STATES.IDLE);
          streamState.clearStreamingElements();
          streamState.clearStreamedText();
          streamState.setActiveToolCall(null);
          clearRunOwnerToken(runId);
          streamState.setRunId(null);
          streamState.setSourceTabId(null);
          endResponseRun();
          if (sendResponse) sendResponse({ success: true });
          return true;
        }
        if (sendResponse) sendResponse({ success: true, ignored: true });
        return true;
      }

      for (event of streamState.queueOrchestratorEvent(event))
        switch (event.type) {
          case 'reasoning':
            if (streamState.getCurrentStreamingMessageDiv() && event.data) {
              if (!streamState.getReasoningContentElement()) {
                const reasoningEl = chatUI.ensureReasoningPanel(
                  streamState.getCurrentStreamingMessageDiv()
                );
                streamState.setReasoningContentElement(reasoningEl);
              }
              streamState.markReasoningStart();
              streamState.queueRenderReasoning(event.data);
            }
            break;
          case 'content':
            if (streamState.getCurrentStreamingContentElement() && event.data) {
              // First answer token after reasoning: collapse the thinking panel.
              if (streamState.getReasoningContentElement()) {
                streamState.finalizeReasoning();
                chatUI.finalizeReasoningPanel(
                  streamState.getCurrentStreamingMessageDiv(),
                  streamState.getReasoningElapsedMs()
                );
                streamState.setReasoningContentElement(null);
              }
              streamState.queueRenderChunk(event.data);
            }
            break;
          case 'answer_cards': {
            const bubble = streamState.getCurrentStreamingMessageDiv();
            if (!bubble || !Number.isInteger(event.answerTurn)) break;
            if (progressiveAnswerTurn !== null && event.answerTurn < progressiveAnswerTurn) break;
            if (progressiveAnswerTurn === null || event.answerTurn > progressiveAnswerTurn) {
              chatUI.clearProgressiveAnswer(bubble);
              progressiveAnswerTurn = event.answerTurn;
            }
            if (event.invalid === true || !event.answerCards) {
              chatUI.clearProgressiveAnswer(bubble);
              break;
            }
            chatUI.renderProgressiveAnswer(
              bubble,
              event.answerCards,
              event.grounding?.sources || []
            );
            if (bubble.querySelector(':scope > .answer-cards')) progressiveAnswerSeen = true;
            break;
          }
          case 'page_action_confirmation':
            renderPageActionConfirmation(
              chatArea,
              event,
              async (confirmationId, approved, approveAll, allowSite = false) => {
                try {
                  if (!(await refreshRunOwnerToken(runId))) {
                    throw new Error(
                      'Run reconnect authorization was not established. Reload Prompt Paul.'
                    );
                  }
                  const response = await chrome.runtime.sendMessage({
                    action: 'pageActionDecision',
                    runId,
                    confirmationId,
                    approved,
                    approveAll,
                    allowSite,
                    ...getRunAuth(runId, sourceTabId ?? streamState.getSourceTabId()),
                  });
                  if (!response?.success) {
                    const error = new Error(
                      response?.error || 'This page-action approval is no longer active.'
                    );
                    error.expired = response?.expired === true;
                    throw error;
                  }
                  return response;
                } catch (error) {
                  console.warn('Chat: page-action decision failed:', error.message);
                  loadingManager.showToast(
                    error.message || 'Could not send the page-action decision.',
                    'error'
                  );
                  throw error;
                }
              },
              () => abortRun(runId)
            );
            break;

          case 'hermes_approval_required':
            hermesChat.renderHermesApproval(
              chatArea,
              event,
              async (choice) => {
                try {
                  const response = await chrome.runtime.sendMessage({
                    action: 'hermesApprovalDecision',
                    runId,
                    approvalId: event.approvalId,
                    choice,
                    ...getRunAuth(runId, streamState.getSourceTabId()),
                  });
                  if (!response?.success) {
                    throw new Error(response?.error || 'This Hermes approval is no longer active.');
                  }
                  return response;
                } catch (error) {
                  console.warn('Chat: Hermes approval failed:', error.message);
                  loadingManager.showToast(
                    error.message || 'Could not send the Hermes approval.',
                    'error'
                  );
                  throw error;
                }
              },
              () => abortRun(runId)
            );
            break;
          case 'hermes_approval_updated':
            hermesChat.settleHermesApproval(chatArea, event);
            break;
          case 'page_action_decision':
            resolvePageActionConfirmation(chatArea, event);
            // Surface a user decline explicitly in the Act activity log (the
            // follow-up page_task_progress already appends a technical line).
            updatePageActionActivity(chatArea, {
              ...event,
              runId,
              action: event.action || 'page action',
              state: event.timedOut ? 'no answer' : event.approved ? 'approved' : 'declined',
            });
            break;
          case 'page_task_progress':
            updatePageTaskProgress(chatArea, { ...event, runId }, runId, {
              onResumeMission: (missionRunId) => resumeActCheckpoint({ runId: missionRunId }),
              onStop: handlePageTaskStop,
              onChangeTask: handlePageTaskChange,
            });
            if (event.outcome && typeof event.outcome === 'object') {
              // Keep the terminal Act outcome facts available so the composer
              // recovery row can gate Retry when delivery was unverified.
              // Bind the originating run id into the captured outcome so
              // Re-inspect resumes this exact mission, never the latest one.
              const outcomeRunId = String(runId || '').trim() || null;
              lastActOutcome = { ...event.outcome, runId: outcomeRunId };
              if (outcomeRunId) {
                actOutcomesByRunId.set(outcomeRunId, lastActOutcome);
                if (actOutcomesByRunId.size > 8) {
                  actOutcomesByRunId.delete(actOutcomesByRunId.keys().next().value);
                }
              }
            }
            break;
          case 'page_action_state':
            updatePageActionActivity(chatArea, {
              ...event,
              runId,
              message: event.error || event.message,
            });
            break;
          /*
              `❌ Page action failed: ${event.action} ${label}: ${event.error || 'the page did not respond.'}`
          */
          case 'page_action_warning':
            updatePageActionActivity(chatArea, { ...event, runId, state: 'warning' });
            break;
          case 'page_action_notice':
            updatePageActionActivity(chatArea, { ...event, runId, state: 'notice' });
            break;
          case 'page_user_input_request':
          case 'page_manual_intervention_request':
            event.ownerToken = getRunAuth(runId).ownerToken;
            handlePageUserInputRequest(
              chatArea,
              event,
              runId,
              sourceTabId ?? streamState.getSourceTabId(),
              async () => {
                await refreshRunOwnerToken(runId);
                return getRunAuth(runId, sourceTabId ?? streamState.getSourceTabId());
              }
            );
            break;
          case 'continuation_start':
            chatUI.clearProgressiveAnswer(streamState.getCurrentStreamingMessageDiv());
            progressiveAnswerSeen = false;
            streamState.startNewTurn();
            if (streamState.getCurrentStreamingContentElement()) {
              streamState.getCurrentStreamingContentElement().innerHTML = '';
            }
            break;
          case 'tool_start':
            chatUI.clearProgressiveAnswer(streamState.getCurrentStreamingMessageDiv());
            progressiveAnswerSeen = false;
            if (streamState.getReasoningContentElement()) {
              streamState.finalizeReasoning();
              chatUI.finalizeReasoningPanel(
                streamState.getCurrentStreamingMessageDiv(),
                streamState.getReasoningElapsedMs()
              );
            }
            streamState.startNewTurn();
            streamState.setActiveToolCall(event.toolCall);
            if (!isSkillLoaderTool(event.toolCall?.function?.name)) {
              recordToolUsed(runId, event.toolCall?.function?.name);
            }
            if (streamState.getCurrentStreamingContentElement()) {
              if (event.capability === 'skill' || isSkillLoaderTool(event.toolCall.function.name)) {
                renderMarkdownInto(
                  streamState.getCurrentStreamingContentElement(),
                  `Loading skill: **${event.toolCall.function.name}**`
                );
              } else {
                renderMarkdownInto(
                  streamState.getCurrentStreamingContentElement(),
                  `⚙️ Using tool: **${event.toolCall.function.name}**`
                );
              }
            }
            break;
          case 'tool_ready':
            if (PAGE_ACTIVITY_TOOL_NAMES.has(event.toolCall?.function?.name)) break;
            chatUI.addMessage(
              'System',
              `⚙️ Executing tool: **${event.toolCall.function.name}**...`
            );
            break;
          case 'tool_complete':
            if (PAGE_ACTIVITY_TOOL_NAMES.has(event.toolCall?.function?.name)) break;
            if (isSkillLoaderTool(event.toolCall.function.name)) {
              try {
                clearCurrentMediaData();
                const args = tryParseToolPayload(event.toolCall.function.arguments);
                const resultObj = tryParseToolPayload(event.result);
                const skillResult = resultObj?.result || resultObj;
                if (skillResult && skillResult.success) {
                  chatUI.addMessage('System', `Loaded skill: **${args.name || 'unknown'}**`);
                  const skillContent = JSON.stringify(skillResult);
                  const contentPreview =
                    skillContent.substring(0, 200) + (skillContent.length > 200 ? '...' : '');
                  chatUI.addMessage(
                    'System',
                    `Skill instructions preview:\n\`\`\`\n${contentPreview}\n\`\`\``
                  );
                } else {
                  chatUI.addMessage('System', `⚠️ Skill **${args.name || 'unknown'}** not found.`);
                }
              } catch {
                console.warn(
                  `Could not parse ${event.toolCall.function.name} arguments for traceability`
                );
              }
            } else {
              const resultObj = tryParseToolPayload(event.result);
              const outcome = classifyToolExecutionResult(resultObj);
              if (outcome.payload?.skill) {
                chatUI.addMessage(
                  'System',
                  `📚 Loaded skill: **${outcome.payload.skill.name || event.toolCall.function.name}**`
                );
              } else if (outcome.status !== 'success') {
                chatUI.addMessage(
                  'System',
                  `⚠️ Tool ${event.toolCall.function.name}: ${outcome.message || outcome.error || 'error'}`
                );
              } else {
                chatUI.addMessage('System', `✅ Tool ${event.toolCall.function.name} executed.`);
              }
            }
            break;
          case 'tool_error':
            chatUI.addMessage(
              'System',
              `❌ Error executing tool ${event.toolCall.function.name}: ${event.error}`
            );

            streamState.setActiveToolCall(null);
            break;

          case 'complete': {
            if (event.actProcedure) {
              proceduresByRunId.set(runId, event.actProcedure);
              if (proceduresByRunId.size > 8) {
                proceduresByRunId.delete(proceduresByRunId.keys().next().value);
              }
            }
            const wasNearBottom = chatUI.isNearBottom();
            hermesChat.settleHermesApprovals(chatArea, 'complete');
            // Collapse the thinking panel if it never got collapsed (e.g. reasoning-only turn).
            if (streamState.getReasoningContentElement()) {
              streamState.finalizeReasoning();
              chatUI.finalizeReasoningPanel(
                streamState.getCurrentStreamingMessageDiv(),
                streamState.getReasoningElapsedMs()
              );
              streamState.setReasoningContentElement(null);
            }

            const body = buildFinalResponseBody(
              event.content,
              streamState.getStreamedText(),
              event.grounding?.sources || [],
              event.completion
            );
            // The rendered body adds sources and notices; history keeps only the
            // model's answer so presentation is never replayed as its own turn.
            const answer = resolveAssistantHistoryContent(event, streamState.getStreamedText());

            const completedMessageDiv = streamState.getCurrentStreamingMessageDiv();
            const sources = event.grounding?.sources || [];
            if (completedMessageDiv?.querySelector(':scope > .answer-cards') || event.answerCards) {
              const followupIdentity = completedMessageDiv?.answerFollowupIdentity || null;
              const presentation = {
                followupIdentity,
                onAnswerFollowup: (kind, identity) =>
                  composer.prefillAnswerFollowup(kind, identity),
              };
              if (completedMessageDiv) {
                chatUI.renderCompletedAnswer(
                  completedMessageDiv,
                  body,
                  event.answerCards,
                  sources,
                  presentation
                );
              } else {
                chatUI.addMessage('LLM', body, null, {
                  answerCards: event.answerCards,
                  groundingSources: sources,
                  ...presentation,
                });
              }
            } else if (streamState.getCurrentStreamingContentElement()) {
              renderMarkdownInto(streamState.getCurrentStreamingContentElement(), body);
              postProcessRenderedContent(streamState.getCurrentStreamingContentElement());

              const uid = streamState.getCurrentStreamingUniqueId();
              if (completedMessageDiv && uid) {
                const rawIcon = document.getElementById(`copy-icon-${uid}`);
                const formattedIcon = document.getElementById(`copy-formatted-icon-${uid}`);
                if (rawIcon && formattedIcon) {
                  attachCopyListeners(
                    body,
                    streamState.getCurrentStreamingContentElement(),
                    rawIcon,
                    formattedIcon
                  );
                }
              }
            } else {
              chatUI.addMessage('LLM', body);
            }

            if (completedMessageDiv) {
              chatUI.moveMessageToEnd(completedMessageDiv, {
                preserveViewport: Boolean(event.answerCards),
                wasNearBottom,
              });
              chatUI.appendRunTiming(completedMessageDiv, event.timing, event.completion);
            }

            if (answer.trim()) {
              streamState.addMessageToHistory({
                role: 'assistant',
                content: answer,
              });
            }
            resetRunUi(RUN_STATES.COMPLETE);
            finalizeSubmittedDraft(runId, 'complete');

            // Reset run state so the next message isn't rejected as "in progress".
            // Without clearing the run id, isResponseBusy() stays true forever.
            streamState.clearStreamingElements();
            streamState.clearStreamedText();
            streamState.setActiveToolCall(null);
            clearRunOwnerToken(runId);
            streamState.setRunId(null);
            streamState.setSourceTabId(null);
            progressiveAnswerTurn = null;

            // A conversation now exists, so sidebar actions can run as follow-ups.
            refreshSelectedTextActionState();
            break;
          }
          case 'aborted': {
            hermesChat.settleHermesApprovals(chatArea, 'aborted');
            cancelPageActionConfirmations(chatArea);
            chatUI.clearProgressiveAnswer(streamState.getCurrentStreamingMessageDiv());
            if (!settleStreamingBubble(interruptedAnswerText('Response stopped'))) {
              chatUI.addMessage('System', 'Response stopped');
            }
            chatUI.appendRunTiming(
              streamState.getCurrentStreamingMessageDiv(),
              event.timing,
              event.completion
            );
            resetRunUi(RUN_STATES.STOPPED);
            finalizeSubmittedDraft(runId, 'aborted');

            // Reset streaming variables
            streamState.clearStreamingElements();
            streamState.clearStreamedText();
            streamState.setActiveToolCall(null);
            clearRunOwnerToken(runId);
            streamState.setRunId(null);
            streamState.setSourceTabId(null);
            progressiveAnswerTurn = null;
            progressiveAnswerSeen = false;
            break;
          }
          case 'error': {
            hermesChat.settleHermesApprovals(chatArea, 'error');
            chatUI.clearProgressiveAnswer(streamState.getCurrentStreamingMessageDiv());
            // Terminal page-action cards use the same explicit state === 'error' guard.
            cancelPageActionConfirmations(chatArea);
            if (!settleStreamingBubble(interruptedAnswerText(`❌ Error: ${event.error}`))) {
              chatUI.addMessage('System', `❌ Error: ${event.error}`);
            }
            chatUI.appendRunTiming(
              streamState.getCurrentStreamingMessageDiv(),
              event.timing,
              event.completion
            );
            resetRunUi(RUN_STATES.ERROR);
            finalizeSubmittedDraft(runId, 'error');
            userInput.focus();

            // Reset streaming variables
            streamState.clearStreamingElements();
            streamState.clearStreamedText();
            streamState.setActiveToolCall(null);
            clearRunOwnerToken(runId);
            streamState.setRunId(null);
            streamState.setSourceTabId(null);
            progressiveAnswerTurn = null;
            progressiveAnswerSeen = false;
            break;
          }
        }

      if (sendResponse) sendResponse({ success: true });
      return true;
    }
  });

  sendButton.addEventListener('click', sendMessage);
  const clearButton = document.getElementById('clear-button');

  conversationControls = chatComposer.createConversationController({
    button: clearButton,
    isBusy: isResponseBusy,
    getConfig: getApiConfig,
    stop: stopApiRequest,
    resetHermes: async (profileId) => {
      const response = await chrome.runtime.sendMessage({
        action: 'endHermesConversation',
        profileId,
      });
      if (!response?.success) {
        throw new Error(response?.error || 'Hermes could not start a new chat.');
      }
    },
    clearLocal: () => {
      for (const draft of submittedDrafts.values()) releaseDraftPreviewUrl(draft);
      submittedDrafts.clear();
      chatUI.clearChat();
      composer.clearAnswerFollowup();
      composer.clearActCorrection();
      streamState.startNewConversation();
      clearCurrentMediaData();
      composer.clearPendingDocument();
      if (lastLoadedPageContext) detachPageContext(true);
      // Clear attachments first so the selection clear can still release a
      // selection-owned tab id in a full reset.
      clearSelectedTextState();
    },
    onError: (error) =>
      loadingManager.showToast(`Could not start a new chat: ${error.message}`, 'error'),
  });
  clearButton.addEventListener('click', conversationControls.handleClick);
  void conversationControls.refresh();
  userInput.addEventListener('keydown', (event) => {
    if (isSlashMenuVisible()) {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        moveSlashActive(1);
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        moveSlashActive(-1);
        return;
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault();
        acceptSlash(slashCandidates[slashActiveIndex]);
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        hideSlashMenu();
        return;
      }
    }
    if (event.key === 'Enter' && !event.shiftKey && !userInput.disabled) {
      event.preventDefault();
      sendMessage();
    }
  });

  userInput.addEventListener('input', async () => {
    const val = userInput.value;
    const match = val.match(/^\/(\S*)$/);
    if (match) {
      if (!_chatSkillsModule) {
        await getChatSkills();
      }
      if (!slashLoaded) {
        await refreshSlashCandidates();
        slashLoaded = true;
      }
      updateSlashMenu(match[1]);
    } else {
      hideSlashMenu();
    }
  });

  document.addEventListener('click', (e) => {
    if (slashMenuVisible && slashMenu && !slashMenu.contains(e.target) && e.target !== userInput) {
      hideSlashMenu();
    }
  });
  userInput.addEventListener('paste', handleUserInputPaste);

  consumePendingPanelActionOnLoad();

  // ── Drag & Drop Support ────────────────────────────────────────

  const dropOverlay = document.getElementById('drop-overlay');

  function showDropOverlay() {
    if (dropOverlay) dropOverlay.classList.remove('hidden');
  }
  function hideDropOverlay() {
    if (dropOverlay) dropOverlay.classList.add('hidden');
  }

  document.addEventListener('dragenter', (e) => {
    e.preventDefault();
    showDropOverlay();
  });

  document.addEventListener('dragover', (e) => {
    e.preventDefault();
  });

  document.addEventListener('dragleave', (e) => {
    // Only hide if we're leaving the document entirely
    if (!e.relatedTarget || e.relatedTarget === document.documentElement) {
      hideDropOverlay();
    }
  });

  document.addEventListener('drop', async (e) => {
    e.preventDefault();
    hideDropOverlay();

    const files = Array.from(e.dataTransfer.files);
    if (files.length === 0) return;

    chatUI.addMessage('System', `Processing ${files.length} dropped file(s)...`);

    try {
      const mediaModule = await getChatMedia();
      const plans = [];
      for (const file of files) {
        try {
          plans.push(await mediaModule.prepareDroppedFile(file));
        } catch (err) {
          console.error('Drop handler error:', err);
          chatUI.addMessage('System', `❌ Error processing ${file.name}: ${err.message}`);
        }
      }

      // Documents (.txt/.md/.csv/.json) attach as bounded text context in the
      // composer tray. Dropping NEVER starts a provider request: the pending
      // document is sent only when the user sends a prompt. One document at a
      // time; extra documents get one actionable limit message (ChatComposer).
      const drop = chatComposer.resolveDocumentDrop(plans);
      if (drop.limitMessage) chatUI.addMessage('System', drop.limitMessage);
      if (drop.attach) composer.setPendingDocument(drop.attach);

      // Images/video/audio keep the existing auto-analyze media pipeline;
      // invalid files surface their validation errors.
      for (const plan of plans) {
        if (plan.kind === 'invalid') {
          chatUI.addMessage('System', `❌ ${plan.error}`);
          continue;
        }
        if (plan.kind !== 'media') continue;
        chatUI.addMediaPreview(plan.mediaData);
        setCurrentMediaData(plan.mediaData);
        // A pending document (dropped before this image) rides along as
        // structured context in the auto-analyze run, sharing the same
        // begin/finish/cancel lifecycle: it is spent on terminal success and
        // retained on failure or stop.
        const pendingDoc = composer.getPendingDocument();
        const draft = createSubmissionDraft({
          mediaData: streamState.getMediaData(),
          document: pendingDoc,
        });
        void makeApiCallWithMedia(
          buildMediaPromptRequest(plan.instruction, pendingDoc),
          plan.mediaData,
          'auto',
          null,
          draft
        );
      }
    } catch (err) {
      console.error('Drop handler error:', err);
      chatUI.addMessage('System', `❌ Error processing dropped files: ${err.message}`);
    }
  });

  /**
   * Makes an API call with media content (images, video, audio).
   * @param {string|Object} promptRequest - The user's prompt request.
   * @param {Object} mediaData - The media data object containing base64, mimeType, etc.
   * @param {string} [tool_choice='auto'] - The tool choice strategy ('none', 'auto', or specific tool name).
   * @param {string|null} [requestedSkill=null] - Name of skill to preload via orchestrator.
   * @param {Object|null} [submittedDraft=null] - Composer draft captured by the caller.
   * @returns {Promise<boolean>} True when the background accepted the run.
   */
  async function makeApiCallWithMedia(
    promptRequest,
    mediaData,
    tool_choice = 'auto',
    requestedSkill = null,
    submittedDraft = null
  ) {
    const outcome = await runWithResponseGuard(async () => {
      const draft =
        submittedDraft ||
        createSubmissionDraft({ mediaData, document: composer?.getPendingDocument?.() || null });
      let acceptedRunId = null;
      let ownerToken = '';
      let addedUserDiv = null;
      let addedUserHistory = null;
      let addedBubble = null;
      let runUiStarted = false;
      try {
        if (composer?.getActCorrection?.()) composer.clearActCorrection();
        const config = await getApiConfigCached();
        setEffectiveProfile(null);
        const effectiveRequest = buildEffectivePromptRequest({
          promptRequest,
          pinnedContexts: composer?.getPinnedContexts?.() || [],
          hasMedia: true,
          modelId: config.modelName,
        });
        const userMessage = composeUserPrompt(effectiveRequest);

        const effectiveToolChoice =
          tool_choice === undefined || tool_choice === null || tool_choice === ''
            ? 'auto'
            : tool_choice;

        const webSearchEnabled = await isWebSearchEnabled();
        const pageActionsEnabled = await isPageActionsEnabled();
        const runConfig = {
          provider: config.provider || 'api',
          profileId: config.profileId || config.id,
          llmEndpoint: config.llmEndpoint,
          hermesEndpoint: config.hermesEndpoint,
          hermesProfile: config.hermesProfile,
          hermesRemoteConfirmed: config.hermesRemoteConfirmed === true,
          modelName: config.modelName,
          reasoningLevel: config.reasoningLevel,
          systemPrompt: config.systemPrompt,
          tool_choice: effectiveToolChoice,
          tools: await getTools(),
          webSearch: webSearchEnabled,
          pageActions: pageActionsEnabled,
          pageActionsMultiTab: pageActionsEnabled,
          mediaData: mediaData,
          requestedSkill,
          userInstruction: getPromptInstruction(effectiveRequest),
          conversationId: streamState.getConversationId(),
          sourceTabId: getRunSourceTabId(),
        };
        const messageContent = [{ type: 'text', text: userMessage }];
        if (mediaData?.type === 'image') {
          messageContent.push({
            type: 'image_url',
            image_url: { url: `data:${mediaData.mimeType};base64,${mediaData.base64}` },
          });
        }
        const userHistoryMessage = userMessage ? { role: 'user', content: messageContent } : null;

        const runId = await startRun(runConfig);
        acceptedRunId = runId;
        ownerToken = getRunAuth(runId).ownerToken;

        if (userMessage) {
          addedUserDiv = chatUI.addMessage('User', formatUserMessageForDisplay(userMessage), {
            promptRequest: effectiveRequest,
            mediaData,
          }).messageDiv;
          if (userHistoryMessage) {
            streamState.addMessageToHistory(userHistoryMessage);
            addedUserHistory = userHistoryMessage;
          }
        }

        const { messageDiv, contentElement, uniqueIdString } = chatUI.addMessage('LLM', '');
        addedBubble = messageDiv;
        streamState.initStreamingElements(messageDiv, contentElement, uniqueIdString);
        beginRunUi();
        runUiStarted = true;
        streamState.setRunId(runId);
        messageDiv.dataset.runId = runId;
        streamState.setSourceTabId(runConfig.sourceTabId);
        if (pageActionsEnabled) setPageActionsRunActive(true);
        commitSubmittedDraft(runId, draft);

        await executeRun(
          runId,
          prepareRunMessages(runConfig, streamState.getConversationHistory())
        );
        return true;
      } catch (error) {
        if (acceptedRunId) {
          chatUI.clearProgressiveAnswer(streamState.getCurrentStreamingMessageDiv());
          addedUserDiv?.remove?.();
          addedBubble?.remove?.();
          if (addedUserHistory) {
            const history = streamState.getConversationHistory();
            if (history[history.length - 1] === addedUserHistory) history.pop();
          }
          streamState.clearStreamingElements();
          streamState.clearStreamedText();
          streamState.setActiveToolCall(null);
          streamState.setRunId(null);
          streamState.setSourceTabId(null);
          if (runUiStarted) setPageActionsRunActive(false);
          if (ownerToken) {
            void chrome.runtime
              .sendMessage({ action: 'abortRun', runId: acceptedRunId, ownerToken })
              .catch(() => {});
          }
        }
        if (
          /Configuration is incomplete|Failed to read configuration/i.test(error?.message || '')
        ) {
          setupGuide?.reveal(
            'Connect a provider to send. Your draft and attachments are preserved.'
          );
        }
        handleRunFailure(error, 'makeApiCallWithMedia');
        if (acceptedRunId) finalizeSubmittedDraft(acceptedRunId, 'error');
        return false;
      }
    });
    return outcome.started ? outcome.value === true : false;
  }

  /**
   * Build the prompt request for a media send. A pending document rides along
   * as structured context through composeUserPrompt; without one the request
   * carries only the media marker. Media still attaches via makeApiCallWithMedia's
   * mediaData parameter in either case.
   * @param {string} instruction - The typed or fallback instruction.
   * @param {Object|null} document - Pending document record, or null.
   * @returns {Object} Prompt request for the media run.
   */
  function buildMediaPromptRequest(instruction, document) {
    return document
      ? chatComposer.buildDocumentPromptRequest(instruction, document)
      : {
          instruction,
          context: { type: 'media' },
        };
  }

  async function sendMessage() {
    if (submissionInFlight) {
      rejectResponseRun();
      return;
    }
    submissionInFlight = true;
    try {
      await sendMessageInner();
    } finally {
      submissionInFlight = false;
    }
  }

  async function sendMessageInner() {
    streamState.setActiveToolCall(null); // Reset active tool call
    const message = userInput.value;
    const mediaData = streamState.getMediaData();
    const pendingDocument = composer.getPendingDocument();
    const hasText = message.trim().length > 0;
    const hasMedia = Boolean(mediaData?.base64);
    const hasDocument = Boolean(pendingDocument);

    if ((hasText || hasMedia || hasDocument) && !userInput.disabled) {
      const submissionDraft = createSubmissionDraft({
        text: hasText ? message : '',
        mediaData: hasMedia ? mediaData : null,
        document: hasDocument ? pendingDocument : null,
      });
      const actCorrection = composer.getActCorrection();
      if (actCorrection && hasText && !hasMedia && !hasDocument) {
        const actEnabled = await isPageActionsEnabled();
        if (!actEnabled) {
          composer.clearActCorrection({ clearInput: false });
        } else {
          const accepted = await makeActCorrectionCall(actCorrection, message.trim());
          if (accepted) {
            composer.clearActCorrection();
            userInput.value = '';
          }
          return;
        }
      }

      let requestedSkill = null;
      let effectiveMessage = hasText
        ? message
        : hasMedia
          ? `Analyze this ${mediaData?.type || 'image'}`
          : '';

      if (hasText) {
        // Fetch available skills
        const skillsResp = await new Promise((resolve) => {
          chrome.runtime.sendMessage({ action: 'getSkills' }, (response) => {
            if (chrome.runtime.lastError) resolve({ skills: [] });
            else resolve(response || { skills: [] });
          });
        });
        const availableSkills = skillsResp && skillsResp.skills ? skillsResp.skills : [];
        const skillsModule = await getChatSkills();

        // Check for slash commands
        const cmd = skillsModule.parseCommand(message, availableSkills);

        if (cmd.type === 'skills') {
          chatUI.addMessage('User', formatUserMessageForDisplay(message));
          const slashCommands = skillsResp.slashCommands || [];
          const skillsMessage = skillsModule.formatSkillsList(availableSkills, slashCommands);
          chatUI.addMessage('System', skillsMessage);
          userInput.value = '';
          return;
        }

        if (cmd.type === 'skill') {
          requestedSkill = cmd.skillName;
          effectiveMessage = cmd.body || message;
          chatUI.addMessage('System', `Loading skill: **${requestedSkill}**`);
        } else {
          // Fall back to natural-language intent detection
          const detectedSkill = skillsModule.detectSkillIntent(message, availableSkills);
          if (detectedSkill) {
            requestedSkill = detectedSkill.skillName;
            effectiveMessage = detectedSkill.body || message;
            chatUI.addMessage(
              'System',
              `Skill detected: **${requestedSkill}**. Loading skill instructions...`
            );
          }
        }
      }

      if (!hasMedia && !hasDocument) {
        const answerFollowup = composer.getAnswerFollowup(effectiveMessage);
        if (answerFollowup) {
          const accepted = await makeApiCall(
            answerFollowup.request,
            'auto',
            requestedSkill,
            answerFollowup.sourceTabId,
            submissionDraft
          );
          if (!accepted) return;
          composer.clearAnswerFollowup();
          return;
        }
      }

      // A saved skill can carry a verified fast path. Preview it once and let
      // the user choose the deterministic replay or a normal model run.
      if (requestedSkill && !hasMedia && !hasDocument) {
        const savedProcedure = await getSavedSkillProcedure(requestedSkill);
        if (savedProcedure) {
          const preview = summarizeWorkflowProcedure(savedProcedure);
          openProcedurePreview({
            host: inputArea,
            preview,
            onRun: (values) =>
              makeApiCall(
                buildPageScopedRequest(effectiveMessage),
                'auto',
                requestedSkill,
                undefined,
                submissionDraft,
                values
              ),
            onRunWithModel: () =>
              makeApiCall(
                buildPageScopedRequest(effectiveMessage),
                'auto',
                requestedSkill,
                undefined,
                submissionDraft
              ),
          });
          return;
        }
      }

      if (hasMedia) {
        // A pending document rides along as structured context: the media still
        // attaches through makeApiCallWithMedia's mediaData, but the prompt
        // request carries the document through composeUserPrompt and shares the
        // same begin/finish/cancel lifecycle as a document-only send. A failed
        // submission retains the chip; terminal success clears it.
        await makeApiCallWithMedia(
          buildMediaPromptRequest(effectiveMessage, hasDocument ? pendingDocument : null),
          mediaData,
          'auto',
          requestedSkill,
          submissionDraft
        );
      } else if (hasDocument) {
        // Structured document context through composeUserPrompt; a failed
        // submission retains the attachment (cleared only on terminal success
        // via finishDocumentSend), and Retry/Edit replay the bound identity.
        await makeApiCall(
          chatComposer.buildDocumentPromptRequest(effectiveMessage, pendingDocument),
          'auto',
          requestedSkill,
          undefined,
          submissionDraft
        );
      } else {
        // A typed send carries the attached page as structured `page_content`
        // context instead of relying on the earlier history turn. With no
        // attached page, buildPageScopedRequest returns the bare instruction.
        await makeApiCall(
          buildPageScopedRequest(effectiveMessage),
          'auto',
          requestedSkill,
          undefined,
          submissionDraft
        );
      }
    }
  }

  /**
   * Makes an API call to the LLM endpoint using the orchestrator.
   * @param {string|Object} promptRequest - The user's prompt request.
   * @param {string} [tool_choice='auto'] - The tool choice strategy ('none', 'auto', or specific tool name).
   * @param {string|null} [requestedSkill=null] - Name of skill to preload via orchestrator.
   * @param {Object|null} [submittedDraft=null] - Composer draft captured by the caller.
   * @param {Object|null} [procedureValues=null] - Slot values for a saved Act procedure.
   * @returns {Promise<boolean>} True when the background accepted the run.
   */
  async function makeApiCall(
    promptRequest = null,
    tool_choice = 'auto',
    requestedSkill = null,
    sourceTabIdOverride = undefined,
    submittedDraft = null,
    procedureValues = null
  ) {
    const outcome = await runWithResponseGuard(async () => {
      const draft =
        submittedDraft ||
        createSubmissionDraft({
          mediaData: streamState.getMediaData(),
          document: composer?.getPendingDocument?.() || null,
        });
      let acceptedRunId = null;
      let ownerToken = '';
      let addedUserDiv = null;
      let addedUserHistory = null;
      let addedBubble = null;
      let runUiStarted = false;
      try {
        if (composer?.getActCorrection?.()) composer.clearActCorrection();
        if (sourceTabIdOverride !== undefined) {
          if (!Number.isInteger(sourceTabIdOverride) || sourceTabIdOverride <= 0) {
            loadingManager.showToast(
              'The original answer source is unavailable. Attach its context again.',
              'warning'
            );
            return false;
          }
          try {
            await chrome.tabs.get(sourceTabIdOverride);
          } catch (_) {
            loadingManager.showToast(
              'The original source tab is no longer available. Attach its context again to continue.',
              'warning'
            );
            return false;
          }
        }
        const config = await getApiConfigCached();
        setEffectiveProfile(null);

        // Adaptive model routing: check if media context needs a vision-capable model
        const mediaData = streamState.getMediaData();
        let effectiveConfig = config;
        let routingNote = '';
        if (mediaData && (mediaData.type === 'image' || mediaData.type === 'video')) {
          try {
            const { profiles } = await new Promise((resolve) => {
              chrome.storage.local.get(['profiles', 'lastSelectedProfileId'], resolve);
            });
            const routingResult = await selectOptimalProfile(
              profiles || [],
              config.id || 'default',
              mediaData
            );
            if (routingResult.rerouted && routingResult.config) {
              effectiveConfig = routingResult.config;
              setEffectiveProfile(routingResult.config);
              console.log(
                `[Chat] Rerouted to vision-capable model: ${routingResult.config.modelName}`
              );
              routingNote = `Auto-switched to **${routingResult.config.modelName}** for image analysis.`;
            }
          } catch {
            // routing failure is non-fatal: fall back to current config
          }
        }

        const effectiveToolChoice =
          tool_choice === undefined || tool_choice === null || tool_choice === ''
            ? 'auto'
            : tool_choice;

        // Prepare run configuration before mutating transcript state, so a
        // rejected start leaves the draft, attachments, and transcript intact.
        const webSearchEnabled = await isWebSearchEnabled();
        const pageActionsEnabled = await isPageActionsEnabled();
        const procedureRequested = procedureValues != null;
        const effectivePageActions = pageActionsEnabled || procedureRequested;
        // Merge the base request context with explicit session pins inside one
        // token budget. The effective request is what retry replays and what
        // the user-message citation list reads.
        const effectiveRequest = buildEffectivePromptRequest({
          promptRequest,
          pinnedContexts: composer?.getPinnedContexts?.() || [],
          hasMedia: Boolean(mediaData),
          modelId: effectiveConfig.modelName,
        });
        const userMessage = composeUserPrompt(effectiveRequest);
        const runConfig = {
          provider: effectiveConfig.provider || 'api',
          profileId: effectiveConfig.profileId || effectiveConfig.id,
          llmEndpoint: effectiveConfig.llmEndpoint,
          hermesEndpoint: effectiveConfig.hermesEndpoint,
          hermesProfile: effectiveConfig.hermesProfile,
          hermesRemoteConfirmed: effectiveConfig.hermesRemoteConfirmed === true,
          modelName: effectiveConfig.modelName,
          modelToolSupport: effectiveConfig.modelToolSupport,
          reasoningLevel: effectiveConfig.reasoningLevel,
          systemPrompt: effectiveConfig.systemPrompt,
          tool_choice: effectiveToolChoice,
          tools: await getTools(),
          webSearch: webSearchEnabled,
          pageActions: effectivePageActions,
          pageActionsMultiTab: effectivePageActions,
          ...(procedureRequested
            ? { actProcedure: true, actProcedureValues: procedureValues }
            : {}),
          requestedSkill,
          userInstruction: getPromptInstruction(effectiveRequest),
          ...(effectiveRequest && effectiveRequest.answerFormat === 'cards'
            ? { answerFormat: 'cards' }
            : {}),
          conversationId: streamState.getConversationId(),
          sourceTabId:
            sourceTabIdOverride === undefined ? getRunSourceTabId() : sourceTabIdOverride,
        };
        let userHistoryMessage = null;
        if (userMessage) {
          if (mediaData && mediaData.type === 'image') {
            const messageContent = [
              { type: 'text', text: userMessage },
              {
                type: 'image_url',
                image_url: {
                  url: `data:${mediaData.mimeType};base64,${mediaData.base64}`,
                },
              },
            ];
            userHistoryMessage = { role: 'user', content: messageContent };
          } else {
            userHistoryMessage = { role: 'user', content: userMessage };
          }
        }

        const runId = await startRun(runConfig);
        acceptedRunId = runId;
        ownerToken = getRunAuth(runId).ownerToken;

        if (routingNote) chatUI.addMessage('System', routingNote);
        if (userMessage) {
          addedUserDiv = chatUI.addMessage(
            'User',
            formatUserMessageForDisplay(userMessage),
            effectiveRequest
          ).messageDiv;
          if (userHistoryMessage) {
            streamState.addMessageToHistory(userHistoryMessage);
            addedUserHistory = userHistoryMessage;
          }
        }

        const { messageDiv, contentElement, uniqueIdString } = chatUI.addMessage('LLM', '');
        addedBubble = messageDiv;
        streamState.initStreamingElements(messageDiv, contentElement, uniqueIdString);
        beginRunUi();
        runUiStarted = true;
        streamState.setRunId(runId);
        messageDiv.dataset.runId = runId;
        streamState.setSourceTabId(runConfig.sourceTabId);
        messageDiv.answerFollowupIdentity = chatComposer.buildAnswerFollowupIdentity(
          effectiveRequest,
          runConfig.sourceTabId
        );
        if (effectivePageActions) setPageActionsRunActive(true);
        commitSubmittedDraft(runId, draft);

        await executeRun(
          runId,
          prepareRunMessages(runConfig, streamState.getConversationHistory())
        );
        return true;
      } catch (error) {
        if (acceptedRunId) {
          chatUI.clearProgressiveAnswer(streamState.getCurrentStreamingMessageDiv());
          addedUserDiv?.remove?.();
          addedBubble?.remove?.();
          if (addedUserHistory) {
            const history = streamState.getConversationHistory();
            if (history[history.length - 1] === addedUserHistory) history.pop();
          }
          streamState.clearStreamingElements();
          streamState.clearStreamedText();
          streamState.setActiveToolCall(null);
          streamState.setRunId(null);
          streamState.setSourceTabId(null);
          if (runUiStarted) setPageActionsRunActive(false);
          if (ownerToken) {
            try {
              void Promise.resolve(
                chrome.runtime.sendMessage({
                  action: 'abortRun',
                  runId: acceptedRunId,
                  ownerToken,
                })
              ).catch(() => {});
            } catch (_) {
              // The rejected run is already unreferenced by the panel.
            }
          }
        }
        if (
          /Configuration is incomplete|Failed to read configuration/i.test(error?.message || '')
        ) {
          setupGuide?.reveal(
            'Connect a provider to send. Your draft and attachments are preserved.'
          );
        }
        handleRunFailure(error, 'makeApiCall');
        if (acceptedRunId) finalizeSubmittedDraft(acceptedRunId, 'error');
        return false;
      }
    });
    return outcome.started ? outcome.value === true : false;
  }

  submitBtn.addEventListener('click', async () => {
    streamState.setActiveToolCall(null);
    const instruction = instructionInput.value;
    if (!instruction.trim()) {
      loadingManager.showToast('Please enter an instruction', 'warning');
      return;
    }

    if (isResponseBusy() && !(await settleStrandedRun())) {
      rejectResponseRun();
      return;
    }

    submitBtn.disabled = true;

    try {
      // Fetch available skills for intent detection
      const skillsResp = await new Promise((resolve) => {
        chrome.runtime.sendMessage({ action: 'getSkills' }, (response) => {
          if (chrome.runtime.lastError) resolve({ skills: [] });
          else resolve(response || { skills: [] });
        });
      });
      const availableSkills = skillsResp && skillsResp.skills ? skillsResp.skills : [];
      const skillsModule = await getChatSkills();

      // Detect skill intent from instruction
      const cmd = skillsModule.parseCommand(instruction, availableSkills);
      let requestedSkill = null;
      let effectiveInstruction = instruction;

      if (cmd.type === 'skill') {
        requestedSkill = cmd.skillName;
        effectiveInstruction = cmd.body || instruction;
      } else {
        const detectedSkill = skillsModule.detectSkillIntent(instruction, availableSkills);
        if (detectedSkill) {
          requestedSkill = detectedSkill.skillName;
          effectiveInstruction = detectedSkill.body || instruction;
        }
      }

      if (streamState.getMediaData() && streamState.getMediaData().base64) {
        // Media + instruction
        const mediaInfo = `[${streamState.getMediaData().type.toUpperCase()} loaded]`;

        // Show chat area and hide one-off instruction area
        oneoffInstructionArea.classList.add('hidden');
        chatMainArea.classList.remove('hidden');
        chatUI.addMessage('User', `${effectiveInstruction}\n\n[${mediaInfo}]`);
        if (requestedSkill) {
          chatUI.addMessage(
            'System',
            `🎯 Skill detected: **${requestedSkill}**. Loading skill instructions...`
          );
        }

        // Use orchestrator with media + skill
        await makeApiCallWithMedia(
          {
            instruction: effectiveInstruction,
            context: {
              type: 'media',
            },
          },
          streamState.getMediaData(),
          'auto',
          requestedSkill
        );

        instructionInput.value = '';
        selectedTextDiv.textContent = '';
        selectedText = null;
        clearCurrentMediaData();
      } else if (selectedText && selectedText.trim()) {
        // Text-only instruction
        const promptRequest = {
          instruction: effectiveInstruction,
          context: {
            type: 'selected_text',
            text: selectedText,
          },
        };

        // Show chat area and hide one-off instruction area
        oneoffInstructionArea.classList.add('hidden');
        chatMainArea.classList.remove('hidden');
        chatUI.addMessage(
          'User',
          `${effectiveInstruction}\n\n[Selected text: ${selectedText.substring(0, 50)}${selectedText.length > 50 ? '...' : ''}]`
        );
        if (requestedSkill) {
          chatUI.addMessage(
            'System',
            `🎯 Skill detected: **${requestedSkill}**. Loading skill instructions...`
          );
        }

        await makeApiCall(promptRequest, 'auto', requestedSkill);
        instructionInput.value = '';
        // Keep the selection sticky so further sidebar prompts can reuse it.
      } else if (lastLoadedPageRequest || hasConversation()) {
        // No selection/media: an attached page is the source material;
        // otherwise run as a follow-up on the previous assistant response.
        const promptRequest = lastLoadedPageRequest
          ? buildPageScopedRequest(effectiveInstruction)
          : {
              instruction: effectiveInstruction,
              context: {
                type: 'previous_response',
              },
            };

        oneoffInstructionArea.classList.add('hidden');
        chatMainArea.classList.remove('hidden');
        chatUI.addMessage('User', effectiveInstruction);
        if (requestedSkill) {
          chatUI.addMessage(
            'System',
            `🎯 Skill detected: **${requestedSkill}**. Loading skill instructions...`
          );
        }

        await makeApiCall(promptRequest, 'auto', requestedSkill);
        instructionInput.value = '';
      } else {
        loadingManager.showToast('Please select text or load media first', 'warning');
      }
    } catch (error) {
      if (error.name === 'AbortError') {
        chatUI.addMessage('System', 'Response stopped');
      } else {
        let errorMsg = error.message;
        if (error.details) {
          errorMsg += ` (Details: ${JSON.stringify(error.details)})`;
        }
        loadingManager.showToast('Error: ' + errorMsg, 'error');
        console.error('Error in one-off instruction submission:', error);
      }
      resetRunUi(RUN_STATES.IDLE);
    } finally {
      submitBtn.disabled = false;
    }
  });

  // --- Pinned Instructions Functionality ---
  async function renderPinnedActions() {
    if (!pinnedActionsContainer) return;
    pinnedActionsContainer.innerHTML = ''; // Clear existing pinned actions

    try {
      const { pinnedQuickActions, instructions } = await new Promise((resolve, reject) => {
        chrome.storage.local.get(['pinnedQuickActions', 'instructions'], (result) => {
          if (chrome.runtime.lastError) {
            return reject(chrome.runtime.lastError);
          }
          resolve(result);
        });
      });

      const currentPins = pinnedQuickActions || [];
      const allInstructions = instructions || [];

      if (currentPins.length === 0) {
        return;
      }

      currentPins.forEach((pinId) => {
        const instruction = allInstructions.find((inst) => inst.id === pinId);
        if (instruction) {
          const button = document.createElement('button');
          button.textContent = instruction.name || 'Untitled prompt';
          button.title = instruction.name; // Set full instruction name as tooltip
          button.classList.add('quick-action-button', 'pinned-action-item');
          button.dataset.instructionId = instruction.id; // Store ID
          // button.dataset.instructionContent = instruction.content; // Or store full content

          button.addEventListener('click', () => {
            // Retrieve the instruction object
            const instructionToExecute = allInstructions.find(
              (inst) => inst.id === button.dataset.instructionId
            );
            if (!instructionToExecute) {
              loadingManager.showToast('Error: Could not find instruction details.', 'error');
              return;
            }
            executeSelectedTextInstruction(instructionToExecute);
          });
          pinnedActionsContainer.appendChild(button);
        }
      });
    } catch (error) {
      console.error('Error rendering pinned actions:', error);
      loadingManager.showToast('Error loading pinned actions.', 'error');
    }
  }

  // Initial rendering of pinned actions
  renderPinnedActions();

  // Rehydrate bounded activity and an optional Act checkpoint after a
  // side-panel reconnect. Checkpoint actions resume only after explicit Resume.
  void restoreRunJournal(chatArea, resumeActCheckpoint, watchActiveRun, restoreTerminalRun);

  // Voice input functionality
  const voiceToggleButton = document.getElementById('voice-toggle-button');
  // Voice input initialization
  if (voiceToggleButton) {
    // Debounce wrapper for voice toggle to prevent rapid start/stop
    let lastVoiceToggleTime = 0;
    const VOICE_TOGGLE_DEBOUNCE_MS = 500; // 500ms debounce

    const debouncedToggleVoiceInput = async () => {
      const now = Date.now();
      if (now - lastVoiceToggleTime < VOICE_TOGGLE_DEBOUNCE_MS) {
        return;
      }
      lastVoiceToggleTime = now;
      const voice = await getChatVoice();
      voice.toggleVoiceInput(voiceToggleButton, userInput);
    };

    voiceToggleButton.addEventListener('click', debouncedToggleVoiceInput);
  }
  // Initialize voice input settings
  getChatVoice().then((voice) => {
    voice.syncVoiceInputSettings().then(() => {
      voice.updateVoiceToggleButtonState(voiceToggleButton);
    });
    // Clean up voice input on page unload
    window.addEventListener('beforeunload', function () {
      if (voice.getIsListening()) {
        voice.stopVoiceInput(voiceToggleButton, userInput);
      }
    });
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') {
        return;
      }
      if (changes['voiceInputEnabled'] || changes['voiceInputPermissionState']) {
        voice.syncVoiceInputSettings().then(() => {
          voice.updateVoiceToggleButtonState(voiceToggleButton);
        });
      }
    });
  });
  recordDevDiagnostic('panel_ready', {
    openMs: Math.round(
      (typeof performance !== 'undefined' && typeof performance.now === 'function'
        ? performance.now()
        : Date.now()) - PANEL_OPENED_AT
    ),
  });
}); // End of DOMContentLoaded
