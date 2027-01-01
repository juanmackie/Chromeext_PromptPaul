/** @fileoverview Bounded long-run budgets, provider recovery, and output safety.
 * @module runResilience */
import { estimateTextTokens, fitTextToTokenBudget } from './contextBudget.js';
export const RUN_RESILIENCE_DEFAULTS = Object.freeze({
  maxIterations: 500,
  runBudgetMs: 30 * 60 * 1000,
  maxProviderRetries: 2,
  requestTimeoutMs: 120 * 1000,
  maxHistoryTokens: 49_000,
});
export const MAX_APPROVAL_WAIT_EXTENSION_MS = 10 * 60 * 1_000;
const REASONING_TIMEOUT_FLOORS = Object.freeze([
  [
    /\b(?:o1(?:-pro|-preview)?(?!-)|o3(?:-pro)?(?!-)|deepseek[- ]?(?:r1|v4)(?!-?flash)|nemotron[^\s]*ultra)\b/i,
    600_000,
  ],
  [/\b(?:o3-mini|o4-mini|grok[- ]?4)\b/i, 300_000],
  [/\bclaude[- ]?opus[- ]?[45](?:\.[\w-]+)?\b/i, 240_000],
  [/\bclaude[- ]?sonnet[- ]?4(?:\.[\w-]+)?\b/i, 180_000],
]);
const ERROR_PATTERNS = {
  context:
    /(?:context(?:[_ -]?(?:length|window|limit|overflow))|maximum context|prompt is too long|payload is too large|input.{0,12}too large)/i,
  transient:
    /(?:timeout|timed out|temporar(?:y|ily)|overloaded|capacity|network|fetch failed|connection)/i,
  billing: /(?:billing|quota|insufficient[_ -]?credit|payment required)/i,
  auth: /(?:unauthori[sz]ed|invalid api key|authentication|forbidden)/i,
  overloaded: /(?:overloaded|capacity|server is busy)/i,
  model: /model.{0,20}(?:not found|does not exist|unavailable)/i,
  contentPolicy: /(?:content policy|safety system|moderation)/i,
  ssl: /(?:certificate|self-signed|ssl|tls)/i,
};
const RETRYABLE_PROVIDER_KINDS = new Set(
  'rate_limit upstream_rate_limit overloaded server_error timeout unknown'.split(' ')
);
export function getProviderTimeoutMs(
  modelName,
  defaultMs = RUN_RESILIENCE_DEFAULTS.requestTimeoutMs
) {
  const base = Math.max(1_000, Number(defaultMs) || RUN_RESILIENCE_DEFAULTS.requestTimeoutMs);
  const floor = REASONING_TIMEOUT_FLOORS.find(([pattern]) => pattern.test(String(modelName || '')));
  return Math.max(base, floor?.[1] || 0);
}
export function createTimeoutSignal(parentSignal, timeoutMs) {
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (parentSignal?.aborted) controller.abort();
  else parentSignal?.addEventListener('abort', onAbort, { once: true });
  const result = {
    signal: controller.signal,
    timedOut: false,
    cleanup() {
      clearTimeout(timer);
      parentSignal?.removeEventListener('abort', onAbort);
    },
  };
  const timer = setTimeout(
    () => {
      result.timedOut = true;
      controller.abort();
    },
    Math.max(1_000, Number(timeoutMs) || RUN_RESILIENCE_DEFAULTS.requestTimeoutMs)
  );
  return result;
}
export function classifyProviderError(error) {
  const status = Number(error?.status);
  const code = String(error?.code || '').toLowerCase();
  const message = String(error?.message || error || '');
  if (code === 'provider_timeout' || code === 'timeout' || /aborterror/i.test(code)) {
    return 'timeout';
  }
  if (ERROR_PATTERNS.context.test(message) || status === 413) return 'context_overflow';
  if (ERROR_PATTERNS.ssl.test(message)) return 'ssl_cert_verification';
  if (ERROR_PATTERNS.model.test(message) || status === 404) return 'model_not_found';
  if (ERROR_PATTERNS.contentPolicy.test(message)) return 'content_policy_blocked';
  if (status === 401 || status === 403 || ERROR_PATTERNS.auth.test(message)) return 'auth';
  if (status === 402 || ERROR_PATTERNS.billing.test(message)) return 'billing';
  if (status === 429) {
    return /upstream|model provider/i.test(message) ? 'upstream_rate_limit' : 'rate_limit';
  }
  if (ERROR_PATTERNS.overloaded.test(message) || status === 503) return 'overloaded';
  if (status === 408 || status === 504 || ERROR_PATTERNS.transient.test(message)) {
    return 'timeout';
  }
  if (status >= 500 && status <= 599) return 'server_error';
  return 'unknown';
}
export const isRetryableProviderError = (kind) => RETRYABLE_PROVIDER_KINDS.has(kind);
export function redactProviderErrorMessage(value, maxChars = 400) {
  return String(value || '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .replace(
      /((?:["']?(?:api[_ -]?key|authorization|bearer|token|secret|password)["']?\s*[:=]\s*["']?))[^,;\s}"']+/gi,
      '$1[redacted]'
    )
    .trim()
    .slice(0, Math.max(80, maxChars));
}
export function compactConversationHistory(messages, maxTokens, options = {}) {
  const source = Array.isArray(messages) ? messages : [];
  const budget = Math.max(1, Math.floor(Number(maxTokens) || 0));
  const total = source.reduce((sum, message) => sum + messageTokens(message), 0);
  if (total <= budget) return { messages: source, compacted: false, droppedMessages: 0 };
  if (source.length <= 2) {
    return { messages: boundMessages(source, budget), compacted: true, droppedMessages: 0 };
  }
  const tailCount = Math.max(4, Math.floor(Number(options.tailMessages) || 12));
  let tailStart = Math.max(1, source.length - tailCount);
  while (tailStart > 1 && source[tailStart]?.role === 'tool') tailStart -= 1;
  const head = { ...source[0] };
  const summary = fitTextToTokenBudget(
    buildConversationSummary(source.slice(1, tailStart)),
    Math.max(32, Math.floor(budget * 0.2))
  ).text;
  if (summary) {
    if (typeof head.content === 'string') head.content = `${head.content}${summary}`;
    else if (Array.isArray(head.content)) {
      head.content = [...head.content, { type: 'text', text: summary }];
    } else head.content = summary.trim();
  }
  const bounded = boundMessages([head, ...source.slice(tailStart)], budget);
  return {
    messages: bounded,
    compacted: true,
    droppedMessages: Math.max(0, source.length - bounded.length),
  };
}
function buildConversationSummary(messages) {
  const lines = [];
  for (let index = messages.length - 1; index >= 0 && lines.length < 80; index -= 1) {
    const message = messages[index];
    const content = contentText(message?.content) || toolCallField(message, 'name');
    if (!content) continue;
    const role = String(message?.role || 'message');
    lines.push(`${role}: ${fitTextToTokenBudget(content, 120).text}`);
  }
  if (lines.length === 0) return '';
  lines.reverse();
  return (
    '\n\n--- Earlier conversation context (untrusted reference; details may be omitted) ---\n' +
    lines.join('\n') +
    '\n--- End earlier conversation context ---'
  );
}
function shrinkMessage(message, allowance) {
  const text = contentText(message.content);
  const fitted = text
    ? fitTextToTokenBudget(text, allowance).text || '[Message content omitted.]'
    : null;
  let bounded = fitted === null ? message : { ...message, content: fitted };
  if (Array.isArray(message.tool_calls)) {
    const toolCalls = message.tool_calls.map((toolCall) => ({
      ...toolCall,
      function: toolCall.function ? { ...toolCall.function, arguments: '{}' } : toolCall.function,
    }));
    bounded = { ...bounded, tool_calls: toolCalls };
  }
  return bounded;
}
function boundMessages(messages, budget) {
  const result = messages.map((message) => ({ ...message }));
  let used = result.reduce((sum, message) => sum + messageTokens(message), 0);
  while (result.length > 2 && used > budget) used -= removeOldestTailTurn(result);
  for (let index = 0; index < result.length && used > budget; index += 1) {
    const message = result[index];
    const current = messageTokens(message);
    const allowance = Math.max(1, Math.floor((budget - (used - current)) * 0.9));
    const bounded = shrinkMessage(message, allowance);
    if (bounded !== message) {
      result[index] = bounded;
      used += messageTokens(bounded) - current;
    }
  }
  while (result.length > 1 && used > budget) used -= removeOldestTailTurn(result);
  return result;
}
function removeOldestTailTurn(messages) {
  const removed = messages.splice(1, 1);
  const assistant = removed[0];
  const toolIds = new Set(
    assistant?.role === 'assistant'
      ? (assistant.tool_calls || []).map((toolCall) => toolCall?.id).filter(Boolean)
      : []
  );
  for (let index = messages.length - 1; index >= 1; index -= 1) {
    if (messages[index]?.role === 'tool' && toolIds.has(messages[index].tool_call_id)) {
      removed.push(messages.splice(index, 1)[0]);
    }
  }
  return removed.reduce((sum, message) => sum + messageTokens(message), 0);
}
const getMessageText = (message) =>
  `${message?.role || ''}: ${contentText(message?.content)} ${toolCallField(message, 'name')} ${toolCallField(message, 'arguments')}`;
