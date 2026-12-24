/** @fileoverview Built-in Chrome text-to-speech wrapper: voice availability and */
/** @module ChatSpeech */
import { callSafely } from './ChatDom.js';
const DEFAULT_MAX_CHARS = 1000;
const DEFAULT_LANGUAGE = 'en-US';
const SPEECH_RATE = 1.05;
const SPEECH_PITCH = 1;
const TRUNCATION_NOTE = ' The rest is in the chat.';
const GOOGLE_VOICE_PATTERN = /google/i;
const NATURAL_VOICE_PATTERN = /natural|neural|enhanced|premium|studio/i;
const TOOL_CHATTER_LINE_PATTERN =
  /^(?:[-*]\s*)?(?:loaded skill:|loading skill:|using custom instruction:|response stopped|processing \d+ dropped file|✅ tool\b|❌\s*(?:error|failed)|⚠️\s*(?:no final answer|the model returned))/i;
let speechGeneration = 0;
let pendingSpeechCancel = null;
function getTtsApi() {
  if (typeof chrome === 'undefined' || !chrome || !chrome.tts) return null;
  return chrome.tts;
}
function cancelPendingSpeech() {
  const cancel = pendingSpeechCancel;
  pendingSpeechCancel = null;
  if (typeof cancel === 'function') cancel();
}
function stopChromeTts() {
  const tts = getTtsApi();
  if (!tts || typeof tts.stop !== 'function') return;
  try {
    tts.stop(() => {
      try {
        void chrome.runtime?.lastError;
      } catch (_) {
        /* ignore */
      }
    });
  } catch (_) {
    /* ignore */
  }
}
const normalizeLang = (value) =>
  String(value || '')
    .trim()
    .toLowerCase()
    .replace(/_/g, '-');
const primaryLang = (value) => normalizeLang(value).split('-')[0] || '';
function compareVoices(a, b) {
  const nameA = String(a?.voiceName || '');
  const nameB = String(b?.voiceName || '');
  if (nameA !== nameB) return nameA < nameB ? -1 : 1;
  const langA = String(a?.lang || '');
  const langB = String(b?.lang || '');
  if (langA === langB) return 0;
  return langA < langB ? -1 : 1;
}
const sortVoices = (voices, ranker) =>
  [...voices].sort((a, b) => {
    const rankA = ranker(a);
    const rankB = ranker(b);
    for (let i = 0; i < rankA.length; i += 1) {
      if (rankA[i] !== rankB[i]) return rankA[i] - rankB[i];
    }
    return compareVoices(a, b);
  });
function voiceRank(voice, requestedLang) {
  const name = String(voice?.voiceName || '');
  const lang = normalizeLang(voice?.lang);
  const eventTypes = voice?.eventTypes;
  const supportsEnd =
    !Array.isArray(eventTypes) || eventTypes.length === 0 || eventTypes.includes('end');
  return [
    voice?.remote === true ? 0 : 1,
    GOOGLE_VOICE_PATTERN.test(name) ? 0 : 1,
    lang === requestedLang ? 0 : 1,
    NATURAL_VOICE_PATTERN.test(name) ? 0 : 1,
    supportsEnd ? 0 : 1,
  ];
}
export function isSpeechAvailable() {
  const tts = getTtsApi();
  return Boolean(tts && typeof tts.speak === 'function');
}
// prettier-ignore
export const getSpeechVoices = () =>
  new Promise((resolve) => {
    const tts = getTtsApi();
    if (!tts || typeof tts.getVoices !== 'function') {
      resolve([]);
      return;
    }
    try {
      tts.getVoices((voices) => {
        try {
          void chrome.runtime?.lastError;
        } catch (_) {
          resolve([]);
          return;
        }
        resolve(Array.isArray(voices) ? voices.filter((voice) => voice && typeof voice === 'object') : []);
      });
    } catch (_) {
      resolve([]);
    }
  });
