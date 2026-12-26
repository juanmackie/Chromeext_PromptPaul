/** @fileoverview Normalizes and caps custom site suggestions for Prompt Paul.
 * @module suggestionStorage */
import { hashString } from './ids.js';
const STORAGE_KEY = 'customSiteSuggestions';
const MAX_COMMAND_LENGTH = 80;
const MAX_PROMPT_LENGTH = 280;
function cleanText(value, maxLength) {
  return String(value || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}
export async function getAllSuggestions() {
  try {
    const result = await chrome.storage.local.get(STORAGE_KEY);
    return normalizeSuggestions(result[STORAGE_KEY] || []);
  } catch (_) {
    return [];
  }
}
export async function getSuggestionsForSite(siteKey) {
  if (!siteKey) return [];
  const all = await getAllSuggestions();
  return all.filter((suggestion) => suggestion.siteKey === siteKey);
}
export function extractSiteKey(url) {
  const input = String(url || '').trim();
  if (!input) return null;
  for (const candidate of [input, `https://${input}`]) {
    try {
      return new URL(candidate).hostname.replace(/^www\./, '').toLowerCase();
      // eslint-disable-next-line no-empty
    } catch (_) {}
  }
  return null;
}
function normalizeSuggestions(arr) {
  if (!Array.isArray(arr)) return [];
  const seen = new Set();
  const normalized = [];
  for (const item of arr) {
    const suggestion = normalizeSuggestion(item);
    if (!suggestion) continue;
    const dedupeKey = `${suggestion.siteKey}\n${suggestion.prompt}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    normalized.push(suggestion);
  }
  return normalized.sort((a, b) => b.createdAt - a.createdAt).slice(0, 60);
}
function normalizeSuggestion(value) {
  if (!value || typeof value !== 'object') return null;
  const siteKey = extractSiteKey(String(value.siteKey || ''));
  const command = cleanText(value.command, MAX_COMMAND_LENGTH);
  const prompt = cleanText(value.prompt, MAX_PROMPT_LENGTH);
  if (!siteKey || !command || !prompt) return null;
  const createdAt = Number.isFinite(value.createdAt) ? Number(value.createdAt) : Date.now();
  return {
    id: normalizeSuggestionId(value.id) || createSuggestionId(siteKey, prompt, createdAt),
    siteKey,
    siteLabel: normalizeSiteLabel(value.siteLabel, siteKey),
    command,
    prompt,
    createdAt,
  };
}
const normalizeSiteLabel = (value, fallback) => cleanText(value, 80) || fallback;
function normalizeSuggestionId(value) {
  return String(value || '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
}
const createSuggestionId = (siteKey, prompt, createdAt) =>
  normalizeSuggestionId(`${siteKey}-${createdAt}-${hashString(prompt)}`);
