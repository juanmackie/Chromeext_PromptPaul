/** @fileoverview Pure decision helpers for preserving and restoring composer drafts across runs. */
/** @module ChatDraftPreservation */
export function shouldClearSubmittedInput(currentValue, submittedValue) {
  const submitted = typeof submittedValue === 'string' ? submittedValue : '';
  return Boolean(submitted.trim()) && String(currentValue || '') === submitted;
}
export function planDraftRestoration({
  draft = null,
  currentInputValue = '',
  currentMedia = null,
  currentDocument = null,
} = {}) {
  const text = typeof draft?.text === 'string' ? draft.text : '';
  return {
    restoreInput: Boolean(text.trim()) && String(currentInputValue || '').trim() === '',
    restoreMedia: Boolean(draft?.mediaData) && !currentMedia,
    restoreDocument: Boolean(draft?.document) && !currentDocument,
  };
}
export function createSubmissionDraft({ text = '', mediaData = null, document = null } = {}) {
  const normalizedText = typeof text === 'string' ? text : '';
  const media = mediaData && typeof mediaData === 'object' ? mediaData : null;
  const doc = document && typeof document === 'object' ? document : null;
  if (!normalizedText.trim() && !media && !doc) return null;
  return { text: normalizedText, mediaData: media, document: doc };
}
