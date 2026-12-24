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
  if (!['user', 'assistant'].includes(message?.role)) return null;
  const content = textOnlyContent(message.content);
  if (!content) return null;
  return {
    role: message.role,
    content,
    ...(message._promptPaulContext ? { _promptPaulContext: message._promptPaulContext } : {}),
  };
}
function textOnlyContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => {
      if (typeof part === 'string') return part;
      return part && typeof part.text === 'string' ? part.text : '';
    })
    .filter(Boolean)
    .join('\n');
}
const messageTokens = (message) => estimateTextTokens(`${message.role}: ${message.content}`);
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
