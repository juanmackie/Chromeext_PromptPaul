/**
 * @fileoverview One-line, local-only timing summary for a finished run:
 * total, first visible answer token, model and tool time, call/retry/failure
 * counts, and token usage when the provider reported it. Numbers only; no
 * prompt, page, model text, endpoint, or credential ever enters the line.
 *
 * Token usage and cost describe the final model turn, not the whole run: the
 * timing counters are cumulative, but providers report usage per call and a
 * multi-call run would need an invented total. When a run made more than one
 * model call the usage segment is labelled `final turn`.
 *
 * Cost is reported only when a caller supplies a real amount. The extension
 * ships no price table, so it never estimates one.
 * @module RunTimingSummary
 */

import {
  firstUsageAmount,
  normalizeUsageAmount,
  normalizeUsageCurrency,
} from '../utils/usageAmount.js';

export const MAX_TIMING_SUMMARY_CHARS = 300;

/**
 * Compact duration: milliseconds below one second, one decimal of seconds
 * below a minute, then whole minutes.
 * @param {unknown} value
 * @returns {string}
 */
export function formatDuration(value) {
  if (value === null || value === undefined || value === '') return '';
  const ms = normalizeUsageAmount(value);
  if (ms === null) return '';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const seconds = ms / 1000;
  const roundedSeconds = Math.round(seconds);
  if (roundedSeconds < 60) {
    return `${seconds < 10 ? seconds.toFixed(1) : roundedSeconds}s`;
  }
  const minutes = Math.floor(roundedSeconds / 60);
  const rest = roundedSeconds % 60;
  return `${minutes}m ${rest}s`;
}

function formatCount(value) {
  const count = normalizeUsageAmount(value);
  if (count === null) return '';
  const rounded = Math.round(count);
  if (rounded < 1000) return String(rounded);
  const thousands = rounded / 1000;
  return `${thousands >= 100 ? Math.round(thousands) : thousands.toFixed(1).replace(/\.0$/, '')}k`;
}

function plural(count, word) {
  return `${count} ${word}${count === 1 ? '' : 's'}`;
}

/**
 * Build the bounded summary line.
 * @param {object|null} timing Terminal event timing record.
 * @param {object|null} [completion] Terminal completion metadata with `usage`.
 * @param {object|null} [cost] Optional known cost `{amount:number, currency?:string}`.
 * @returns {string} Summary, or an empty string without usable timing.
 */
export function formatRunTiming(timing, completion = null, cost = null) {
  if (!timing || typeof timing !== 'object') return '';
  const parts = [];
  const total = formatDuration(timing.totalMs);
  if (total) parts.push(`${total} total`);
  const firstToken = formatDuration(timing.firstTokenMs);
  if (firstToken) parts.push(`${firstToken} to first token`);
  const provider = formatDuration(timing.providerMs);
  if (provider) parts.push(`${provider} model`);
  const toolCalls = Number(timing.toolCalls) || 0;
  const tools = formatDuration(timing.toolMs);
  if (toolCalls > 0 && tools) parts.push(`${tools} tools`);
  const providerCalls = Number(timing.providerCalls) || 0;
  if (providerCalls > 0) parts.push(plural(providerCalls, 'model call'));
  const retries = Number(timing.retries) || 0;
  if (retries > 0) parts.push(retries === 1 ? '1 retry' : `${retries} retries`);
  const failures = Number(timing.failures) || 0;
  if (failures > 0) parts.push(plural(failures, 'failure'));

  const usage = [];
  const input = formatCount(completion?.usage?.inputTokens);
  const output = formatCount(completion?.usage?.outputTokens);
  const tokens = [input ? `${input} in` : '', output ? `${output} out` : ''].filter(Boolean);
  if (tokens.length > 0) usage.push(`${tokens.join(' / ')} tokens`);
  const amount = firstUsageAmount(cost?.amount, completion?.usage?.cost);
  if (amount !== null) {
    const currency =
      normalizeUsageCurrency(cost?.currency) ||
      normalizeUsageCurrency(completion?.usage?.currency) ||
      'USD';
    usage.push(`${currency} ${amount.toFixed(amount < 1 ? 4 : 2)}`);
  }
  if (usage.length > 0) {
    const segment = usage.join(' \u00b7 ');
    // Durations and counts cover the whole run; tokens and cost cover only the
    // last model call, so never present them as if they were run totals.
    parts.push(providerCalls > 1 ? `final turn: ${segment}` : segment);
  }

  return parts.join(' \u00b7 ').slice(0, MAX_TIMING_SUMMARY_CHARS);
}
