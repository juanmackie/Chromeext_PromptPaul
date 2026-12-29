/** @fileoverview Structured context assembly for chat requests within the prompt token budget. */
/** @module ChatContextAssembly */
import { MAX_PROMPT_CONTEXT_CHARS } from '../prompts.js';
import {
  estimateTextTokens,
  fitTextToTokenBudget,
  resolveDomContextBudget,
} from '../utils/contextBudget.js';
export const MAX_CONTEXT_STATUS_CHARS = 600;
const MAX_CONTEXT_SOURCES = 8;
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
const STOP_WORDS = new Set(
  'the and for with that this from into about please using your what when where which have will only make find show'.split(
    ' '
  )
);
const priorityOf = (kind) => SOURCE_PRIORITY[kind] ?? 1;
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
export function contextSourceKey(context = {}) {
  const type = String(context.type || context.sourceKind || 'context').slice(0, 32);
  const metadata = context.metadata && typeof context.metadata === 'object' ? context.metadata : {};
  const url = sanitizeContextUrl(metadata.url);
  if ((type === 'page_content' || type === 'selected_text') && url)
    return `${type}:${hashText(url)}`;
  if (type === 'document')
    return `document:${hashText(`${metadata.name || ''}|${String(context.text || '').length}`)}`;
  return `${type}:${hashText(String(context.text || '').slice(0, 2048))}`;
}
const defaultLabel = (type, metadata, explicitLabel) =>
  cleanText(explicitLabel, MAX_LABEL_CHARS) ||
  cleanText(metadata?.title || metadata?.name, MAX_LABEL_CHARS) ||
  CONTEXT_LABELS[type] ||
  'Context';
