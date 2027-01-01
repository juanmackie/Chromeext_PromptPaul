/** @fileoverview Builds bounded Hermes turn payloads from local chat history.
 * @module hermesContext */
import {
  estimateTextTokens,
  fitTextToTokenBudget,
  inferModelContextTokens,
} from './contextBudget.js';
export function buildHermesTurn(messages, options = {}) {
  const source = Array.isArray(messages) ? messages : [];
  const currentStart = findCurrentTurnStart(source);
  const currentMessages = source.slice(currentStart).map(normalizeCurrentMessage).filter(Boolean);
  if (currentMessages.length === 0) throw new Error('Hermes requires a user message.');
  const input =
    currentMessages.length === 1 && typeof currentMessages[0].content === 'string'
      ? currentMessages[0].content
      : currentMessages;
  const priorMessages = source.slice(0, currentStart).map(normalizeHistoryMessage).filter(Boolean);
  const pinned = priorMessages.filter(
    (message) => message._promptPaulContext?.type === 'page_content'
  );
  const bounded = boundHistory(priorMessages, pinned, resolveHistoryBudget(options));
  return {
    input,
    conversationHistory: bounded.map((message) => {
      const clean = { ...message };
      delete clean._promptPaulContext;
      return clean;
    }),
  };
}
const HISTORY_ROLES = ['user', 'assistant'];
const normalizedMessageCache = new WeakMap();
const messageTokenCache = new WeakMap();
const cacheStats = { normalizationHits: 0, normalizationMisses: 0, tokenHits: 0, tokenMisses: 0 };
export function getHermesContextCacheStats() {
  return { ...cacheStats };
}
const isObjectMessage = (message) =>
  message !== null && (typeof message === 'object' || typeof message === 'function');
function contentPartText(part) {
  if (typeof part === 'string') return part;
  return part && typeof part.text === 'string' ? part.text : '';
}
function historyContent(content) {
  if (typeof content === 'string') return { text: content, parts: null };
  if (!Array.isArray(content)) return { text: '', parts: null };
  const parts = Array.from(content, contentPartText);
  return { text: parts.filter(Boolean).join('\n'), parts };
}
function cacheEntryMatches(entry, message, role) {
  if (entry.role !== role || entry.context !== message._promptPaulContext) return false;
  const content = message.content;
  if (typeof content === 'string') return entry.parts === null && entry.content === content;
  if (!Array.isArray(content) || !entry.parts || entry.parts.length !== content.length)
    return false;
  for (let index = 0; index < content.length; index += 1) {
    if (entry.parts[index] !== contentPartText(content[index])) return false;
  }
  return true;
}
export function resolveHistoryBudget(options = {}) {
  const modelContextTokens = inferModelContextTokens(options.modelId);
  const instructionTokens = estimateTextTokens(options.instructions || '');
  const available = modelContextTokens - 8000 - 7000 - instructionTokens;
  const inputCeiling = modelContextTokens > 64000 ? available : 49000;
  return Math.max(2000, Math.min(inputCeiling, available));
}
function findCurrentTurnStart(messages) {
  let index = messages.length;
  while (index > 0) {
    const message = messages[index - 1];
    if (message?.role !== 'user' || !message.content) break;
    index -= 1;
  }
  return index;
}
function normalizeCurrentMessage(message) {
  if (message?.role !== 'user' || !message.content) return null;
  return { role: 'user', content: message.content };
}
function normalizeHistoryMessage(message) {
  if (!isObjectMessage(message)) return null;
  const role = message.role;
  if (!HISTORY_ROLES.includes(role)) return null;
  const cached = normalizedMessageCache.get(message);
  if (cached && cacheEntryMatches(cached, message, role)) {
    cacheStats.normalizationHits += 1;
    return cached.normalized;
  }
  cacheStats.normalizationMisses += 1;
  const sourceContent = message.content;
  const { text: content, parts } = historyContent(sourceContent);
  if (!content) return null;
  const context = message._promptPaulContext;
  const normalized = {
    role,
    content,
    ...(context ? { _promptPaulContext: context } : {}),
  };
  normalizedMessageCache.set(message, {
    role,
    content: typeof sourceContent === 'string' ? sourceContent : null,
    parts,
    context,
    normalized,
  });
  return normalized;
}
function messageTokens(message) {
  if (!isObjectMessage(message)) return estimateTextTokens(`${message.role}: ${message.content}`);
  const role = message.role;
  const content = message.content;
  const cached = messageTokenCache.get(message);
  if (cached && cached.role === role && cached.content === content) {
    cacheStats.tokenHits += 1;
    return cached.tokens;
  }
  cacheStats.tokenMisses += 1;
  const tokens = estimateTextTokens(`${role}: ${content}`);
  messageTokenCache.set(message, { role, content, tokens });
  return tokens;
}
function boundHistory(messages, pinned, budget) {
  if (messages.length === 0) return [];
  const selected = new Map();
  let used = 0;
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (!pinned.includes(message)) continue;
    let candidate = message;
    let tokens = messageTokens(candidate);
    if (tokens > budget - used) {
      const fitted = fitTextToTokenBudget(candidate.content, Math.max(0, budget - used - 8));
      candidate = { ...candidate, content: fitted.text };
      tokens = messageTokens(candidate);
    }
    if (candidate.content && tokens <= budget - used) {
      selected.set(index, candidate);
      used += tokens;
    }
  }
  for (let index = messages.length - 1; index >= 0 && used < budget; index -= 1) {
    if (selected.has(index)) continue;
    const message = messages[index];
    const tokens = messageTokens(message);
    if (used + tokens > budget) continue;
    selected.set(index, message);
    used += tokens;
  }
  return [...selected.keys()]
    .sort((left, right) => left - right)
    .map((index) => selected.get(index))
    .filter(
      (message, index, list) =>
        message.role === 'user' || (index > 0 && list[index - 1].role === 'user')
    );
}
