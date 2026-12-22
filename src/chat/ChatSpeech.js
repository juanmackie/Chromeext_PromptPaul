/**
 * @fileoverview Chat Speech Module - Built-in Chrome text-to-speech wrapper
 *
 * Responsibilities:
 * - Check chrome.tts availability and list installed voices
 * - Deterministically pick a natural voice matching the requested language
 * - Clean assistant replies for speech (strip Markdown/code/links/emoji)
 * - Speak one utterance at a time with stale-callback protection
 *
 * @module ChatSpeech
 */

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

function callSafely(callback, ...args) {
  if (typeof callback !== 'function') return;
  try {
    callback(...args);
  } catch (_) {
    // Voice callbacks must never throw into the TTS event loop.
  }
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
        // Ignore lastError when nothing was speaking.
      }
    });
  } catch (_) {
    // Stopping an idle TTS engine is harmless.
  }
}

function normalizeLang(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/_/g, '-');
}

function primaryLang(value) {
  return normalizeLang(value).split('-')[0] || '';
}

function compareVoices(a, b) {
  const nameA = String(a?.voiceName || '');
  const nameB = String(b?.voiceName || '');
  if (nameA < nameB) return -1;
  if (nameA > nameB) return 1;
  const langA = String(a?.lang || '');
  const langB = String(b?.lang || '');
  if (langA < langB) return -1;
  if (langA > langB) return 1;
  return 0;
}

function sortVoices(voices, ranker) {
  return [...voices].sort((a, b) => {
    const rankA = ranker(a);
    const rankB = ranker(b);
    for (let i = 0; i < rankA.length; i += 1) {
      if (rankA[i] !== rankB[i]) return rankA[i] - rankB[i];
    }
    return compareVoices(a, b);
  });
}

function voiceRank(voice, requestedLang) {
  const name = String(voice?.voiceName || '');
  const lang = normalizeLang(voice?.lang);
  const exactLang = lang === requestedLang ? 0 : 1;
  const remote = voice?.remote === true ? 0 : 1;
  const google = GOOGLE_VOICE_PATTERN.test(name) ? 0 : 1;
  const natural = NATURAL_VOICE_PATTERN.test(name) ? 0 : 1;
  const eventTypes = voice?.eventTypes;
  const supportsEnd =
    !Array.isArray(eventTypes) || eventTypes.length === 0 || eventTypes.includes('end');
  return [remote, google, exactLang, natural, supportsEnd ? 0 : 1];
}

/**
 * Check whether Chrome's built-in text-to-speech API is available.
 * @returns {boolean}
 */
export function isSpeechAvailable() {
  const tts = getTtsApi();
  return Boolean(tts && typeof tts.speak === 'function');
}

/**
 * Read installed Chrome TTS voices. Resolves to an empty list when unavailable.
 * @returns {Promise<Array<Object>>}
 */
export function getSpeechVoices() {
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
        resolve(
          Array.isArray(voices) ? voices.filter((voice) => voice && typeof voice === 'object') : []
        );
      });
    } catch (_) {
      resolve([]);
    }
  });
}

/**
 * Pick the most natural installed voice that matches the requested language.
 *
 * Preference order for matching-language voices: remote voices before local,
 * Google voices first among remote, exact language before same primary
 * language, natural/neural names next, voices advertising an "end" event next.
 * Non-matching languages are used only when no same-language voice exists.
 * The sort is deterministic for identical metadata.
 *
 * @param {Array<Object>} voices - Chrome TTS voice metadata.
 * @param {string} [lang='en-US'] - Requested BCP-47 language.
 * @returns {Object|null} The chosen voice or null.
 */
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

  if (matching.length > 0) {
    return sortVoices(matching, (voice) => voiceRank(voice, requested))[0];
  }

  const fallbackRanker = (voice) => [
    voice.default === true || voice.isDefault === true ? 0 : 1,
    voice.remote === true ? 0 : 1,
  ];
  return sortVoices(candidates, fallbackRanker)[0];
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

  const sentencePattern = /[.!?](?=\s|$)/g;
  let match;
  let lastBoundary = -1;
  while ((match = sentencePattern.exec(candidate)) !== null) {
    lastBoundary = match.index + 1;
  }

  let cut;
  if (lastBoundary > 0) {
    cut = candidate.slice(0, lastBoundary).trimEnd();
  } else {
    const lastSpace = candidate.lastIndexOf(' ');
    cut = (lastSpace > 0 ? candidate.slice(0, lastSpace) : candidate).trimEnd();
  }
  if (!cut) return value.slice(0, limit).trim();
  return `${cut}${TRUNCATION_NOTE}`;
}

/**
 * Clean assistant Markdown into speakable plain text.
 *
 * Removes fenced and inline code, links (keeping link text), bare URLs, HTML
 * remnants, emoji, table pipes, and tool-chatter lines; redacts secret-shaped
 * values; collapses whitespace and truncates at a sentence boundary with a
 * short note within `maxChars`.
 *
 * @param {string} text - Raw assistant reply text.
 * @param {number} [maxChars=1000] - Maximum spoken length.
 * @returns {string} Plain text ready for speech, or '' if empty.
 */
