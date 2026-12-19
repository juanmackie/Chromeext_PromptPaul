/**
 * @fileoverview Act action receipt precedence and unexpected navigation.
 * @module actActionSupport.test
 */

import { describe, expect, it } from 'vitest';
import { buildPageActionReceipt } from '../src/act/ActActionSupport.js';

describe('buildPageActionReceipt', () => {
  it('overrides an executor supplied verified receipt on unexpected navigation', () => {
    const receipt = buildPageActionReceipt(
      'page_click',
      {
        actionReceipt: {
          disposition: 'delivered_verified',
          evidence: { kind: 'navigation_observed' },
        },
      },
      null,
      null,
      true,
      true
    );

    expect(receipt).toEqual({
      disposition: 'delivered_unverified',
      evidence: { kind: 'page_changed_during_action', changed: true },
    });
  });
});
