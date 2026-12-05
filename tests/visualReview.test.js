/**
 * @fileoverview Coverage for the visual-review gate: only an appearance question
 * on a vision-capable model attaches a page screenshot, and unusable captures
 * are dropped instead of throwing.
 * @module visualReview
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  VISUAL_REVIEW_MAX_CHARS,
  buildPageScreenshotMedia,
  promptRequestsVisualReview,
  shouldCaptureVisualReview,
} from '../src/chat/VisualReview.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('promptRequestsVisualReview', () => {
  it('detects questions about how the page looks', () => {
    const asks = [
      'Does this page look right?',
      'Does this look broken to you',
      'Review the layout of this page',
      'Can you visually check the spacing here',
      'Take a screenshot and tell me what is off',
      'Why is the header misaligned?',
      'The button looks weird on mobile',
      'How does the design look on a narrow window?',
      'Fix the contrast in the sidebar',
    ];
    for (const ask of asks) {
      expect(promptRequestsVisualReview(ask), ask).toBe(true);
    }
  });

  it('accepts a structured prompt request', () => {
    expect(
      promptRequestsVisualReview({ instruction: 'Check the alignment', context: { type: 'media' } })
    ).toBe(true);
  });

  it('ignores content questions and empty input', () => {
    const notVisual = [
      'Summarize this page',
      'What does the article say about pricing?',
      'Translate this paragraph to French',
      'Rewrite the selected text more formally',
      '',
      '   ',
      null,
      undefined,
      42,
      { context: { type: 'page_content' } },
    ];
    for (const prompt of notVisual) {
      expect(promptRequestsVisualReview(prompt), String(prompt)).toBe(false);
    }
  });
});

describe('shouldCaptureVisualReview', () => {
  it('captures a visual-review question on a vision-capable model', () => {
    expect(
      shouldCaptureVisualReview({
        promptRequest: 'Does this page look right?',
        modelName: 'gpt-4o',
      })
    ).toBe(true);
  });

  it('skips a text-only model without an error path', () => {
    expect(
      shouldCaptureVisualReview({
        promptRequest: 'Does this page look right?',
        modelName: 'gpt-3.5-turbo',
      })
    ).toBe(false);
    expect(
      shouldCaptureVisualReview({ promptRequest: 'Does this page look right?', modelName: '' })
    ).toBe(false);
    expect(shouldCaptureVisualReview({ promptRequest: 'Does this page look right?' })).toBe(false);
  });

  it('skips a vision model that was asked a content question', () => {
    expect(
      shouldCaptureVisualReview({
        promptRequest: 'Summarize this page',
        modelName: 'claude-3-sonnet',
      })
    ).toBe(false);
  });

  it('never adds a screenshot over media the user attached', () => {
    expect(
      shouldCaptureVisualReview({
        promptRequest: 'Does this page look right?',
        mediaData: { type: 'image', mimeType: 'image/png', base64: 'abc' },
        modelName: 'gpt-4o',
      })
    ).toBe(false);
  });
});

describe('buildPageScreenshotMedia', () => {
  it('builds image media from a capture', async () => {
    const media = await buildPageScreenshotMedia('data:image/png;base64,iVBORw0KGgo=');
    expect(media).toEqual({
      type: 'image',
      mimeType: 'image/png',
      base64: 'iVBORw0KGgo=',
      name: 'Page screenshot',
    });
  });

  it('returns null for anything that is not a base64 image', async () => {
    for (const capture of [
      undefined,
      null,
      '',
      'https://example.test/page.png',
      'data:text/plain;base64,abc',
      'data:image/png,abc',
      42,
    ]) {
      expect(await buildPageScreenshotMedia(capture)).toBeNull();
    }
  });

  it('drops an oversized capture instead of sending it', async () => {
    // No image decoder in this environment, so the re-encode path stays
    // unavailable and the hard ceiling must reject the payload.
    const oversized = `data:image/png;base64,${'A'.repeat(VISUAL_REVIEW_MAX_CHARS + 4)}`;
    expect(await buildPageScreenshotMedia(oversized)).toBeNull();
  });

  it('keeps a capture that fits inside the ceiling', async () => {
    const fits = `data:image/png;base64,${'A'.repeat(VISUAL_REVIEW_MAX_CHARS - 4)}`;
    const media = await buildPageScreenshotMedia(fits);
    expect(media?.mimeType).toBe('image/png');
  });
});
