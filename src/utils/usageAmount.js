/** @fileoverview Strict parsing for provider-reported token and cost amounts.
 * @module usageAmount */
const DECIMAL_TEXT = /^(?:\d+(?:\.\d+)?|\.\d+)$/u;
export function normalizeUsageAmount(value) {
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : null;
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text || !DECIMAL_TEXT.test(text)) return null;
  const parsed = Number(text);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}
export function firstUsageAmount(...values) {
  for (const value of values) {
    const normalized = normalizeUsageAmount(value);
    if (normalized !== null) return normalized;
  }
  return null;
}
export function normalizeUsageCurrency(value) {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, 8);
}
