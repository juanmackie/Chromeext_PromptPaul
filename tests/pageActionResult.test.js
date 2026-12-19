/**
 * @fileoverview Model-facing page action results omit internal element identity.
 * @module pageActionResult.test
 */

import { describe, expect, it } from 'vitest';
import { serializePageActionResult } from '../src/utils/pageActionResult.js';

describe('serializePageActionResult', () => {
  it('omits the internal domId from the focused element while keeping it in the source', () => {
    const result = {
      success: true,
      result: {
        snapshot: {
          snapshotId: 'snap-1',
          elements: [],
          focusedElement: {
            index: 0,
            tag: 'input',
            role: 'textbox',
            name: 'email',
            domId: 'user-secret-id-123',
            label: 'Email',
          },
        },
      },
    };

    const serialized = JSON.parse(serializePageActionResult(result));
    expect(serialized.result.snapshot.focusedElement).toEqual({
      index: 0,
      tag: 'input',
      role: 'textbox',
      name: 'email',
      label: 'Email',
    });
    expect(serialized.result.snapshot.focusedElement.domId).toBeUndefined();
    expect(result.result.snapshot.focusedElement.domId).toBe('user-secret-id-123');
  });
});