export function prepareTextForSpeech(text, maxChars = DEFAULT_MAX_CHARS) {
  const limit = resolveMaxChars(maxChars);
  let value = typeof text === 'string' ? text : text == null ? '' : String(text);
  if (!value.trim() || limit <= 0) return '';
  value = value.replace(/\r\n?/g, '\n');

  // Remove code blocks (closed and dangling) and inline code entirely.
  value = value.replace(/```[\s\S]*?```/g, ' ');
  value = value.replace(/~~~[\s\S]*?~~~/g, ' ');
  value = value.replace(/```[\s\S]*$/g, ' ');
  value = value.replace(/~~~[\s\S]*$/g, ' ');
  value = value.replace(/`[^`\n]*`/g, ' ');

  // Never speak secret-shaped material.
  value = value.replace(/-----BEGIN[^-]+-----[\s\S]*?-----END[^-]+-----/g, ' redacted ');
  value = value.replace(/\bsk-[A-Za-z0-9_-]{16,}\b/g, ' redacted ');
  value = value.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}\b/gi, ' redacted ');
  value = value.replace(
    /\b(api[ _-]?key|access[ _-]?token|refresh[ _-]?token|secret|password|passwd|authorization)\s*[:=]\s*\S+/gi,
    '$1 redacted'
  );

  // Remove HTML comments, tags, and common entities.
  value = value.replace(/<!--[\s\S]*?-->/g, ' ');
  value = value.replace(/<[^>]+>/g, ' ');
  value = value
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'");

  // Keep link text, drop images' Markdown wrappers, then remove bare URLs.
  value = value.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');
  value = value.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
  value = value.replace(/\[([^\]]+)\]\[[^\]]*\]/g, '$1');
  value = value.replace(/\b(?:https?:\/\/|www\.)[^\s<>"'`]+/gi, ' ');

  // Drop Markdown table separator rows and flatten pipes.
  value = value.replace(/^[ \t]*\|?[ \t:|-]*-[ \t:|-]*\|?[ \t]*$/gm, ' ');
  value = value.replace(/\|/g, ' ');

  // Strip Markdown block and emphasis markers.
  value = value.replace(/^[ \t]{0,3}#{1,6}[ \t]+/gm, '');
  value = value.replace(/^[ \t]{0,3}>[ \t]?/gm, '');
  value = value.replace(/^[ \t]{0,3}(?:[-*+]|\d+[.)])[ \t]+/gm, '');
  value = value.replace(/^[ \t]{0,3}(?:[-*_][ \t]*){3,}$/gm, ' ');
  value = value.replace(/(\*\*|__|~~|\*|_|`)/g, '');

  // Remove emoji and invisible variation/joiner characters.
  value = value.replace(
    /[\p{Extended_Pictographic}\p{Regional_Indicator}\p{Emoji_Modifier}]/gu,
    ''
  );
  value = value
    .replace(/\uFE0F/g, '')
    .replace(/\uFE0E/g, '')
    .replace(/\u200D/g, '')
    .replace(/\u20E3/g, '');

  // Drop UI/tool chatter lines that should never be spoken.
  value = value
    .split('\n')
    .filter((line) => !TOOL_CHATTER_LINE_PATTERN.test(line.trim()))
    .join('\n');

  value = value.replace(/\s+/g, ' ').trim();
  if (!value) return '';
  return truncateToLimit(value, limit);
}

/**
 * Speak prepared text through Chrome's built-in TTS.
 *
 * Cancels any previous utterance silently, uses the preferred voice, and
 * ignores callbacks from stale/canceled utterances via a generation token.
 * Never throws; resolves to true when speech ended normally and false when
 * empty, canceled, unavailable, or failed.
 *
 * @param {string} text - Text to speak.
 * @param {{onStart?: Function, onEnd?: Function, onError?: Function}} [handlers]
 * @returns {Promise<boolean>}
 */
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
  const speakOptions = {
    rate: SPEECH_RATE,
    pitch: SPEECH_PITCH,
    volume: 1,
    enqueue: false,
  };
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
      } else if (type === 'end') {
        finish(true);
      } else if (type === 'error') {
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
          // Ignore lastError lookup failures in mocks.
        }
      });
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      failure.code = failure.code || 'tts-error';
      finish(false, failure);
    }
  });
}

/**
 * Cancel any active speech and silently ignore its stale callbacks.
 */
export function stopSpeaking() {
  speechGeneration += 1;
  cancelPendingSpeech();
  stopChromeTts();
}

/**
 * Reset module state for tests without changing public behavior.
 */
export function resetSpeechForTests() {
  speechGeneration += 1;
  cancelPendingSpeech();
  pendingSpeechCancel = null;
}
