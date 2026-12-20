/**
 * @fileoverview Pure decision helpers for preserving composer drafts and
 * attachments across rejected sends, setup failures, duplicate submissions,
 * asynchronous run failures, and edits typed while a send is resolving.
 * @module ChatDraftPreservation
 */

/**
 * Whether a submitted input value can be cleared after the run is accepted.
 * An edit typed while the send was still resolving stays in the composer.
 * @param {string} currentValue - Current input field value.
 * @param {string} submittedValue - Value captured when the user sent.
 * @returns {boolean}
 */
export function shouldClearSubmittedInput(currentValue, submittedValue) {
  const submitted = typeof submittedValue === 'string' ? submittedValue : '';
  if (!submitted.trim()) return false;
  return String(currentValue || '') === submitted;
}

/**
 * Decide what to restore after a failed send without overwriting newer edits
 * or attachments the user added later.
 * @param {object} input
 * @param {object|null} input.draft - { text, mediaData, document } captured at send.
 * @param {string} input.currentInputValue - Current composer input value.
 * @param {object|null} input.currentMedia - Currently attached media, if any.
 * @param {object|null} input.currentDocument - Currently attached document, if any.
 * @returns {{restoreInput: boolean, restoreMedia: boolean, restoreDocument: boolean}}
 */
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

/**
 * Capture the composer draft relevant to one send attempt.
 * @param {object} input
 * @param {string} [input.text]
 * @param {object|null} [input.mediaData]
 * @param {object|null} [input.document]
 * @returns {{text: string, mediaData: object|null, document: object|null}|null}
 */
export function createSubmissionDraft({ text = '', mediaData = null, document = null } = {}) {
  const normalizedText = typeof text === 'string' ? text : '';
  const hasMedia = Boolean(mediaData && typeof mediaData === 'object');
  const hasDocument = Boolean(document && typeof document === 'object');
  if (!normalizedText.trim() && !hasMedia && !hasDocument) return null;
  return {
    text: normalizedText,
    mediaData: hasMedia ? mediaData : null,
    document: hasDocument ? document : null,
  };
}