function normalizeEntry(raw, options = {}) {
  if (!raw || typeof raw !== 'object') return null;
  const type = Object.keys(CONTEXT_LABELS).includes(raw.type) ? raw.type : 'page_content';
  const text = String(raw.text || '');
  const metadata = sanitizeContextMetadata(raw.metadata);
  const sourceKind = String(raw.sourceKind || options.sourceKind || type).slice(0, 32);
  const original = Number(raw.originalTokens);
  const cachedTokens = raw.tokens;
  const tokens =
    typeof cachedTokens === 'number' && Number.isFinite(cachedTokens) && cachedTokens >= 0
      ? Math.floor(cachedTokens)
      : estimateTextTokens(text);
  return {
    type,
    sourceKind,
    label: defaultLabel(type, metadata, raw.label || options.label),
    text,
    metadata,
    tokens,
    truncated: raw.truncated === true || options.truncated === true,
    omitted: raw.omitted === true,
    originalTokens: Number.isFinite(original) ? Math.max(0, Math.floor(original)) : tokens,
    includedTokens: null,
    sourceKey: cleanText(raw.sourceKey, 120) || contextSourceKey({ type, text, metadata }),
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
const weightFor = (entry, relevance) => Math.max(1, 1 + priorityOf(entry.sourceKind) + relevance);
const listLabels = (entries, describe) => entries.slice(0, 6).map(describe).join(', ');
function formatStatus(entries) {
  const omitted = entries.filter((entry) => entry.omitted);
  const truncated = entries.filter((entry) => entry.truncated && !entry.omitted);
  const parts = [];
  if (omitted.length > 0)
    parts.push(
      `Omitted for budget: ${listLabels(omitted, (entry) => `${entry.label} (${entry.sourceKind})`)}.`
    );
  if (truncated.length > 0)
    parts.push(
      `Truncated to fit the budget: ${listLabels(truncated, (entry) => `${entry.label} (${entry.includedTokens}/${entry.originalTokens} est. tokens)`)}.`
    );
  return parts.join(' ').slice(0, MAX_CONTEXT_STATUS_CHARS);
}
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
  if (normalized.length === 0)
    return { entries: [], status: '', omittedCount: 0, truncatedCount: 0, totalTokens: 0 };
  const terms = extractTerms(instruction);
  normalized.forEach((entry, index) => {
    if (!Number.isFinite(entry.originalTokens) || entry.originalTokens <= 0)
      entry.originalTokens = entry.tokens;
    entry.relevance = relevanceFor(entry, terms);
    entry.order = index;
  });
  const ranked = [...normalized].sort(
    (left, right) =>
      weightFor(right, right.relevance) - weightFor(left, left.relevance) ||
      priorityOf(right.sourceKind) - priorityOf(left.sourceKind) ||
      left.order - right.order
  );
  const explicitBudget = Math.floor(Number(totalTokens));
  const available =
    Number.isFinite(explicitBudget) && explicitBudget > 0
      ? explicitBudget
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
    const trimmed = entry.text.trim();
    const exceedsCharLimit = trimmed.length > MAX_PROMPT_CONTEXT_CHARS;
    const fitted = fitTextToTokenBudget(
      trimmed.slice(0, MAX_PROMPT_CONTEXT_CHARS),
      allocatedTokens
    );
    const omitted = trimmed.length > 0 && fitted.includedTokens === 0 && entry.originalTokens > 0;
    const rawExceedsAllocation = !omitted && entry.tokens > Math.max(0, allocatedTokens);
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
      delete cleaned.tokens;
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
  if (Array.isArray(promptRequest.contexts) && promptRequest.contexts.length > 0)
    return promptRequest.contexts.filter((context) => context && typeof context === 'object');
  if (promptRequest.context && typeof promptRequest.context === 'object')
    return [promptRequest.context];
  return [];
}
function baseSourceKind(context) {
  if (!context || typeof context !== 'object') return 'context';
  return Object.prototype.hasOwnProperty.call(CONTEXT_LABELS, context.type)
    ? context.type
    : 'context';
}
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
  const unchanged = () => (typeof promptRequest === 'string' ? promptRequest : { ...request });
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
      const existing = material.find((item) => item.sourceKey === entry.sourceKey);
      if (existing && entry.truncated) existing.truncated = true;
      if (existing && entry.originalTokens > existing.originalTokens)
        existing.originalTokens = entry.originalTokens;
      return;
    }
    seenKeys.add(entry.sourceKey);
    material.push(entry);
  };
  for (const active of Array.isArray(activeContexts) ? activeContexts : [])
    addMaterial(active, active?.sourceKind || active?.type || 'context');
  for (const pin of Array.isArray(pinnedContexts) ? pinnedContexts : []) addMaterial(pin, 'pinned');
  const unusableBase = normalizedBase.filter(
    (entry) => !MARKER_TYPES.has(entry.type) && entry.text.length > 0 && !entry.text.trim()
  );
  if (material.length === 0) {
    if (unusableBase.length === 0) return unchanged();
    const omittedStatus =
      `Omitted for budget: ${listLabels(unusableBase, (entry) => `${entry.label} (${entry.sourceKind})`)}.`.slice(
        0,
        MAX_CONTEXT_STATUS_CHARS
      );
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
  const singleFits =
    Boolean(single) && !single.truncated && !single.omitted && single.rawExceedsAllocation !== true;
  const stayedSingle =
    !extraSources &&
    !hasStatus &&
    materialBase.length === 1 &&
    allocation.entries.length === 1 &&
    singleFits;
  if (stayedSingle) return unchanged();
  const allocatedContexts = allocation.entries.map((entry) => ({
    type: entry.type,
    text: entry.text,
    ...(entry.metadata ? { metadata: entry.metadata } : {}),
    ...(entry.truncated ? { truncated: true } : {}),
    ...(entry.omitted ? { omitted: true } : {}),
  }));
  const contexts = [...markerContexts.map((entry) => ({ type: entry.type })), ...allocatedContexts];
  const primary = allocatedContexts.find((context) => !context.omitted);
  return {
    ...request,
    contexts,
    ...(hasStatus ? { contextStatus: allocation.status } : {}),
    contextSources: buildContextSources(allocation.entries),
    ...(primary ? { context: primary } : {}),
  };
}