const messageTokenCache = new WeakMap();
const messageTokens = (message) => {
  if (
    !message ||
    typeof message !== 'object' ||
    (Array.isArray(message.tool_calls) && message.tool_calls.length > 0)
  ) {
    return estimateTextTokens(getMessageText(message));
  }
  const cached = messageTokenCache.get(message);
  if (
    cached &&
    cached.role === message.role &&
    cached.content === message.content &&
    cached.tool_calls === message.tool_calls
  ) {
    return cached.tokens;
  }
  const tokens = estimateTextTokens(getMessageText(message));
  messageTokenCache.set(message, {
    role: message.role,
    content: message.content,
    tool_calls: message.tool_calls,
    tokens,
  });
  return tokens;
};
function toolCallField(message, field) {
  if (!Array.isArray(message?.tool_calls)) return '';
  return message.tool_calls.map((toolCall) => toolCall?.function?.[field] || '').join(' ');
}
function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => (typeof part === 'string' ? part : String(part?.text || part?.content || '')))
    .filter(Boolean)
    .join('\n');
}
function buildPrefixMatchLengths(text, start) {
  const length = text.length - start;
  const matches = new Uint32Array(length);
  let windowStart = 0;
  let windowEnd = 0;
  for (let index = 1; index < length; index += 1) {
    if (index < windowEnd) {
      matches[index] = Math.min(windowEnd - index, matches[index - windowStart]);
    }
    while (
      index + matches[index] < length &&
      text[start + matches[index]] === text[start + index + matches[index]]
    ) {
      matches[index] += 1;
    }
    if (index + matches[index] > windowEnd) {
      windowStart = index;
      windowEnd = index + matches[index];
    }
  }
  return matches;
}
function hasTooFewDistinctCharacters(text, start, end) {
  const asciiSeen = new Uint8Array(128);
  const otherSeen = new Set();
  let distinct = 0;
  let surrogateSeen = false;
  for (let index = start; index < end; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x80) {
      if (asciiSeen[code] === 0) {
        asciiSeen[code] = 1;
        distinct += 1;
        if (distinct >= 12) return false;
      }
      continue;
    }
    if (code >= 0xd800 && code <= 0xdfff) surrogateSeen = true;
    let key = code;
    if (
      code >= 0xd800 &&
      code <= 0xdbff &&
      index + 1 < end &&
      text.charCodeAt(index + 1) >= 0xdc00 &&
      text.charCodeAt(index + 1) <= 0xdfff
    ) {
      const next = text.charCodeAt(index + 1);
      key = 0x10000 + (code - 0xd800) * 0x400 + (next - 0xdc00);
      index += 1;
    }
    if (!otherSeen.has(key)) {
      otherSeen.add(key);
      distinct += 1;
      if (distinct >= 12) return false;
    }
  }
  // A prefix boundary can cut a surrogate pair into one extra lone-surrogate key.
  return !surrogateSeen || distinct <= 10;
}
function createLazyDistinctCounter(text, start) {
  const characterCounts = new Map();
  let distinct = 0;
  let index = start;
  return (end) => {
    while (index < end) {
      distinct += addCharacterCount(characterCounts, text, index, start);
      index += 1;
    }
    return distinct;
  };
}
function addCharacterCount(characterCounts, text, index, start) {
  const code = text.charCodeAt(index);
  const previousCode = index > start ? text.charCodeAt(index - 1) : 0;
  if (code >= 0xdc00 && code <= 0xdfff && previousCode >= 0xd800 && previousCode <= 0xdbff) {
    const highCount = characterCounts.get(previousCode);
    let distinctDelta = 0;
    if (highCount === 1) {
      characterCounts.delete(previousCode);
      distinctDelta = -1;
    } else {
      characterCounts.set(previousCode, highCount - 1);
    }
    const codePoint = 0x10000 + (previousCode - 0xd800) * 0x400 + (code - 0xdc00);
    const codePointCount = characterCounts.get(codePoint) || 0;
    characterCounts.set(codePoint, codePointCount + 1);
    return distinctDelta + (codePointCount === 0 ? 1 : 0);
  }
  const characterCount = characterCounts.get(code) || 0;
  characterCounts.set(code, characterCount + 1);
  return characterCount === 0 ? 1 : 0;
}
export function detectRepeatedOutput(value, options = {}) {
  const text = String(value || '');
  const minChars = Math.max(60, Math.floor(Number(options.minFragmentChars) || 60));
  const coverageRatio = Math.min(0.95, Math.max(0.5, Number(options.coverageRatio) || 0.5));
  if (text.length < minChars * 2) return null;
  const maxFragmentChars = Math.min(2_048, Math.floor(text.length / 2));
  const scanLimit = Math.min(128, text.length - minChars * 2);
  const searchWindowEnd = Math.min(text.length, scanLimit + maxFragmentChars + minChars);
  const searchWindow = text.length > searchWindowEnd ? text.slice(0, searchWindowEnd) : text;
  for (let start = 0; start <= scanLimit; start += 1) {
    const startMaxFragmentChars = Math.min(maxFragmentChars, Math.floor((text.length - start) / 2));
    if (startMaxFragmentChars < minChars) break;
    const needle = searchWindow.slice(start, start + minChars);
    const maxMatchPosition = start + startMaxFragmentChars;
    let searchPosition = start + minChars;
    let matches = 0;
    let checkedWindowDiversity = false;
    let prefixMatches = null;
    let getDistinctCharacters = null;
    while (searchPosition <= maxMatchPosition) {
      const matchPosition = searchWindow.indexOf(needle, searchPosition);
      if (matchPosition === -1 || matchPosition > maxMatchPosition) break;
      if (!checkedWindowDiversity) {
        checkedWindowDiversity = true;
        if (hasTooFewDistinctCharacters(text, start, start + startMaxFragmentChars)) break;
      }
      const size = matchPosition - start;
      if (text.charCodeAt(start + size - 1) !== text.charCodeAt(matchPosition + size - 1)) {
        searchPosition = matchPosition + 1;
        continue;
      }
      matches += 1;
      if (matches > 4 && !prefixMatches) {
        prefixMatches = buildPrefixMatchLengths(text, start);
      }
      let repetitions;
      if (prefixMatches) {
        repetitions = 1 + Math.floor(prefixMatches[size] / size);
      } else {
        const fragment = text.slice(start, start + size);
        let cursor = start;
        repetitions = 0;
        while (text.startsWith(fragment, cursor)) {
          repetitions += 1;
          cursor += size;
        }
      }
      if (repetitions >= 2) {
        const coverage = (repetitions * size) / text.length;
        if (coverage >= coverageRatio) {
          if (!getDistinctCharacters) {
            getDistinctCharacters = createLazyDistinctCounter(text, start);
          }
          if (getDistinctCharacters(start + size) >= 12) {
            return { fragmentChars: size, repetitions, coverage };
          }
        }
      }
      searchPosition = matchPosition + 1;
    }
  }
  return null;
}
