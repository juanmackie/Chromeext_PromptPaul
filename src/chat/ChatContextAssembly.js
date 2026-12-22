/**
 * @fileoverview Structured context assembly for chat requests. Collects the
 * base request context, active attachments, and explicitly pinned context,
 * prioritises relevant material within the token budget, and reports omitted
 * or truncated sources without exposing credentials or unbounded data.
 * @module ChatContextAssembly
 */

import { MAX_PROMPT_CONTEXT_CHARS } from '../prompts.js';
import {
  estimateTextTokens,
  fitTextToTokenBudget,
  resolveDomContextBudget,
} from '../utils/contextBudget.js';

export const MAX_CONTEXT_STATUS_CHARS = 600;
export const MAX_CONTEXT_SOURCES = 8;
export const MAX_PINNED_CONTEXTS = 3;
export const MAX_PINNED_CONTEXT_CHARS = 60_000;
const MAX_LABEL_CHARS = 120;
const MAX_METADATA_FIELD_CHARS = 320;
const MAX_URL_CHARS = 500;

const CONTEXT_LABELS = Object.freeze({
  page_content: 'Page content',
  selected_text: 'Selected text',
  document: 'Attached document',
  media: 'Attached media',
  memory: 'Saved memory',
  previous_response: 'Previous response',
});

const MARKER_TYPES = new Set(['media', 'previous_response']);

const SOURCE_PRIORITY = Object.freeze({
  selected_text: 4,
  pinned: 4,
  page_content: 3,
  document: 2,
  memory: 2,
  media: 1,
  previous_response: 0,
});

const STOP_WORDS = new Set([
  'the',
  'and',
  'for',
  'with',
  'that',
  'this',
  'from',
  'into',
  'about',
  'please',
  'using',
  'your',
  'what',
  'when',
  'where',
  'which',
  'have',
  'will',
  'only',
  'make',
  'find',
  'show',
]);

function hashText(value) {
  const text = String(value || '');
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

function cleanText(value, maxLength) {
  return String(value ?? '')
    .replace(/\u0000/gu, '') // eslint-disable-line no-control-regex
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, maxLength);
}

/**
 * Sanitize a display URL: HTTP(S) only, query and fragment stripped, bounded.
 * @param {unknown} value
 * @param {number} [maxLength]
 * @returns {string}
 */
export function sanitizeContextUrl(value, maxLength = MAX_URL_CHARS) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  try {
    const parsed = new URL(raw);
    if (!['http:', 'https:'].includes(parsed.protocol)) return '';
    parsed.search = '';
    parsed.hash = '';
    return parsed.href.slice(0, maxLength);
  } catch (_) {
    return '';
  }
}

/**
 * Keep only bounded, non-secret context metadata fields.
 * @param {object|null} metadata
 * @returns {object|null}
 */