// prettier-ignore
export function pickPreferredVoice(voices, lang = DEFAULT_LANGUAGE) {
  if (!Array.isArray(voices)) return null;
  const candidates = voices.filter((voice) => voice && typeof voice === 'object');
  if (candidates.length === 0) return null;
  const requested = normalizeLang(lang) || DEFAULT_LANGUAGE;
  const requestedPrimary = primaryLang(requested);
  const matching = candidates.filter((voice) => {
    const voiceLang = normalizeLang(voice?.lang);
    if (!voiceLang) return false;
    return voiceLang === requested || primaryLang(voiceLang) === requestedPrimary;
  });
  if (matching.length > 0) return sortVoices(matching, (voice) => voiceRank(voice, requested))[0];
  return sortVoices(candidates, (voice) => [voice.default === true || voice.isDefault === true ? 0 : 1, voice.remote === true ? 0 : 1])[0];
}
function resolveMaxChars(maxChars) {
  if (maxChars === undefined || maxChars === null) return DEFAULT_MAX_CHARS;
  const numeric = Math.floor(Number(maxChars));
  if (!Number.isFinite(numeric)) return DEFAULT_MAX_CHARS;
  return numeric > 0 ? numeric : 0;
}
function truncateToLimit(value, limit) {
  if (value.length <= limit) return value;
  const available = limit - TRUNCATION_NOTE.length;
  if (available <= 0) return value.slice(0, limit).trim();
  const candidate = value.slice(0, available);
  let match;
  let lastBoundary = -1;
  const sentencePattern = /[.!?](?=\s|$)/g;
  while ((match = sentencePattern.exec(candidate)) !== null) lastBoundary = match.index + 1;
  let cut;
  if (lastBoundary > 0) cut = candidate.slice(0, lastBoundary).trimEnd();
  else {
    const lastSpace = candidate.lastIndexOf(' ');
    cut = (lastSpace > 0 ? candidate.slice(0, lastSpace) : candidate).trimEnd();
  }
  if (!cut) return value.slice(0, limit).trim();
  return `${cut}${TRUNCATION_NOTE}`;
}
// prettier-ignore
const SECRET_SPEECH_RULES = [
  [/-----BEGIN[^-]+-----[\s\S]*?-----END[^-]+-----/g, ' redacted '],
  [/\bsk-[A-Za-z0-9_-]{16,}\b/g, ' redacted '],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}\b/gi, ' redacted '],
  [/\b(api[ _-]?key|access[ _-]?token|refresh[ _-]?token|secret|password|passwd|authorization)\s*[:=]\s*\S+/gi, '$1 redacted'],
];
const HTML_ENTITY_RULES = [
  [/&nbsp;/gi, ' '],
  [/&amp;/gi, '&'],
  [/&lt;/gi, '<'],
  [/&gt;/gi, '>'],
  [/&quot;/gi, '"'],
  [/&#39;/g, "'"],
];
// prettier-ignore
export function prepareTextForSpeech(text, maxChars = DEFAULT_MAX_CHARS) {
  const limit = resolveMaxChars(maxChars);
  let value = typeof text === 'string' ? text : text == null ? '' : String(text);
  if (!value.trim() || limit <= 0) return '';
  value = value.replace(/\r\n?/g, '\n');
  for (const pattern of [/```[\s\S]*?```/g, /~~~[\s\S]*?~~~/g, /```[\s\S]*$/g, /~~~[\s\S]*$/g, /`[^`\n]*`/g]) value = value.replace(pattern, ' ');
  for (const [pattern, replacement] of SECRET_SPEECH_RULES) value = value.replace(pattern, replacement);
  value = value.replace(/<!--[\s\S]*?-->/g, ' ');
  value = value.replace(/<[^>]+>/g, ' ');
  for (const [pattern, replacement] of HTML_ENTITY_RULES) value = value.replace(pattern, replacement);
  for (const [pattern, replacement] of [
    [/!\[([^\]]*)\]\([^)]*\)/g, '$1'],
    [/\[([^\]]+)\]\([^)]*\)/g, '$1'],
    [/\[([^\]]+)\]\[[^\]]*\]/g, '$1'],
    [/\b(?:https?:\/\/|www\.)[^\s<>"'`]+/gi, ' '],
  ])
    value = value.replace(pattern, replacement);
  value = value.replace(/^[ \t]*\|?[ \t:|-]*-[ \t:|-]*\|?[ \t]*$/gm, ' ');
  value = value.replace(/\|/g, ' ');
  for (const [pattern, replacement] of [
    [/^[ \t]{0,3}#{1,6}[ \t]+/gm, ''],
    [/^[ \t]{0,3}>[ \t]?/gm, ''],
    [/^[ \t]{0,3}(?:[-*+]|\d+[.)])[ \t]+/gm, ''],
    [/^[ \t]{0,3}(?:[-*_][ \t]*){3,}$/gm, ' '],
    [/(\*\*|__|~~|\*|_|`)/g, ''],
  ])
    value = value.replace(pattern, replacement);
  value = value.replace(/[\p{Extended_Pictographic}\p{Regional_Indicator}\p{Emoji_Modifier}]/gu, '');
  for (const pattern of [/\uFE0F/g, /\uFE0E/g, /\u200D/g, /\u20E3/g]) value = value.replace(pattern, '');
  value = value
    .split('\n')
    .filter((line) => !TOOL_CHATTER_LINE_PATTERN.test(line.trim()))
    .join('\n');
  value = value.replace(/\s+/g, ' ').trim();
  return value ? truncateToLimit(value, limit) : '';
}
export async function speakText(text, handlers = {}) {
  const { onStart, onEnd, onError } = handlers || {};
  const generation = ++speechGeneration;
  cancelPendingSpeech();
  stopChromeTts();
  const cleaned = prepareTextForSpeech(text);
  if (!cleaned) {
    callSafely(onEnd);
    return false;
  }
  if (!isSpeechAvailable()) {
    const error = new Error('Text-to-speech is not available');
    error.code = 'unavailable';
    callSafely(onError, error);
    return false;
  }
  const voices = await getSpeechVoices();
  if (generation !== speechGeneration) return false;
  const tts = getTtsApi();
  if (!tts || typeof tts.speak !== 'function') {
    const error = new Error('Text-to-speech is not available');
    error.code = 'unavailable';
    callSafely(onError, error);
    return false;
  }
  const voice = pickPreferredVoice(voices, DEFAULT_LANGUAGE);
  const speakOptions = { rate: SPEECH_RATE, pitch: SPEECH_PITCH, volume: 1, enqueue: false };
  if (voice?.voiceName) speakOptions.voiceName = voice.voiceName;
  else speakOptions.lang = DEFAULT_LANGUAGE;
  return new Promise((resolve) => {
    let settled = false;
    let started = false;
    const finish = (ok, error = null) => {
      if (settled) return;
      settled = true;
      if (pendingSpeechCancel === cancel) pendingSpeechCancel = null;
      if (error) callSafely(onError, error);
      else if (ok) callSafely(onEnd);
      resolve(ok);
    };
    const cancel = () => {
      if (settled) return;
      settled = true;
      if (pendingSpeechCancel === cancel) pendingSpeechCancel = null;
      resolve(false);
    };
    pendingSpeechCancel = cancel;
    speakOptions.onEvent = (event) => {
      if (generation !== speechGeneration) return;
      const type = event?.type;
      if (type === 'start') {
        if (!started) {
          started = true;
          callSafely(onStart);
        }
      } else if (type === 'end') finish(true);
      else if (type === 'error') {
        const error = new Error(event?.errorMessage || event?.error || 'Text-to-speech failed');
        error.code = 'tts-error';
        finish(false, error);
      } else if (type === 'cancelled' || type === 'interrupted') {
        const error = new Error('Text-to-speech was interrupted');
        error.code = 'tts-cancelled';
        finish(false, error);
      }
    };
    try {
      tts.speak(cleaned, speakOptions, () => {
        if (generation !== speechGeneration) return;
        try {
          const lastError = chrome.runtime?.lastError;
          if (lastError) {
            const error = new Error(lastError.message || 'Text-to-speech failed');
            error.code = 'tts-error';
            finish(false, error);
          }
        } catch (_) {
          /* ignore */
        }
      });
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      failure.code = failure.code || 'tts-error';
      finish(false, failure);
    }
  });
}
export function stopSpeaking() {
  speechGeneration += 1;
  cancelPendingSpeech();
  stopChromeTts();
}
export function resetSpeechForTests() {
  speechGeneration += 1;
  cancelPendingSpeech();
  pendingSpeechCancel = null;
}
