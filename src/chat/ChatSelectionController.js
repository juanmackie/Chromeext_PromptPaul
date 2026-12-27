/** @fileoverview Selected-text context, preset modes, page-scoped prompt */
/** @module ChatSelectionController */
import { loadingManager } from '../../loadingManager.js';
import { buildSummarizePrompt, PROOFREAD_PROMPT } from '../prompts.js';
import { normalizeToolChoice } from '../utils/toolChoiceBuilder.js';
import {
  buildCardPromptRequest,
  buildSiteActions,
  executePresetAnalysis,
} from './ChatPageActions.js';
import { readCurrentPageSelection } from './ChatSelection.js';
import { shouldReleaseSelectionTabId } from './ChatTabOwnership.js';
import { trackInstructionUsage } from './ChatUsageAnalytics.js';
import {
  buildWorkflowSkillDraft,
  buildWorkflowSkillMarkdown,
  formatPermissionPreview,
  readWorkflowProcedure,
  replaceProcedureBlockInMarkdown,
  summarizeWorkflowProcedure,
} from './ChatWorkflowSkills.js';
import { openWorkflowSkillDialog } from './ChatWorkflowSkillDialog.js';
import { openProcedurePreview, openProcedureRepairCard } from './ChatProcedurePreview.js';
import { queryBackground, requestBackground, showChatArea } from './ChatDom.js';
const preset = (key, label, icon, prompt) => ({ key, label, icon, prompt });
export const PRESET_MODES = {
  summary: preset('summary', 'Summary', 'auto_awesome', buildSummarizePrompt('content')),
  tldr: preset(
    'tldr',
    'TL;DR',
    'short_text',
    'Provide a very brief TL;DR (3-4 sentences) of this content.'
  ),
  technical: preset(
    'technical',
    'Technical',
    'code',
    'Provide a technical deep dive of this content.'
  ),
  proofread: preset('proofread', 'Proofread', 'spellcheck', PROOFREAD_PROMPT),
  executive: preset(
    'executive',
    'Executive',
    'assignment',
    'Provide an executive summary of this content.'
  ),
};
async function saveSkillMessage(skillMd) {
  try {
    return (
      (await requestBackground({ action: 'saveCustomSkill', skillMd })) || {
        success: false,
        error: 'No response from the background.',
      }
    );
  } catch (error) {
    return { success: false, error: error.message };
  }
}
export function createSelectionController(chat) {
  const { refs, state, streamState, chatUI } = chat;
  let lastUsedPreset = 'summary';
  function activateSelectedTextActionView() {
    showChatArea(refs.chatMainArea, refs.oneoffInstructionArea);
  }
  function refreshSelectedTextActionState() {
    updateSelectedTextActionButtons();
    updateSelectedTextChip();
  }
  function updateSelectedTextActionButtons() {
    for (const button of [
      refs.analyzeButton,
      refs.proofreadButton,
      refs.explainButton,
      refs.analyzeDropdown,
      refs.customPromptsDropdown,
    ]) {
      if (!button) continue;
      button.disabled = false;
      button.title = button.dataset.enabledTitle || button.title;
    }
  }
  function updateSelectedTextChip() {
    if (!refs.selectedTextStrip) return;
    const text = getSelectedText();
    if (!text) {
      refs.selectedTextStrip.hidden = true;
      if (refs.selectedTextSnippet) refs.selectedTextSnippet.textContent = '';
      return;
    }
    if (refs.selectedTextSnippet)
      refs.selectedTextSnippet.textContent = text.length > 140 ? `${text.slice(0, 140)}…` : text;
    refs.selectedTextStrip.hidden = false;
  }
  function getSelectedText() {
    return String(state.selectedText || '').trim();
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
  function hasPreviousAssistantResponse() {
    const history = streamState.getConversationHistory();
    return Array.isArray(history) && history.some((message) => message?.role === 'assistant');
  }
  function clearSelectedTextState() {
    state.selectedText = null;
    if (state.selectionOwnsTabId) {
      if (
        shouldReleaseSelectionTabId({
          selectionOwnsTabId: state.selectionOwnsTabId,
          pageAttached: Boolean(state.lastLoadedPageRequest || state.lastLoadedPageContext),
          mediaAttached: Boolean(streamState.getMediaData()),
          documentAttached: Boolean(chat.composer?.getPendingDocument?.()),
        })
      )
        state.tabId = null;
      state.selectionOwnsTabId = false;
    }
    refs.selectedTextDiv.textContent = '';
    refreshSelectedTextActionState();
    chat.syncChatAreaHeight();
  }
  function applySelectedTextContext(text) {
    state.selectedText = String(text || '').trim();
    if (state.selectedText) {
      activateSelectedTextActionView();
      refreshSelectedTextActionState();
    }
  }
  function buildPageScopedRequest(instruction) {
    if (!state.lastLoadedPageRequest) return instruction;
    return buildCardPromptRequest(
      instruction,
      state.lastLoadedPageRequest.text,
      state.lastLoadedPageRequest.metadata
    );
  }
  async function composeActionPrompt(basePrompt, actionLabel) {
    if (!getSelectedText()) {
      state.selectedText = await readCurrentPageSelection(chat.getRunSourceTabId());
      if (state.selectedText) refreshSelectedTextActionState();
    }
    const text = getSelectedText();
    if (text) return { instruction: basePrompt, context: { type: 'selected_text', text } };
    if (state.lastLoadedPageRequest) return buildPageScopedRequest(basePrompt);
    if (hasPreviousAssistantResponse())
      return { instruction: basePrompt, context: { type: 'previous_response' } };
    getSelectedTextForAction(actionLabel);
    return null;
  }
  async function runSelectedTextPrompt(prompt, toolChoice, actionLabel) {
    const composed = await composeActionPrompt(prompt, actionLabel);
    if (composed === null) return false;
    activateSelectedTextActionView();
    await chat.makeApiCall(composed, toolChoice);
    return true;
  }
  async function executeSelectedTextMode(modeKey) {
    const preset = PRESET_MODES[modeKey];
    if (!preset) {
      console.warn('Unknown preset mode:', modeKey);
      return false;
    }
    const composed = await composeActionPrompt(preset.prompt, `run ${preset.label}`);
    if (composed === null) return false;
    lastUsedPreset = modeKey;
    activateSelectedTextActionView();
    loadingManager.showToast(`${preset.label} started`, 'info');
    await chat.makeApiCall(composed, 'auto');
    return true;
  }
  async function executeSelectedTextInstruction(instruction, source = 'side_panel') {
    const actionName = instruction.name || 'this prompt';
    const composed = await composeActionPrompt(instruction.content, `run ${actionName}`);
    if (composed === null) return false;
    trackInstructionUsage(instruction.id, source);
    activateSelectedTextActionView();
    await chat.makeApiCall(composed, normalizeToolChoice(instruction.tool_choice));
    return true;
  }
  async function showSiteSuggestions(url, platform = null, platformInfo = null) {
    if (!url) {
      chat.composer?.setSiteActions?.([]);
      return;
    }
    const actions = await buildSiteActions({
      url,
      platform,
      platformInfo,
      onRun: (prompt) => {
        activateSelectedTextActionView();
        chat.makeApiCall(buildPageScopedRequest(prompt));
      },
    });
    chat.composer.setSiteActions(actions);
  }
  async function executePreset(presetKey, loadingText, successText) {
    await executePresetAnalysis({
      presetKey,
      loadingText,
      successText,
      presetModes: PRESET_MODES,
      chatMainArea: refs.chatMainArea,
      oneoffInstructionArea: refs.oneoffInstructionArea,
      makeApiCall: chat.makeApiCall,
      loadingManager,
      chatUI,
      showSiteSuggestions,
    });
  }
  async function executePagePresetMode(modeKey) {
    const preset = PRESET_MODES[modeKey];
    if (!preset) {
      console.warn('Unknown preset mode:', modeKey);
      return;
    }
    executePreset(modeKey, `Generating ${preset.label}...`, `${preset.label} started`);
  }
  function pinAttachedContext() {
    const entries = [];
    const entry = (type, text, label, metadata = null, truncated = false) => ({
      type,
      text,
      metadata,
      label,
      truncated: truncated === true,
    });
    const selected = getSelectedText();
    if (selected) entries.push(entry('selected_text', selected, 'Selected text'));
    const pendingDocument = chat.composer?.getPendingDocument?.();
    if (pendingDocument)
      entries.push(
        entry(
          'document',
          pendingDocument.text,
          pendingDocument.name,
          { name: pendingDocument.name },
          pendingDocument.truncated
        )
      );
    const page = state.lastLoadedPageRequest;
    if (page)
      entries.push(
        entry(
          'page_content',
          page.text,
          page.metadata?.title || 'Page content',
          page.metadata,
          page.truncated
        )
      );
    const added = chat.composer?.pinContexts?.(entries) || 0;
    if (added > 0)
      loadingManager.showToast(
        `${added} source${added === 1 ? '' : 's'} pinned for this session. Unpin from the context tray.`,
        'info'
      );
    else if (entries.length === 0)
      loadingManager.showToast('Attach a page, selection, or document before pinning.', 'warning');
    else
      loadingManager.showToast(
        'Those sources are already pinned or the pin limit is reached.',
        'info'
      );
  }
  async function getSavedSkillProcedure(name) {
    if (!name) return null;
    const response = await queryBackground({ action: 'getSkillContent', name }, null);
    return readWorkflowProcedure(response?.content?.instructions || '');
  }
  function openSaveWorkflowSkillDialog({ instruction, runId }) {
    const toolsUsed = Array.from(chat.toolsUsedByRun.get(runId) || []);
    const procedure = (runId && chat.proceduresByRunId.get(runId)) || null;
    const procedurePreview = procedure ? summarizeWorkflowProcedure(procedure) : null;
    const draft = buildWorkflowSkillDraft({ instruction, toolsUsed });
    openWorkflowSkillDialog({
      host: refs.inputArea,
      draft,
      procedurePreview,
      permissionPreview: formatPermissionPreview({ toolsUsed, procedure }),
      onSave: async (current) => {
        const built = buildWorkflowSkillMarkdown(current, {
          procedure: current.includeProcedure ? procedure : null,
        });
        if (!built.valid) return { success: false, error: built.error };
        const response = await saveSkillMessage(built.skillMd);
        if (response?.success)
          loadingManager.showToast(
            `Saved skill "${response.name}"${response.updated ? ' (updated)' : ''}. Edit it in Options.`,
            'success'
          );
        return response;
      },
      onRun: async (current, saved, runInput) => {
        const effectiveInstruction =
          String(runInput || '').trim() || 'Apply the saved skill to this conversation.';
        const runSaved = (values) =>
          chat.makeApiCall(
            { instruction: effectiveInstruction },
            'auto',
            saved.name,
            undefined,
            null,
            values
          );
        if (current.includeProcedure && procedurePreview) {
          if (procedurePreview.slots.length === 0) return void (await runSaved({}));
          openProcedurePreview({
            host: refs.inputArea,
            preview: procedurePreview,
            onRun: runSaved,
            onRunWithModel: () => runSaved(),
          });
          return;
        }
        await runSaved();
      },
    });
  }
  let procedureCaptureActive = false;
  let procedureCaptureTabId = null;
  function handleProcedureRepairOffer(repair) {
    if (!repair?.skillName || !repair?.procedure) return;
    openProcedureRepairCard({
      host: refs.inputArea,
      repair,
      onUpdate: async (offer) => {
        const fetched = await queryBackground(
          { action: 'getSkillContent', name: offer.skillName },
          null
        );
        const rawMarkdown = fetched?.content?.rawMarkdown;
        if (!rawMarkdown) {
          loadingManager.showToast('Could not load the saved skill to update it.', 'error');
          return false;
        }
        const currentProcedure = readWorkflowProcedure(fetched?.content?.instructions || '');
        if (
          !currentProcedure ||
          (offer.origin && currentProcedure.origin !== offer.origin) ||
          (offer.baseCreatedAt && currentProcedure.createdAt !== offer.baseCreatedAt)
        ) {
          loadingManager.showToast(
            'This saved skill changed since the run started. Reload or re-run before updating its fast path.',
            'warning'
          );
          return false;
        }
        const replaced = replaceProcedureBlockInMarkdown(rawMarkdown, offer.procedure);
        if (!replaced.valid) {
          loadingManager.showToast(replaced.error || 'Could not update fast path.', 'error');
          return false;
        }
        const saved = await saveSkillMessage(replaced.skillMd);
        if (!saved?.success) {
          loadingManager.showToast(saved?.error || 'Could not save the updated skill.', 'error');
          return false;
        }
        loadingManager.showToast(`Updated fast path for "${saved.name}".`, 'success');
        return true;
      },
    });
  }
  function setTeachButtonState(button, active) {
    if (!button) return;
    button.setAttribute('aria-pressed', String(active));
    button.title = active
      ? 'Stop recording and save this workflow as a reusable skill'
      : 'Record clicks and fields locally (no values saved) to teach a zero-LLM fast path';
    const label = button.querySelector?.('.sidebar-label');
    if (label) label.textContent = active ? 'Stop teaching' : 'Teach';
  }
  async function toggleProcedureCapture(button = refs.teachProcedureButton) {
    if (!procedureCaptureActive) {
      const started = await queryBackground({ action: 'startProcedureCapture' }, null);
      if (!started?.success) {
        loadingManager.showToast(
          started?.error || 'Could not start recording on this page.',
          'error'
        );
        return;
      }
      procedureCaptureActive = true;
      procedureCaptureTabId = Number.isInteger(started.tabId) ? started.tabId : null;
      setTeachButtonState(button, true);
      loadingManager.showToast(
        'Recording clicks and fields locally — no typed values or passwords are saved. Click Stop teaching when done.',
        'info'
      );
      return;
    }
    const captureTabId = procedureCaptureTabId;
    procedureCaptureActive = false;
    procedureCaptureTabId = null;
    setTeachButtonState(button, false);
    const stopped = await queryBackground(
      captureTabId != null
        ? { action: 'stopProcedureCapture', tabId: captureTabId }
        : { action: 'stopProcedureCapture' },
      null
    );
    if (!stopped?.success || !stopped.procedure) {
      loadingManager.showToast(
        stopped?.error || 'No replayable steps were captured.',
        stopped?.reason === 'sensitive_step' ? 'warning' : 'info'
      );
      return;
    }
    const procedure = stopped.procedure;
    const procedurePreview = summarizeWorkflowProcedure(procedure);
    const hostLabel = (() => {
      try {
        return new URL(procedure.origin).hostname.replace(/^www\./, '');
      } catch (_) {
        return 'this site';
      }
    })();
    const draft = buildWorkflowSkillDraft({
      instruction: `Replay recorded workflow on ${hostLabel}.`,
      description: `Recorded fast path (${procedure.steps.length} steps) on ${hostLabel}.`,
      toolsUsed: procedure.steps.map((step) => step.tool),
    });
    openWorkflowSkillDialog({
      host: refs.inputArea,
      draft,
      procedurePreview,
      permissionPreview: formatPermissionPreview({
        toolsUsed: draft.tools,
        procedure,
      }),
      onSave: async (current) => {
        const built = buildWorkflowSkillMarkdown(current, {
          procedure: current.includeProcedure ? procedure : null,
        });
        if (!built.valid) return { success: false, error: built.error };
        const response = await saveSkillMessage(built.skillMd);
        if (response?.success)
          loadingManager.showToast(
            `Saved workflow "${response.name}"${response.updated ? ' (updated)' : ''}.`,
            'success'
          );
        return response;
      },
      onRun: async (current, saved, runInput) => {
        const effectiveInstruction =
          String(runInput || '').trim() || draft.instructions || 'Run the saved workflow.';
        const runSaved = (values) =>
          chat.makeApiCall(
            { instruction: effectiveInstruction },
            'auto',
            saved.name,
            undefined,
            null,
            values
          );
        if (current.includeProcedure && procedurePreview) {
          if (procedurePreview.slots.length === 0) return void (await runSaved({}));
          openProcedurePreview({
            host: refs.inputArea,
            preview: procedurePreview,
            onRun: runSaved,
            onRunWithModel: () => runSaved(),
          });
          return;
        }
        await runSaved();
      },
    });
  }
  async function sendComposerPrompt(instruction, actionLabel) {
    if (instruction && typeof instruction === 'object' && instruction.request) {
      const replay = instruction.request;
      if (replay && replay.promptRequest && replay.mediaData)
        await chat.makeApiCallWithMedia(replay.promptRequest, replay.mediaData, 'auto');
      else await chat.makeApiCall(replay, 'auto');
      return;
    }
    if (actionLabel === 'continue' && hasConversation()) {
      await chat.makeApiCall({ instruction, context: { type: 'previous_response' } }, 'auto');
      return;
    }
    await runSelectedTextPrompt(instruction, 'auto', actionLabel);
  }
  return {
    activateSelectedTextActionView,
    refreshSelectedTextActionState,
    clearSelectedTextState,
    getSelectedText,
    applySelectedTextContext,
    buildPageScopedRequest,
    runSelectedTextPrompt,
    executeSelectedTextMode,
    executeLastSelectedMode: () => executeSelectedTextMode(lastUsedPreset),
    executeLastPageMode: () => executePagePresetMode(lastUsedPreset),
    executeSelectedTextInstruction,
    executePagePresetMode,
    showSiteSuggestions,
    pinAttachedContext,
    getSavedSkillProcedure,
    openSaveWorkflowSkillDialog,
    handleProcedureRepairOffer,
    toggleProcedureCapture,
    sendComposerPrompt,
    hasConversation,
    hasPreviousAssistantResponse,
  };
}
