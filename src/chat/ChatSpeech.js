/** @fileoverview Built-in Chrome text-to-speech wrapper: voice availability and */
/** @module ChatSpeech */
import { callSafely } from './ChatDom.js';
const DEFAULT_MAX_CHARS = 1000;
const DEFAULT_LANGUAGE = 'en-US';
const SPEECH_RATE = 1.05;
const SPEECH_PITCH = 1;
const SYNTH_VOICE_LOAD_TIMEOUT_MS = 1200;
const TRUNCATION_NOTE = ' The rest is in the chat.';
const GOOGLE_VOICE_PATTERN = /google/i;
const NATURAL_VOICE_PATTERN = /natural|neural|enhanced|premium|studio|wavenet|mimic|piper/i;
const TOOL_CHATTER_LINE_PATTERN =
  /^(?:[-*]\s*)?(?:loaded skill:|loading skill:|using custom instruction:|response stopped|processing \d+ dropped file|✅ tool\b|❌\s*(?:error|failed)|⚠️\s*(?:no final answer|the model returned))/i;
const CODE_RULES = [
  [/```[\s\S]*?```|~~~[\s\S]*?~~~/g, ' '],
  [/```[\s\S]*$|~~~[\s\S]*$/g, ' '],
  [/`[^`\n]*`/g, ' '],
];
const SECRET_SPEECH_RULES = [
  [/-----BEGIN[^-]+-----[\s\S]*?-----END[^-]+-----/g, ' redacted '],
  [/\bsk-[A-Za-z0-9_-]{16,}\b/g, ' redacted '],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}\b/gi, ' redacted '],
  [
    /\b(api[ _-]?key|access[ _-]?token|refresh[ _-]?token|secret|password|passwd|authorization)\s*[:=]\s*\S+/gi,
    '$1 redacted',
  ],
];
const HTML_ENTITY_RULES = [
  [/&nbsp;/gi, ' '],
  [/&amp;/gi, '&'],
  [/&lt;/gi, '<'],
  [/&gt;/gi, '>'],
  [/&quot;/gi, '"'],
  [/&#39;/g, "'"],
];
const LINK_RULES = [
  [/!\[([^\]]*)\]\([^)]*\)/g, '$1'],
  [/\[([^\]]+)\]\([^)]*\)/g, '$1'],
  [/\[([^\]]+)\]\[[^\]]*\]/g, '$1'],
  [/\b(?:https?:\/\/|www\.)[^\s<>"'`]+/gi, ' '],
];
const BLOCK_RULES = [
  [/^[ \t]{0,3}#{1,6}[ \t]+/gm, ''],
  [/^[ \t]{0,3}>[ \t]?/gm, ''],
  [/^[ \t]{0,3}(?:[-*+]|\d+[.)])[ \t]+/gm, ''],
  [/^[ \t]{0,3}(?:[-*_][ \t]*){3,}$/gm, ' '],
  [/(\*\*|__|~~|\*|_|`)/g, ''],
];
const applyReplacements = (value, rules) =>
  rules.reduce((out, [pattern, replacement]) => out.replace(pattern, replacement), value);
const CURRENCY_UNITS = {
  $: { major: ['dollar', 'dollars'], minor: ['cent', 'cents'] },
  '€': { major: ['euro', 'euros'], minor: ['cent', 'cents'] },
  '£': { major: ['pound', 'pounds'], minor: ['penny', 'pence'] },
};
const SPEECH_OPERATOR_RULES = [
  [/(?<![A-Za-z0-9])(\d+(?:\.\d+)?)\s*[x×*]\s*(\d+(?:\.\d+)?)(?![A-Za-z0-9])/gi, '$1 times $2'],
  [/(?<![\d/])(\d+(?:\.\d+)?)\s*[÷/]\s*(\d+(?:\.\d+)?)(?![\d/])/g, '$1 divided by $2'],
];
const CURRENCY_PATTERN = /([$€£])\s?(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?(?!\d|\.\d)/g;
const O_CLOCK_PATTERN = /\b(?<![\d:])([01]?\d|2[0-3]):00(?![0-9:])(?!\s*(?:a\.?m\.?|p\.?m\.?)\b)/gi;
const LEADING_MINUTE_PATTERN = /\b(?<![\d:])([01]?\d|2[0-3]):0([1-9])(?![0-9:])/g;
const pluralizeCount = (count, [singular, plural]) => `${count} ${count === 1 ? singular : plural}`;
function formatCurrencyAmount(symbol, whole, cents) {
  const units = CURRENCY_UNITS[symbol];
  const major = Number(whole.replace(/,/g, ''));
  const minor = cents ? Number(cents.padEnd(2, '0')) : 0;
  if (minor <= 0) return pluralizeCount(major, units.major);
  if (major <= 0) return pluralizeCount(minor, units.minor);
  return `${pluralizeCount(major, units.major)} and ${pluralizeCount(minor, units.minor)}`;
}
function normalizeSpeechNumbers(value) {
  let normalized = applyReplacements(value, SPEECH_OPERATOR_RULES);
  normalized = normalized.replace(CURRENCY_PATTERN, (_, symbol, whole, cents) =>
    formatCurrencyAmount(symbol, whole, cents)
  );
  normalized = normalized.replace(O_CLOCK_PATTERN, (_, hour) => `${Number(hour)} o'clock`);
  return normalized.replace(
    LEADING_MINUTE_PATTERN,
    (_, hour, minute) => `${Number(hour)} oh ${Number(minute)}`
  );
}
let speechGeneration = 0;
let pendingSpeechCancel = null;
function getTtsApi() {
  if (typeof chrome === 'undefined' || !chrome || !chrome.tts) return null;
  return chrome.tts;
}
function getWebSpeechApi() {
  if (typeof window === 'undefined' || !window) return null;
  const synth = window.speechSynthesis;
  const Utterance = window.SpeechSynthesisUtterance;
  if (!synth || typeof synth.speak !== 'function' || typeof Utterance !== 'function') return null;
  return { synth, Utterance };
}
function getVoiceName(voice) {
  return String(voice?.voiceName || voice?.name || '');
}
function isRemoteVoice(voice) {
  return voice?.remote === true || voice?.localService === false;
}
function cancelPendingSpeech() {
  const cancel = pendingSpeechCancel;
  pendingSpeechCancel = null;
  callSafely(cancel);
}
function stopChromeTts() {
  const tts = getTtsApi();
  if (!tts || typeof tts.stop !== 'function') return;
  callSafely(tts.stop, () =>
    callSafely(() => {
      void chrome.runtime?.lastError;
    })
  );
}
function stopSpeechEngines() {
  const webSpeech = getWebSpeechApi();
  if (webSpeech && typeof webSpeech.synth.cancel === 'function')
    callSafely(() => webSpeech.synth.cancel());
  stopChromeTts();
}
function filterVoices(voices) {
  return Array.isArray(voices) ? voices.filter((voice) => voice && typeof voice === 'object') : [];
}
const normalizeLang = (value) =>
  String(value || '')
    .trim()
    .toLowerCase()
    .replace(/_/g, '-');
const primaryLang = (value) => normalizeLang(value).split('-')[0] || '';
function compareVoices(a, b) {
  const nameA = getVoiceName(a);
  const nameB = getVoiceName(b);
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
  const name = getVoiceName(voice);
  const lang = normalizeLang(voice?.lang);
  const eventTypes = voice?.eventTypes;
  const supportsEnd =
    !Array.isArray(eventTypes) || eventTypes.length === 0 || eventTypes.includes('end');
  return [
    isRemoteVoice(voice) ? 0 : 1,
    GOOGLE_VOICE_PATTERN.test(name) ? 0 : 1,
    lang === requestedLang ? 0 : 1,
    NATURAL_VOICE_PATTERN.test(name) ? 0 : 1,
    voice?.default === true || voice?.isDefault === true ? 0 : 1,
    supportsEnd ? 0 : 1,
  ];
}
export function isSpeechAvailable() {
  if (getWebSpeechApi()) return true;
  const tts = getTtsApi();
  return Boolean(tts && typeof tts.speak === 'function');
}
function readSynthVoices(synth) {
  try {
    if (typeof synth.getVoices !== 'function') return [];
    return filterVoices(synth.getVoices());
  } catch (_) {
    return [];
  }
}
function waitForSynthVoices(synth) {
  const existing = readSynthVoices(synth);
  if (existing.length > 0) return Promise.resolve(existing);
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer != null) clearTimeout(timer);
      try {
        synth.removeEventListener?.('voiceschanged', onVoicesChanged);
      } catch (_) {
        /* ignore */
      }
      resolve(readSynthVoices(synth));
    };
    const onVoicesChanged = () => finish();
    try {
      if (typeof synth.addEventListener !== 'function') {
        finish();
        return;
      }
      synth.addEventListener('voiceschanged', onVoicesChanged);
    } catch (_) {
      finish();
      return;
    }
    timer = setTimeout(finish, SYNTH_VOICE_LOAD_TIMEOUT_MS);
  });
}
function getChromeTtsVoices() {
  return new Promise((resolve) => {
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
        resolve(filterVoices(voices));
      });
    } catch (_) {
      resolve([]);
    }
  });
}
export async function getSpeechVoices() {
  const webSpeech = getWebSpeechApi();
  if (webSpeech) return waitForSynthVoices(webSpeech.synth);
  return getChromeTtsVoices();
}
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
  return sortVoices(candidates, (voice) => [
    voice.default === true || voice.isDefault === true ? 0 : 1,
    isRemoteVoice(voice) ? 0 : 1,
  ])[0];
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
  let lastBoundary = -1;
  for (const match of candidate.matchAll(/[.!?](?=\s|$)/g)) lastBoundary = match.index + 1;
  let cut;
  if (lastBoundary > 0) cut = candidate.slice(0, lastBoundary).trimEnd();
  else {
    const lastSpace = candidate.lastIndexOf(' ');
    cut = (lastSpace > 0 ? candidate.slice(0, lastSpace) : candidate).trimEnd();
  }
  if (!cut) return value.slice(0, limit).trim();
  return `${cut}${TRUNCATION_NOTE}`;
}
export function prepareTextForSpeech(text, maxChars = DEFAULT_MAX_CHARS) {
  const limit = resolveMaxChars(maxChars);
  let value = typeof text === 'string' ? text : String(text ?? '');
  if (!value.trim() || limit <= 0) return '';
  value = value.replace(/\r\n?/g, '\n');
  value = applyReplacements(value, CODE_RULES);
  value = applyReplacements(value, SECRET_SPEECH_RULES);
  value = value.replace(/<!--[\s\S]*?-->/g, ' ');
  value = value.replace(/<[^>]+>/g, ' ');
  value = applyReplacements(value, HTML_ENTITY_RULES);
  value = applyReplacements(value, LINK_RULES);
  value = normalizeSpeechNumbers(value);
  value = value.replace(/^[ \t]*\|?[ \t:|-]*-[ \t:|-]*\|?[ \t]*$/gm, ' ');
  value = value.replace(/\|/g, ' ');
  value = applyReplacements(value, BLOCK_RULES);
  value = value.replace(
    /[\p{Extended_Pictographic}\p{Regional_Indicator}\p{Emoji_Modifier}]/gu,
    ''
  );
  value = value.replace(/\uFE0F|\uFE0E|\u200D|\u20E3/g, '');
  value = value
    .split('\n')
    .filter((line) => !TOOL_CHATTER_LINE_PATTERN.test(line.trim()))
    .join('\n');
  value = value.replace(/\s+/g, ' ').trim();
  return value ? truncateToLimit(value, limit) : '';
}
function speakWithWebSpeech(webSpeech, cleaned, voices, generation, handlers) {
  const { onStart, onEnd, onError } = handlers || {};
  const speechError = (message, code) => Object.assign(new Error(message), { code });
  const voice = pickPreferredVoice(voices, DEFAULT_LANGUAGE);
  let utterance;
  try {
    utterance = new webSpeech.Utterance(cleaned);
    utterance.lang = voice?.lang || DEFAULT_LANGUAGE;
    if (voice) utterance.voice = voice;
    utterance.rate = SPEECH_RATE;
    utterance.pitch = SPEECH_PITCH;
    utterance.volume = 1;
  } catch (error) {
    const failure = error instanceof Error ? error : new Error(String(error));
    failure.code = failure.code || 'tts-error';
    callSafely(onError, failure);
    return Promise.resolve(false);
  }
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
    utterance.onstart = () => {
      if (generation !== speechGeneration || settled || started) return;
      started = true;
      callSafely(onStart);
    };
    utterance.onend = () => {
      if (generation !== speechGeneration) return;
      finish(true);
    };
    utterance.onerror = (event) => {
      if (generation !== speechGeneration) return;
      const code = typeof event?.error === 'string' ? event.error : '';
      if (code === 'canceled' || code === 'interrupted') {
        finish(false, speechError('Text-to-speech was interrupted', 'tts-cancelled'));
        return;
      }
      finish(false, speechError(code || 'Text-to-speech failed', 'tts-error'));
    };
    try {
      webSpeech.synth.speak(utterance);
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      failure.code = failure.code || 'tts-error';
      finish(false, failure);
    }
  });
}
export async function speakText(text, handlers = {}) {
  const { onStart, onEnd, onError } = handlers || {};
  const generation = ++speechGeneration;
  cancelPendingSpeech();
  stopSpeechEngines();
  const cleaned = prepareTextForSpeech(text);
  if (!cleaned) {
    callSafely(onEnd);
    return false;
  }
  const speechError = (message, code) => Object.assign(new Error(message), { code });
  const failUnavailable = () => {
    callSafely(onError, speechError('Text-to-speech is not available', 'unavailable'));
    return false;
  };
  if (!isSpeechAvailable()) return failUnavailable();
  const voices = await getSpeechVoices();
  if (generation !== speechGeneration) return false;
  const webSpeech = getWebSpeechApi();
  if (webSpeech && voices.length > 0)
    return speakWithWebSpeech(webSpeech, cleaned, voices, generation, handlers);
  const tts = getTtsApi();
  if (!tts || typeof tts.speak !== 'function') {
    if (webSpeech) return speakWithWebSpeech(webSpeech, cleaned, voices, generation, handlers);
    return failUnavailable();
  }
  let chromeVoices = voices;
  if (webSpeech && chromeVoices.length === 0) {
    chromeVoices = await getChromeTtsVoices();
    if (generation !== speechGeneration) return false;
  }
  const voice = pickPreferredVoice(chromeVoices, DEFAULT_LANGUAGE);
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
        finish(
          false,
          speechError(event?.errorMessage || event?.error || 'Text-to-speech failed', 'tts-error')
        );
      } else if (type === 'cancelled' || type === 'interrupted') {
        finish(false, speechError('Text-to-speech was interrupted', 'tts-cancelled'));
      }
    };
    try {
      tts.speak(cleaned, speakOptions, () => {
        if (generation !== speechGeneration) return;
        try {
          const lastError = chrome.runtime?.lastError;
          if (lastError)
            finish(false, speechError(lastError.message || 'Text-to-speech failed', 'tts-error'));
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
  stopSpeechEngines();
}
export function resetSpeechForTests() {
  speechGeneration += 1;
  cancelPendingSpeech();
  pendingSpeechCancel = null;
}
