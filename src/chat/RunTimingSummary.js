/** @fileoverview One-line, local-only timing summary for a finished run: total, */
/** @module RunTimingSummary */
import {
  firstUsageAmount,
  normalizeUsageAmount,
  normalizeUsageCurrency,
} from '../utils/usageAmount.js';
export const MAX_TIMING_SUMMARY_CHARS = 300;
export function formatDuration(value) {
  if (value === null || value === undefined || value === '') return '';
  const ms = normalizeUsageAmount(value);
  if (ms === null) return '';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const seconds = ms / 1000;
  const roundedSeconds = Math.round(seconds);
  if (roundedSeconds < 60) return `${seconds < 10 ? seconds.toFixed(1) : roundedSeconds}s`;
  return `${Math.floor(roundedSeconds / 60)}m ${roundedSeconds % 60}s`;
}
function formatCount(value) {
  const count = normalizeUsageAmount(value);
  if (count === null) return '';
  const rounded = Math.round(count);
  if (rounded < 1000) return String(rounded);
  const thousands = rounded / 1000;
  return `${thousands >= 100 ? Math.round(thousands) : thousands.toFixed(1).replace(/\.0$/, '')}k`;
}
const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;
// prettier-ignore
export function formatRunTiming(timing, completion = null, cost = null) {
  if (!timing || typeof timing !== 'object') return '';
  const parts = [];
  const add = (value, label) => {
    if (value) parts.push(`${value} ${label}`);
  };
  add(formatDuration(timing.totalMs), 'total');
  add(formatDuration(timing.firstTokenMs), 'to first token');
  add(formatDuration(timing.providerMs), 'model');
  const toolCalls = Number(timing.toolCalls) || 0;
  if (toolCalls > 0) add(formatDuration(timing.toolMs), 'tools');
  const providerCalls = Number(timing.providerCalls) || 0;
  if (providerCalls > 0) parts.push(plural(providerCalls, 'model call'));
  const retries = Number(timing.retries) || 0;
  if (retries > 0) parts.push(retries === 1 ? '1 retry' : `${retries} retries`);
  const failures = Number(timing.failures) || 0;
  if (failures > 0) parts.push(plural(failures, 'failure'));
  const input = formatCount(completion?.usage?.inputTokens);
  const output = formatCount(completion?.usage?.outputTokens);
  const tokens = [input ? `${input} in` : '', output ? `${output} out` : ''].filter(Boolean);
  const usage = [];
  if (tokens.length > 0) usage.push(`${tokens.join(' / ')} tokens`);
  const amount = firstUsageAmount(cost?.amount, completion?.usage?.cost);
  if (amount !== null) {
    const currency = normalizeUsageCurrency(cost?.currency) || normalizeUsageCurrency(completion?.usage?.currency) || 'USD';
    usage.push(`${currency} ${amount.toFixed(amount < 1 ? 4 : 2)}`);
  }
  if (usage.length > 0) {
    const segment = usage.join(' \u00b7 ');
    parts.push(providerCalls > 1 ? `final turn: ${segment}` : segment);
  }
  return parts.join(' \u00b7 ').slice(0, MAX_TIMING_SUMMARY_CHARS);
}
