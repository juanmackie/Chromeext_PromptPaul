/**
 * @fileoverview YouTube quick-action prompt: playback position handling.
 * @module chatActionCards.test
 */

import { describe, expect, it } from 'vitest';
import { createYouTubeCurrentMomentPrompt } from '../src/chat/ChatActionCards.js';

describe('YouTube current-moment prompt', () => {
  it('names the timestamp for a known playback position', () => {
    const prompt = createYouTubeCurrentMomentPrompt({
      adapterPayload: { title: 'Demo video', currentTimeSeconds: 75 },
    });
    expect(prompt).toContain('at 1:15 (75 seconds)');
  });

  it('omits the timestamp when no playback position is available', () => {
    for (const currentTimeSeconds of [null, undefined, Number.NaN]) {
      const prompt = createYouTubeCurrentMomentPrompt({
        adapterPayload: { title: 'Demo video', currentTimeSeconds },
      });
      expect(prompt).not.toContain('0:00');
      expect(prompt).not.toContain('seconds)');
      expect(prompt).toContain('Explain what is happening in the YouTube video "Demo video"');
    }
  });
});
