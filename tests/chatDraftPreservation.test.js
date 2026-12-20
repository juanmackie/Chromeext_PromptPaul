/**
 * @fileoverview Draft preservation decisions for rejected sends, duplicate
 * sends, asynchronous failures, and later edits.
 * @module chatDraftPreservation.test
 */

import { describe, expect, it } from 'vitest';
import {
  createSubmissionDraft,
  planDraftRestoration,
  shouldClearSubmittedInput,
} from '../src/chat/ChatDraftPreservation.js';

describe('submission draft preservation', () => {
  it('captures text, media, and document references without cloning content', () => {
    const mediaData = { type: 'image', base64: 'abc', previewUrl: 'blob:preview' };
    const document = { name: 'notes.txt', text: 'line one' };
    expect(createSubmissionDraft({ text: 'Summarize', mediaData, document })).toEqual({
      text: 'Summarize',
      mediaData,
      document,
    });
    expect(createSubmissionDraft({ text: '   ' })).toBeNull();
    expect(createSubmissionDraft({ document })).toEqual({
      text: '',
      mediaData: null,
      document,
    });
  });

  it('clears the input only when it still equals the submitted value', () => {
    expect(shouldClearSubmittedInput('Summarize this', 'Summarize this')).toBe(true);
    expect(shouldClearSubmittedInput('Edited later text', 'Summarize this')).toBe(false);
    expect(shouldClearSubmittedInput('', 'Summarize this')).toBe(false);
    expect(shouldClearSubmittedInput('', '')).toBe(false);
  });

  it('restores nothing over newer edits or newly attached context', () => {
    const draft = {
      text: 'Original request',
      mediaData: { type: 'image', base64: 'abc' },
      document: { name: 'old.txt', text: 'old' },
    };
    expect(
      planDraftRestoration({
        draft,
        currentInputValue: '',
        currentMedia: null,
        currentDocument: null,
      })
    ).toEqual({ restoreInput: true, restoreMedia: true, restoreDocument: true });

    // Later edits and replacements stay untouched.
    expect(
      planDraftRestoration({
        draft,
        currentInputValue: '  A later edit  ',
        currentMedia: { type: 'image', base64: 'new' },
        currentDocument: { name: 'new.txt', text: 'new' },
      })
    ).toEqual({ restoreInput: false, restoreMedia: false, restoreDocument: false });
  });

  it('restores only the missing parts of the failed send', () => {
    const draft = {
      text: 'Keep me',
      mediaData: null,
      document: { name: 'notes.txt', text: 'body' },
    };
    expect(
      planDraftRestoration({
        draft,
        currentInputValue: '',
        currentMedia: null,
        currentDocument: { name: 'notes.txt', text: 'body' },
      })
    ).toEqual({ restoreInput: true, restoreMedia: false, restoreDocument: false });
  });
});