export function sanitizeContextMetadata(metadata) {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return null;
  const out = {};
  for (const key of ['name', 'title', 'siteName', 'byline', 'type', 'platform']) {
    const value = cleanText(metadata[key], MAX_METADATA_FIELD_CHARS);
    if (value) out[key] = value;
  }
  const url = sanitizeContextUrl(metadata.url);
  if (url) out.url = url;
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * Stable identity for one context source across active and pinned copies.
 * @param {{type?: string, text?: string, metadata?: object|null}} context
 * @returns {string}
 */
export function contextSourceKey(context = {}) {
  const type = String(context.type || context.sourceKind || 'context').slice(0, 32);
  const metadata = context.metadata && typeof context.metadata === 'object' ? context.metadata : {};
  const url = sanitizeContextUrl(metadata.url);
  if ((type === 'page_content' || type === 'selected_text') && url) {
    return `${type}:${hashText(url)}`;
  }
  if (type === 'document') {
    return `document:${hashText(`${metadata.name || ''}|${String(context.text || '').length}`)}`;
  }
  return `${type}:${hashText(String(context.text || '').slice(0, 2048))}`;
}

function defaultLabel(type, metadata, explicitLabel) {
  const label = cleanText(explicitLabel, MAX_LABEL_CHARS);
  if (label) return label;
  const metaLabel = cleanText(metadata?.title || metadata?.name, MAX_LABEL_CHARS);
  if (metaLabel) return metaLabel;
  return CONTEXT_LABELS[type] || 'Context';
}

function normalizeEntry(raw, options = {}) {
  if (!raw || typeof raw !== 'object') return null;
  const type = Object.keys(CONTEXT_LABELS).includes(raw.type) ? raw.type : 'page_content';
  const text = String(raw.text || '');
  const metadata = sanitizeContextMetadata(raw.metadata);
  const sourceKind = String(raw.sourceKind || options.sourceKind || type).slice(0, 32);
  const label = defaultLabel(type, metadata, raw.label || options.label);
  const truncated = raw.truncated === true || options.truncated === true;
  const sourceKey = cleanText(raw.sourceKey, 120) || contextSourceKey({ type, text, metadata });
  return {
    type,
    sourceKind,
    label,
    text,
    metadata,
    truncated,
    omitted: raw.omitted === true,
    originalTokens: Number.isFinite(Number(raw.originalTokens))
      ? Math.max(0, Math.floor(Number(raw.originalTokens)))
      : estimateTextTokens(text),
    includedTokens: null,
    sourceKey,
  };
}

function extractTerms(instruction) {
  const words = String(instruction || '')
    .toLowerCase()
    .match(/[a-z0-9][a-z0-9_-]{2,}/gu);
  if (!words) return [];
  return [...new Set(words.filter((word) => !STOP_WORDS.has(word)))].slice(0, 12);
}

function relevanceFor(entry, terms) {
  if (!terms.length) return 0;
  const haystack =
    `${entry.label}\n${entry.metadata?.title || ''}\n${entry.metadata?.name || ''}\n${entry.metadata?.url || ''}\n${entry.text}`.toLowerCase();
  let score = 0;
  for (const term of terms) {
    if (haystack.includes(term)) score += term.length >= 5 ? 2 : 1;
    if (score >= 10) break;
  }
  return score;
}

function weightFor(entry, relevance) {
  return Math.max(1, 1 + (SOURCE_PRIORITY[entry.sourceKind] ?? 1) + relevance);
}

function formatStatus(entries) {
  const omitted = entries.filter((entry) => entry.omitted);
  const truncated = entries.filter((entry) => entry.truncated && !entry.omitted);
  const parts = [];
  if (omitted.length > 0) {
    parts.push(
      `Omitted for budget: ${omitted
        .slice(0, 6)
        .map((entry) => `${entry.label} (${entry.sourceKind})`)
        .join(', ')}.`
    );
  }
  if (truncated.length > 0) {
    parts.push(
      `Truncated to fit the budget: ${truncated
        .slice(0, 6)
        .map(
          (entry) => `${entry.label} (${entry.includedTokens}/${entry.originalTokens} est. tokens)`
        )
        .join(', ')}.`
    );
  }
  return parts.join(' ').slice(0, MAX_CONTEXT_STATUS_CHARS);
}

/**
 * Bounded, display-safe per-source summary for the sent-message citation
 * list. Carries no context text, only identity and budget counters.
 * @param {Array<object>} entries Allocated entries.
 * @returns {Array<{label:string,sourceKind:string,url:string,includedTokens:number,originalTokens:number,truncated:boolean,omitted:boolean}>}
 */
export function buildContextSources(entries) {
  return (Array.isArray(entries) ? entries : []).slice(0, MAX_CONTEXT_SOURCES).map((entry) => ({
    label: cleanText(entry.label, MAX_LABEL_CHARS),
    sourceKind: cleanText(entry.sourceKind, 32),
    url: sanitizeContextUrl(entry.metadata?.url),
    includedTokens: Math.max(0, Math.floor(Number(entry.includedTokens) || 0)),
    originalTokens: Math.max(0, Math.floor(Number(entry.originalTokens) || 0)),
    truncated: entry.truncated === true,
    omitted: entry.omitted === true,
  }));
}

/**
 * Allocate the available DOM context token budget across context entries.
 * Higher relevance and higher-priority sources receive more budget; smaller
 * sources keep only what they need and leftover tokens flow to the rest.
 * Every truncated or omitted source is reported in the bounded status text.
 * @param {object} input
 * @param {Array<object>} input.entries Context entries with type/text/metadata.
 * @param {string} [input.instruction]
 * @param {boolean} [input.hasMedia]
 * @param {string|null} [input.modelId]
 * @param {number} [input.totalTokens] Optional explicit budget for tests.
 * @returns {{entries: Array<object>, status: string, omittedCount: number, truncatedCount: number, totalTokens: number}}
 */
export function allocateContextMaterial({
  entries = [],
  instruction = '',
  hasMedia = false,
  modelId = null,
  totalTokens = null,
} = {}) {
  const normalized = (Array.isArray(entries) ? entries : [])
    .map((entry) => normalizeEntry(entry))
    .filter((entry) => entry && entry.text.trim().length > 0);
  if (normalized.length === 0) {
    return { entries: [], status: '', omittedCount: 0, truncatedCount: 0, totalTokens: 0 };
  }
  const terms = extractTerms(instruction);
  normalized.forEach((entry, index) => {
    if (!Number.isFinite(Number(entry.originalTokens)) || entry.originalTokens <= 0) {
      entry.originalTokens = estimateTextTokens(entry.text);
    }
    entry.relevance = relevanceFor(entry, terms);
    entry.order = index;
  });
  const ranked = [...normalized].sort(
    (left, right) =>
      weightFor(right, right.relevance) - weightFor(left, left.relevance) ||
      (SOURCE_PRIORITY[right.sourceKind] ?? 1) - (SOURCE_PRIORITY[left.sourceKind] ?? 1) ||
      left.order - right.order
  );
  const available =
    Number.isFinite(Number(totalTokens)) && Number(totalTokens) > 0
      ? Math.floor(Number(totalTokens))
      : resolveDomContextBudget({
          modelId,
          userMessage: instruction,
          contextCount: 1,
          fileAttachmentCount: hasMedia ? 1 : 0,
        }).availableDomTokens;
  const needTotal = ranked.reduce((sum, entry) => sum + entry.originalTokens, 0);
  const budget = Math.max(0, Math.min(available, needTotal));
  const allocations = new Map(ranked.map((entry) => [entry, 0]));
  let remaining = budget;
  let unresolved = ranked.filter((entry) => entry.originalTokens > 0);
  while (remaining > 0 && unresolved.length > 0) {
    const weightSum = unresolved.reduce((sum, entry) => sum + weightFor(entry, entry.relevance), 0);
    let distributed = 0;
    const nextUnresolved = [];
    for (const entry of unresolved) {
      const weight = weightFor(entry, entry.relevance);
      const current = allocations.get(entry) || 0;
      const need = entry.originalTokens - current;
      if (need <= 0) continue;
      const share =
        remaining <= unresolved.length
          ? 1
          : Math.max(1, Math.floor((remaining * weight) / Math.max(1, weightSum)));
      const add = Math.min(need, share, remaining - distributed);
      if (add <= 0) continue;
      allocations.set(entry, current + add);
      distributed += add;
      if (current + add < entry.originalTokens) nextUnresolved.push(entry);
    }
    if (distributed <= 0) break;
    remaining -= distributed;
    unresolved = nextUnresolved;
  }

  const allocated = normalized.map((entry) => {
    const allocatedTokens = allocations.get(entry) || 0;
    // Apply the same per-source cap as composeUserPrompt before reporting usage.
    const trimmed = entry.text.trim();
    const exceedsCharLimit = trimmed.length > MAX_PROMPT_CONTEXT_CHARS;
    const fitted = fitTextToTokenBudget(
      trimmed.slice(0, MAX_PROMPT_CONTEXT_CHARS),
      allocatedTokens
    );
    const omitted =
      entry.text.trim().length > 0 && fitted.includedTokens === 0 && entry.originalTokens > 0;
    // Fitting normalizes whitespace and line endings. If the raw text needs more
    // tokens than the source was actually granted, the sent copy cannot hold the
    // original, so report truncation even when the normalized copy fits.
    const rawExceedsAllocation =
      !omitted && estimateTextTokens(entry.text) > Math.max(0, allocatedTokens);
    const truncated =
      Boolean(fitted.truncated || entry.truncated || rawExceedsAllocation || exceedsCharLimit) &&
      !omitted;
    return {
      ...entry,
      text: fitted.text,
      includedTokens: fitted.includedTokens,
      rawExceedsAllocation,
      truncated,
      omitted,
      metadata: entry.metadata || null,
    };
  });
  return {
    entries: allocated.map((entry) => {
      const cleaned = { ...entry };
      delete cleaned.relevance;
      delete cleaned.order;
      return cleaned;
    }),
    status: formatStatus(allocated),
    omittedCount: allocated.filter((entry) => entry.omitted).length,
    truncatedCount: allocated.filter((entry) => entry.truncated).length,
    totalTokens: allocated.reduce((sum, entry) => sum + (entry.includedTokens || 0), 0),
  };
}

function requestBaseContexts(promptRequest) {
  if (!promptRequest || typeof promptRequest !== 'object') return [];
  if (Array.isArray(promptRequest.contexts) && promptRequest.contexts.length > 0) {
    return promptRequest.contexts.filter((context) => context && typeof context === 'object');
  }
  if (promptRequest.context && typeof promptRequest.context === 'object') {
    return [promptRequest.context];
  }
  return [];
}

function baseSourceKind(context) {
  if (!context || typeof context !== 'object') return 'context';
  if (Object.prototype.hasOwnProperty.call(CONTEXT_LABELS, context.type)) return context.type;
  return 'context';
}

/**
 * Build the effective prompt request for one send. The base request context,
 * active attachments, and explicit pins are merged inside the token budget.
 * Returns the original request unchanged when there is only one small context
 * with no truncation, extra source, or status note.
 * @param {object} input
 * @param {string|object} input.promptRequest
 * @param {Array<object>} [input.activeContexts]
 * @param {Array<object>} [input.pinnedContexts]
 * @param {boolean} [input.hasMedia]
 * @param {string|null} [input.modelId]
 * @param {number} [input.totalTokens] Optional explicit budget for tests.
 * @returns {string|object} Effective prompt request.
 */
export function buildEffectivePromptRequest({
  promptRequest,
  activeContexts = [],
  pinnedContexts = [],
  hasMedia = false,
  modelId = null,
  totalTokens = null,
}) {
  const request =
    typeof promptRequest === 'string'
      ? { instruction: promptRequest }
      : { ...(promptRequest || {}) };
  if (typeof request.instruction !== 'string')
    request.instruction = String(request.instruction || '');
  const instruction = request.instruction;
  const normalizedBase = requestBaseContexts(promptRequest)
    .map((context) => normalizeEntry(context, { sourceKind: baseSourceKind(context) }))
    .filter(Boolean);
  const markerContexts = normalizedBase.filter((entry) => MARKER_TYPES.has(entry.type));
  const materialBase = normalizedBase.filter(
    (entry) => !MARKER_TYPES.has(entry.type) && entry.text.trim().length > 0
  );
  const seenKeys = new Set(materialBase.map((entry) => entry.sourceKey));
  const material = [...materialBase];
  const addMaterial = (candidate, sourceKind) => {
    const entry = normalizeEntry(candidate, { sourceKind });
    if (!entry || MARKER_TYPES.has(entry.type) || !entry.text.trim()) return;
    if (seenKeys.has(entry.sourceKey)) {
      // The base copy may match an active attachment whose earlier preparation
      // recorded truncation; keep that disclosure and the larger original.
      const existing = material.find((item) => item.sourceKey === entry.sourceKey);
      if (existing && entry.truncated) existing.truncated = true;
      if (existing && entry.originalTokens > existing.originalTokens) {
        existing.originalTokens = entry.originalTokens;
      }
      return;
    }
    seenKeys.add(entry.sourceKey);
    material.push(entry);
  };
  for (const active of Array.isArray(activeContexts) ? activeContexts : []) {
    addMaterial(active, active?.sourceKind || active?.type || 'context');
  }
  for (const pin of Array.isArray(pinnedContexts) ? pinnedContexts : []) {
    addMaterial(
      {
        ...pin,
        type: pin?.type,
        text: pin?.text,
        metadata: pin?.metadata,
        truncated: pin?.truncated,
      },
      'pinned'
    );
  }

  const unusableBase = normalizedBase.filter(
    (entry) => !MARKER_TYPES.has(entry.type) && entry.text.length > 0 && !entry.text.trim()
  );
  if (material.length === 0) {
    if (unusableBase.length === 0) {
      // Keep the original shape for plain, media-only, or previous-response-only
      // requests; no new context budget note is needed.
      return typeof promptRequest === 'string' ? promptRequest : { ...request };
    }
    // A whitespace-only source has no usable material. Never forward its raw
    // size: report it as omitted and send only bounded marker contexts.
    const omittedStatus = `Omitted for budget: ${unusableBase
      .slice(0, 6)
      .map((entry) => `${entry.label} (${entry.sourceKind})`)
      .join(', ')}.`.slice(0, MAX_CONTEXT_STATUS_CHARS);
    const effective = {
      ...request,
      contexts: markerContexts.map((entry) => ({ type: entry.type })),
      contextStatus: omittedStatus,
      contextSources: buildContextSources(
        unusableBase.map((entry) => ({ ...entry, includedTokens: 0, omitted: true }))
      ),
    };
    delete effective.context;
    if (effective.contexts.length === 0) delete effective.contexts;
    return effective;
  }

  const allocation = allocateContextMaterial({
    entries: material,
    instruction,
    hasMedia,
    modelId,
    totalTokens,
  });
  const extraSources =
    material.length > materialBase.length ||
    normalizedBase.length > 1 ||
    material.some((entry) => entry.sourceKind === 'pinned');
  const hasStatus = Boolean(allocation.status);
  const single = allocation.entries.length === 1 ? allocation.entries[0] : null;
  // Preserving the raw copy is only safe when the raw text itself fits the
  // allocation; a normalized copy may fit while the original is far larger.
  const rawFitsAllocation = Boolean(single) && single.rawExceedsAllocation !== true;
  const stayedSingle =
    !extraSources &&
    !hasStatus &&
    materialBase.length === 1 &&
    allocation.entries.length === 1 &&
    !single.truncated &&
    !single.omitted &&
    rawFitsAllocation;
  if (stayedSingle) {
    return typeof promptRequest === 'string' ? promptRequest : { ...request };
  }

  const allocatedContexts = allocation.entries.map((entry) => ({
    type: entry.type,
    text: entry.text,
    ...(entry.metadata ? { metadata: entry.metadata } : {}),
    ...(entry.truncated ? { truncated: true } : {}),
    ...(entry.omitted ? { omitted: true } : {}),
  }));
  const contexts = [...markerContexts.map((entry) => ({ type: entry.type })), ...allocatedContexts];
  const primary = allocatedContexts.find((context) => !context.omitted);
  const effective = {
    ...request,
    contexts,
    ...(primary ? { context: primary } : {}),
    ...(hasStatus ? { contextStatus: allocation.status } : {}),
    contextSources: buildContextSources(allocation.entries),
  };
  if (!primary) delete effective.context;
  return effective;
}
