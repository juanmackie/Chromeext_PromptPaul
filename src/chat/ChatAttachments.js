/** @fileoverview Composer attachments and draft lifecycle: pasted images, media */
/** @module ChatAttachments */
import { loadingManager } from '../../loadingManager.js';
import {
  createSubmissionDraft,
  planDraftRestoration,
  shouldClearSubmittedInput,
} from './ChatDraftPreservation.js';
import { chatComposer } from './ChatComposer.js';
import { MediaType } from './ChatMedia.js';
import { getChatMedia } from './ChatLazy.js';
import { callSafely } from './ChatDom.js';
export function createAttachmentsController(chat) {
  const { refs, streamState, chatUI } = chat;
  let currentAttachmentPreviewUrl = null;
  let appliedChatAreaReservedHeight = -1;
  function syncChatAreaHeight() {
    if (!refs.inputArea) return;
    const height = refs.inputArea.offsetHeight;
    if (height === appliedChatAreaReservedHeight) return;
    appliedChatAreaReservedHeight = height;
    document.documentElement.style.setProperty('--chat-input-area-height', `${height}px`);
  }
  function revokeAttachmentPreviewUrl() {
    if (currentAttachmentPreviewUrl && currentAttachmentPreviewUrl.startsWith('blob:'))
      URL.revokeObjectURL(currentAttachmentPreviewUrl);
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
    callSafely(URL.revokeObjectURL, previewUrl);
  }
  function restoreDraftRecord(draft) {
    if (!draft) return null;
    const plan = planDraftRestoration({
      draft,
      currentInputValue: refs.userInput?.value || '',
      currentMedia: streamState.getMediaData(),
      currentDocument: chat.composer?.getPendingDocument?.() || null,
    });
    if (plan.restoreInput) {
      refs.userInput.value = draft.text;
      refs.userInput.dispatchEvent(new Event('input', { bubbles: true }));
    }
    if (plan.restoreMedia) setCurrentMediaData(draft.mediaData);
    if (plan.restoreDocument) chat.composer?.setPendingDocument?.(draft.document);
    syncChatAreaHeight();
    return plan;
  }
  function commitSubmittedDraft(runId, draft) {
    if (!draft) return;
    const entry = { ...draft, runId };
    if (draft.text && shouldClearSubmittedInput(refs.userInput?.value || '', draft.text)) {
      refs.userInput.value = '';
      refs.userInput.dispatchEvent(new Event('input', { bubbles: true }));
    }
    if (draft.mediaData && streamState.getMediaData() === draft.mediaData) {
      streamState.clearMediaData();
      chatUI.clearAttachmentPreview();
      syncChatAreaHeight();
    }
    if (draft.document && chat.composer?.getPendingDocument?.() === draft.document)
      chat.composer.beginDocumentSend();
    if (runId) {
      chat.submittedDrafts.set(runId, entry);
      while (chat.submittedDrafts.size > 8)
        chat.submittedDrafts.delete(chat.submittedDrafts.keys().next().value);
    }
  }
  function finalizeSubmittedDraft(runId, outcome) {
    const draft = chat.submittedDrafts.get(runId);
    if (!draft) return;
    chat.submittedDrafts.delete(runId);
    if (outcome === 'error') {
      const plan = restoreDraftRecord(draft);
      if (!plan?.restoreMedia) releaseDraftPreviewUrl(draft);
      return;
    }
    releaseDraftPreviewUrl(draft);
  }
  function clearSubmittedDrafts() {
    for (const draft of chat.submittedDrafts.values()) releaseDraftPreviewUrl(draft);
    chat.submittedDrafts.clear();
  }
  function handleAttachmentRemove() {
    clearCurrentMediaData();
    loadingManager.showToast('Pasted image attachment removed', 'info');
  }
  function setCurrentMediaData(data) {
    if (!data?.previewUrl || data.previewUrl !== currentAttachmentPreviewUrl)
      revokeAttachmentPreviewUrl();
    streamState.setMediaData(data);
    currentAttachmentPreviewUrl = data?.previewUrl || null;
    if (data && data.source === 'clipboard')
      chatUI.setAttachmentPreview(data, handleAttachmentRemove);
    else chatUI.clearAttachmentPreview();
    syncChatAreaHeight();
  }
  async function handleUserInputPaste(event) {
    const clipboardData = event.clipboardData;
    if (!clipboardData || refs.userInput.disabled) return;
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
      const fileName = imageFile.name?.trim() || 'Pasted image';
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
  if (typeof ResizeObserver === 'function' && refs.inputArea)
    new ResizeObserver(() => syncChatAreaHeight()).observe(refs.inputArea);
  const inputExpandToggle = document.getElementById('input-expand-toggle');
  const inputExpandIcon = inputExpandToggle?.querySelector('.material-symbols-outlined');
  if (inputExpandToggle && refs.inputArea && refs.userInput) {
    const setInputExpanded = (expanded) => {
      refs.inputArea.classList.toggle('input-area-expanded', expanded);
      inputExpandToggle.setAttribute('aria-expanded', String(expanded));
      const label = expanded ? 'Collapse prompt input' : 'Expand prompt input';
      inputExpandToggle.title = label;
      inputExpandToggle.setAttribute('aria-label', label);
      if (inputExpandIcon)
        inputExpandIcon.textContent = expanded ? 'close_fullscreen' : 'open_in_full';
      syncChatAreaHeight();
    };
    inputExpandToggle.addEventListener('click', () => {
      const expanded = !refs.inputArea.classList.contains('input-area-expanded');
      setInputExpanded(expanded);
      refs.userInput.focus();
    });
  }
  refs.userInput?.addEventListener('paste', handleUserInputPaste);
  const dropOverlay = document.getElementById('drop-overlay');
  const showDropOverlay = () => dropOverlay?.classList.remove('hidden');
  const hideDropOverlay = () => dropOverlay?.classList.add('hidden');
  document.addEventListener('dragenter', (e) => {
    e.preventDefault();
    showDropOverlay();
  });
  document.addEventListener('dragover', (e) => e.preventDefault());
  document.addEventListener('dragleave', (e) => {
    if (!e.relatedTarget || e.relatedTarget === document.documentElement) hideDropOverlay();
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
      const drop = chatComposer.resolveDocumentDrop(plans);
      if (drop.limitMessage) chatUI.addMessage('System', drop.limitMessage);
      if (drop.attach) chat.composer.setPendingDocument(drop.attach);
      for (const plan of plans) {
        if (plan.kind === 'invalid') {
          chatUI.addMessage('System', `❌ ${plan.error}`);
          continue;
        }
        if (plan.kind !== 'media') continue;
        chatUI.addMediaPreview(plan.mediaData);
        setCurrentMediaData(plan.mediaData);
        const pendingDoc = chat.composer.getPendingDocument();
        const draft = createSubmissionDraft({
          mediaData: streamState.getMediaData(),
          document: pendingDoc,
        });
        void chat.makeApiCallWithMedia(
          chat.buildMediaPromptRequest(plan.instruction, pendingDoc),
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
  return {
    syncChatAreaHeight,
    clearCurrentMediaData,
    setCurrentMediaData,
    restoreDraftRecord,
    commitSubmittedDraft,
    finalizeSubmittedDraft,
    clearSubmittedDrafts,
  };
}
