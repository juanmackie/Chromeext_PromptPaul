/**
 * @fileoverview Manual-step classification from observed page signals.
 * @module actOutcome.test
 */

import { describe, expect, it } from 'vitest';
import {
  deriveActOutcome,
  getActManualBlockReason,
  recordActOutcomeResult,
} from '../src/act/ActOutcome.js';
import { createPageFrameSnapshots } from '../src/act/PageFrameSnapshots.js';

const snapshot = (overrides = {}) => ({
  url: 'https://example.test/form',
  title: 'Example',
  content: '',
  elements: [],
  ...overrides,
});

describe('getActManualBlockReason', () => {
  it('reports a sign-in wall from a password field and a sign-in control', () => {
    expect(
      getActManualBlockReason(
        snapshot({
          elements: [
            { type: 'password', label: 'Password' },
            { tag: 'button', label: 'Sign in' },
          ],
        })
      )
    ).toBe('sign_in_required');
  });

  it('reports a CAPTCHA only from challenge evidence, not from the bare word', () => {
    // A guide that talks about CAPTCHAs is not a challenge.
    expect(
      getActManualBlockReason(snapshot({ content: 'This guide explains how CAPTCHA works.' }))
    ).toBe('needs_confirmation');
    // A generic provider frame is not challenge evidence on its own.
    expect(
      getActManualBlockReason(snapshot({ elements: [{ frameOrigin: 'https://www.google.com' }] }))
    ).toBe('needs_confirmation');

    expect(getActManualBlockReason(snapshot({ content: "I'm not a robot" }))).toBe('captcha');
    expect(getActManualBlockReason(snapshot({ content: 'Verify you are human' }))).toBe('captcha');
    expect(
      getActManualBlockReason(
        snapshot({
          elements: [{ tag: 'iframe', frameOrigin: 'https://challenges.cloudflare.com' }],
        })
      )
    ).toBe('captcha');
  });

  it('does not treat a provider-owned help page as a challenge through merged snapshots', () => {
    const { merge } = createPageFrameSnapshots();
    const providerHelp = merge('provider-help', [
      {
        frameId: 0,
        origin: 'https://www.hcaptcha.com',
        isTop: true,
        snapshot: {
          snapshotId: 'page-help',
          url: 'https://www.hcaptcha.com/help',
          title: 'Help',
          content: 'How to enable CAPTCHA',
          elements: [
            {
              index: 0,
              elementKey: 'page-help:0',
              tag: 'button',
              label: 'Learn More',
              text: 'Learn More',
            },
          ],
          regions: [],
        },
      },
    ]);
    expect(getActManualBlockReason(providerHelp)).toBe('needs_confirmation');

    const embedded = merge('embedded-challenge', [
      {
        frameId: 0,
        origin: 'https://example.test',
        isTop: true,
        snapshot: {
          snapshotId: 'page-top',
          url: 'https://example.test/form',
          title: 'Form',
          content: 'Please confirm the details.',
          elements: [],
          regions: [],
        },
      },
      {
        frameId: 3,
        origin: 'https://challenges.cloudflare.com',
        isTop: false,
        snapshot: {
          snapshotId: 'page-child',
          url: 'https://challenges.cloudflare.com/widget',
          title: 'Verify',
          content: '',
          elements: [{ index: 0, elementKey: 'page-child:0', tag: 'button', label: 'Verify' }],
          regions: [],
        },
      },
    ]);
    expect(getActManualBlockReason(embedded)).toBe('captcha');
  });

  it('accepts a completed procedure as done without a planner', () => {
    const pageActions = {
      enabled: true,
      snapshot: snapshot(),
      procedureCompleted: true,
      planner: { active: true, completedAt: null, subGoals: [{ status: 'in_progress' }] },
    };
    expect(deriveActOutcome({ pageActions }, 'complete')).toEqual({ status: 'done', reason: null });
    // A non-complete terminal or a live block still wins over the flag.
    expect(deriveActOutcome({ pageActions }, 'error')).toEqual({
      status: 'failed',
      reason: 'ambiguous',
    });
    pageActions.lastBlockReason = 'loop_detected';
    expect(deriveActOutcome({ pageActions }, 'complete')).toEqual({
      status: 'failed',
      reason: 'loop_detected',
    });
  });

  it('does not treat skipped quota items as completed work', () => {
    const pageActions = {
      enabled: true,
      snapshot: snapshot(),
      finalVerificationCompleted: true,
      lastActionReceipt: { disposition: 'delivered_verified' },
      planner: {
        active: true,
        completedAt: Date.now(),
        subGoals: [
          {
            description: 'Read articles',
            status: 'completed',
            completionEvidence: {
              disposition: 'delivered_verified',
              evidenceKind: 'snapshot_captured',
            },
          },
        ],
        quota: {
          target: 2,
          done: [
            { key: 'a', status: 'skipped' },
            { key: 'b', status: 'done' },
          ],
        },
      },
    };
    expect(deriveActOutcome({ pageActions }, 'complete')).toEqual({
      status: 'failed',
      reason: 'ambiguous',
    });
    pageActions.planner.quota.done.push({ key: 'c', status: 'done' });
    expect(deriveActOutcome({ pageActions }, 'complete')).toEqual({
      status: 'done',
      reason: null,
    });
  });
});

describe('recordActOutcomeResult', () => {
  it('does not clear a block reason for an unsatisfied wait', () => {
    const pageActions = { lastBlockReason: 'loop_detected' };
    recordActOutcomeResult(pageActions, {
      actionReceipt: {
        disposition: 'delivered_unverified',
        evidence: { kind: 'wait_condition', matched: false },
      },
    });
    expect(pageActions.lastBlockReason).toBe('loop_detected');
  });

  it('clears a block reason for a fresh snapshot', () => {
    const pageActions = { lastBlockReason: 'loop_detected', confirmationTimedOut: true };
    recordActOutcomeResult(pageActions, { snapshot: { snapshotId: 'fresh' } });
    expect(pageActions.lastBlockReason).toBeNull();
    expect(pageActions.confirmationTimedOut).toBe(false);
  });

  it('classifies loop and stall guards as loop_detected until fresh evidence', () => {
    for (const code of [
      'PAGE_ACTION_NO_PROGRESS',
      'PAGE_ACTION_REPEATED_QUERY',
      'PAGE_ACTION_SEARCH_WITHOUT_OPEN',
      'PAGE_SCROLL_NO_PROGRESS',
      'PAGE_SCROLL_STALLED',
    ]) {
      const pageActions = {};
      recordActOutcomeResult(pageActions, { error: code });
      expect(pageActions.lastBlockReason).toBe('loop_detected');
      recordActOutcomeResult(pageActions, { snapshot: { snapshotId: 'fresh' } });
      expect(pageActions.lastBlockReason).toBeNull();
    }
  });

  it('reports a blocked loop outcome that clears after a fresh inspection', () => {
    const pageActions = {
      enabled: true,
      snapshot: snapshot(),
      lastBlockReason: 'loop_detected',
    };
    expect(deriveActOutcome({ pageActions }, 'complete')).toEqual({
      status: 'failed',
      reason: 'loop_detected',
    });
    recordActOutcomeResult(pageActions, { snapshot: { snapshotId: 'fresh' } });
    expect(deriveActOutcome({ pageActions }, 'complete')).toEqual({
      status: 'done',
      reason: null,
    });
  });
});
