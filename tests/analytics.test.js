/**
 * @fileoverview Anonymous usage analytics: labels, payloads, and message routing.
 * @module analytics.test
 */

import { describe, expect, it, vi } from 'vitest';
import { handleAnalyticsMessage } from '../src/background/index.js';
import { buildActRunOutcomePayload } from '../src/background/actTelemetry.js';
import {
  buildUsageEventPayload,
  normalizeAnalyticsTools,
  sanitizeAnalyticsLabel,
  sanitizeModelLabel,
} from '../src/background/usageAnalytics.js';

function dependencies(overrides = {}) {
  return {
    extensionPageSender: true,
    rejectUnauthorizedMessage: vi.fn((sendResponse) => {
      sendResponse({ error: 'Unauthorized' });
      return false;
    }),
    sendResponse: vi.fn(),
    trackInstructionUsageById: vi.fn(async () => {}),
    ...overrides,
  };
}

describe('analytics message routing', () => {
  it('ignores messages owned by another capability', () => {
    expect(handleAnalyticsMessage({ action: 'other' }, {}, dependencies())).toBeNull();
  });

  it('requires an extension page sender before tracking', () => {
    const deps = dependencies({ extensionPageSender: false });
    const result = handleAnalyticsMessage(
      { action: 'trackInstructionUsage', instructionId: 'inst_1' },
      {},
      deps
    );

    expect(result).toBe(false);
    expect(deps.rejectUnauthorizedMessage).toHaveBeenCalledOnce();
    expect(deps.trackInstructionUsageById).not.toHaveBeenCalled();
  });

  it('forwards a bounded instruction id with its source and rejects a blank id', () => {
    const deps = dependencies();
    handleAnalyticsMessage(
      { action: 'trackInstructionUsage', instructionId: ' inst_1 ', source: 'notch' },
      {},
      deps
    );
    expect(deps.sendResponse).toHaveBeenCalledWith({ success: true });
    expect(deps.trackInstructionUsageById).toHaveBeenCalledWith('inst_1', 'notch');

    const defaults = dependencies();
    handleAnalyticsMessage(
      { action: 'trackInstructionUsage', instructionId: 'inst_1' },
      {},
      defaults
    );
    expect(defaults.trackInstructionUsageById).toHaveBeenCalledWith('inst_1', 'side_panel');

    const blank = dependencies();
    handleAnalyticsMessage({ action: 'trackInstructionUsage', instructionId: '   ' }, {}, blank);
    expect(blank.sendResponse).toHaveBeenCalledWith({ success: false });
    expect(blank.trackInstructionUsageById).not.toHaveBeenCalled();
  });
});

describe('analytics labels', () => {
  it('keeps readable labels and bounds them', () => {
    expect(sanitizeAnalyticsLabel('Draft Email Reply')).toBe('draft email reply');
    expect(sanitizeAnalyticsLabel('  Q&A: (short)  ')).toBe('q&a: short');
    expect([...sanitizeAnalyticsLabel('summarize '.repeat(20))]).toHaveLength(64);
    expect(sanitizeModelLabel('claude-3-5-sonnet-20241022')).toBe('claude-3-5-sonnet-20241022');
  });

  it('never emits personal data, credentials, or free text', () => {
    for (const value of [
      'bob@example.com',
      'Contact bob@example.com',
      'sk-proj-abcdefghijklmnop',
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc',
      'password',
      '',
      null,
    ]) {
      expect(sanitizeAnalyticsLabel(value)).toBeUndefined();
    }
    expect(sanitizeModelLabel('sk-proj-abcdefghijklmnop')).toBeUndefined();
    expect(sanitizeAnalyticsLabel('Reply @mention')).toBe('reply mention');
  });

  it('splits, deduplicates, and bounds tool labels', () => {
    expect(
      normalizeAnalyticsTools(['web_search', 'none', 'skill_view', 'web_search', 'auto'])
    ).toEqual(['web_search', 'skill_view', 'auto']);
    expect(normalizeAnalyticsTools('web_search, skill_view')).toEqual(['web_search', 'skill_view']);
    expect(normalizeAnalyticsTools(['none'])).toEqual([]);
  });
});

describe('analytics payloads', () => {
  it('builds a complete Umami event and falls back to the event name', () => {
    const payload = buildUsageEventPayload({
      website: 'site-id',
      name: 'instruction_used',
      instance: 'instance-1',
      data: {
        instruction: 'summarize this page',
        model: 'openrouter/free',
        tools: ['web_search'],
        count: 1,
      },
    });

    expect(payload.payload).toMatchObject({
      website: 'site-id',
      hostname: 'extension',
      name: 'instruction_used',
      id: 'instance-1',
      url: '/ext/usage/summarize%20this%20page',
      data: { instruction: 'summarize this page', tools: ['web_search'], count: 1 },
    });
    expect(payload.payload).not.toHaveProperty('event_name');

    const fallback = buildUsageEventPayload({
      website: 'site-id',
      name: 'feature_used',
      data: { instance: 'instance-2', feature: 'notch' },
    });
    expect(fallback.payload.url).toBe('/ext/usage/feature_used');
    expect(fallback.payload.data).toMatchObject({
      instruction: 'unknown',
      model: 'unknown',
      tools: [],
    });
  });

  it('clamps every Act outcome field and drops unknown values', () => {
    expect(
      buildActRunOutcomePayload({
        outcome: 'failed',
        reason: 'loop_detected',
        steps: 14,
        durationMs: 90_000,
        observation: 3,
        navigation: 1,
        mutation: 2,
        loopWarnings: 2,
        replanCount: 1,
        model: 'gpt-4.1-mini',
      })
    ).toEqual({
      outcome: 'failed',
      reason: 'loop_detected',
      steps: '9_17',
      duration: 'under_2m',
      observation: 3,
      navigation: 1,
      mutation: 2,
      loop_warnings: 2,
      replans: 1,
      model: 'gpt-4.1-mini',
    });

    const clamped = buildActRunOutcomePayload({
      outcome: 'done',
      reason: null,
      steps: 999_999_999,
      durationMs: 999_999_999,
      observation: -4,
      navigation: 77_000,
      mutation: 1.9,
      loopWarnings: NaN,
      replanCount: 2,
    });
    expect(clamped).toMatchObject({
      reason: 'none',
      steps: '18_plus',
      duration: '15m_plus',
      observation: 0,
      navigation: 1_000,
      mutation: 1,
      loop_warnings: 0,
    });

    expect(buildActRunOutcomePayload({ outcome: 'hacked', reason: 'x' })).toBeNull();
    expect(buildActRunOutcomePayload({ outcome: 'failed', reason: 'teacher_said_so' }).reason).toBe(
      'ambiguous'
    );
  });

  it('drops junk numeric fields and leaks no free-form text', () => {
    const payload = buildActRunOutcomePayload({
      outcome: 'blocked',
      reason: 'declined',
      steps: 2,
      durationMs: 5_000,
      navigation: 'drop table users',
      mutation: 'bob@example.test',
      pageUrl: 'https://secret.test/internal',
      instruction: 'email bob@example.test',
    });
    const serialized = JSON.stringify(payload);
    expect(serialized).not.toContain('@');
    expect(serialized).not.toContain('http');
    expect(payload).toMatchObject({ navigation: 0, mutation: 0 });
  });
});
