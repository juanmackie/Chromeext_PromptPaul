/**
 * @fileoverview Run timing summary formatting: bounded, numbers-only, and
 * honest about unavailable cost.
 * @module runTimingSummary.test
 */

import { describe, expect, it } from 'vitest';
import {
  formatDuration,
  formatRunTiming,
  MAX_TIMING_SUMMARY_CHARS,
} from '../src/chat/RunTimingSummary.js';

describe('formatDuration', () => {
  it('formats milliseconds, seconds, and minutes', () => {
    expect(formatDuration(0)).toBe('0ms');
    expect(formatDuration(820)).toBe('820ms');
    expect(formatDuration(1500)).toBe('1.5s');
    expect(formatDuration(12_400)).toBe('12s');
    expect(formatDuration(95_000)).toBe('1m 35s');
    expect(formatDuration(119_600)).toBe('2m 0s');
    expect(formatDuration(59_600)).toBe('1m 0s');
  });

  it('rejects unusable input', () => {
    expect(formatDuration(-1)).toBe('');
    expect(formatDuration('slow')).toBe('');
    expect(formatDuration(null)).toBe('');
  });
});

describe('formatRunTiming', () => {
  it('summarizes total, first token, model and tool time, calls, retries, and tokens', () => {
    const line = formatRunTiming(
      {
        totalMs: 4200,
        firstTokenMs: 1100,
        providerMs: 3000,
        toolMs: 400,
        providerCalls: 2,
        toolCalls: 1,
        retries: 1,
        failures: 0,
      },
      { usage: { inputTokens: 1204, outputTokens: 318 } }
    );
    expect(line).toBe(
      '4.2s total · 1.1s to first token · 3.0s model · 400ms tools · 2 model calls · 1 retry · 1.2k in / 318 out tokens'
    );
  });

  it('omits unknown fields and never invents a cost', () => {
    const line = formatRunTiming({ totalMs: 900, providerCalls: 1 });
    expect(line).toBe('900ms total · 1 model call');
    expect(line).not.toContain('$');
    expect(formatRunTiming(null)).toBe('');
    expect(formatRunTiming({})).toBe('');
  });

  it('reports provider cost only when the usage payload carries one', () => {
    expect(
      formatRunTiming({ totalMs: 1000 }, { usage: { inputTokens: 1000, outputTokens: 10 } })
    ).toBe('1.0s total · 1k in / 10 out tokens');
    expect(
      formatRunTiming(
        { totalMs: 1000 },
        { usage: { inputTokens: 10, outputTokens: 1, cost: 0.0123, currency: 'USD' } }
      )
    ).toBe('1.0s total · 10 in / 1 out tokens · USD 0.0123');
    expect(formatRunTiming({ totalMs: 1000 }, { usage: { inputTokens: 10 } })).not.toContain('USD');
  });

  it('reports a cost only when the caller supplies a real amount', () => {
    const line = formatRunTiming({ totalMs: 1000 }, null, { amount: 0.0123 });
    expect(line).toContain('USD 0.0123');
    expect(formatRunTiming({ totalMs: 1000 }, null, { amount: Number.NaN })).toBe('1.0s total');
  });

  it('stays bounded for extreme counts', () => {
    const line = formatRunTiming({
      totalMs: 123_456_789,
      firstTokenMs: 1,
      providerMs: 99_999,
      toolMs: 12,
      providerCalls: 1234,
      toolCalls: 999,
      retries: 77,
      failures: 3,
    });
    expect(line.length).toBeLessThanOrEqual(MAX_TIMING_SUMMARY_CHARS);
    expect(line).toContain('retries');
  });
});
