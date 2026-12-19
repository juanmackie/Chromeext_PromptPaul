/**
 * @fileoverview Background run liveness classification.
 * @module runState.test
 */

import { describe, expect, it } from 'vitest';
import { isLiveRunStatus } from '../src/utils/runState.js';

describe('background run liveness', () => {
  it('treats background lifecycle statuses as live', () => {
    for (const status of ['ready', 'running', 'streaming', 'executing_tool', 'stopping']) {
      expect(isLiveRunStatus(status)).toBe(true);
    }
  });

  it('treats ended, paused, unknown, and missing statuses as non-live', () => {
    for (const status of [
      'complete',
      'error',
      'aborted',
      'stopped',
      'paused',
      'bogus',
      undefined,
    ]) {
      expect(isLiveRunStatus(status)).toBe(false);
    }
  });
});
