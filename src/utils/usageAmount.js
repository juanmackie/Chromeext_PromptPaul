/**
 * @fileoverview Strict parsing for provider-reported token and cost amounts.
 * Providers sometimes send blank strings, booleans, or malformed numbers in
 * usage payloads. Only a non-negative finite number, or a plain non-blank
 * decimal string, is accepted; an explicit numeric zero is a real amount.
 * @module usageAmount
 */

const DECIMAL_TEXT = /^(?:\d+(?:\.\d+)?|\.\d+)$/u;

/**
 * Normalize one usage amount.
 * @param {unknown} value
 * @returns {number|null} The amount, or null when it is not a usable number.
 */
export function normalizeUsageAmount(value) {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value >= 0 ? value : null;
  }
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text || !DECIMAL_TEXT.test(text)) return null;
  const parsed = Number(text);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

/**
 * Return the first usable amount from aliases such as `cost` and `total_cost`.
 * @param {...unknown} values
 * @returns {number|null}
 */
export function firstUsageAmount(...values) {
  for (const value of values) {
    const normalized = normalizeUsageAmount(value);
    if (normalized !== null) return normalized;
  }
  return null;
}

/**
 * Normalize a currency label next to a real cost. Non-strings and blanks are
 * rejected; a valid label is trimmed and bounded.
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeUsageCurrency(value) {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, 8);
}
