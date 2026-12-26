/** @fileoverview Hands-free voice loop state machine: persists the toggle and */
/** @module ChatVoiceLoop */
import { callSafely, chromeStorageGet, chromeStorageSet } from './ChatDom.js';
import { prepareTextForSpeech } from './ChatSpeech.js';
export const HANDS_FREE_ENABLED_KEY = 'handsFreeVoiceEnabled';
export const VOICE_LOOP_STATES = Object.freeze({
  IDLE: 'idle',
  LISTENING: 'listening',
  THINKING: 'thinking',
  SPEAKING: 'speaking',
  PAUSED: 'paused',
});
const STATUS_TEXT = {
  idle: 'Hands-free off',
  listening: 'Listening...',
  thinking: 'Thinking...',
  speaking: 'Speaking...',
  paused: 'Hands-free paused',
};
const MAX_SPEECH_ERRORS = 2;
const ACTIVE_STATES = [
  VOICE_LOOP_STATES.LISTENING,
  VOICE_LOOP_STATES.THINKING,
  VOICE_LOOP_STATES.SPEAKING,
];
const isActiveState = (state) => ACTIVE_STATES.includes(state);
const MAX_PHANTOM_TRANSCRIPTS = 3;
const PHANTOM_TRANSCRIPTS = new Set([
  'thank you',
  'thank you very much',
  'thank you so much',
  'thank you for watching',
  'thanks',
  'thanks a lot',
  'thanks for watching',
  'you',
  'bye',
  'bye bye',
  'goodbye',
]);
const STOP_COMMAND_PATTERN =
  /^(?:(?:please|okay|ok|just|now)\s+){0,2}(?:stop|cancel|abort|never\s*mind|nevermind)(?:\s+(?:it|that|this|now|please|everything|already|right)){0,2}$/;
const APPROVE_LEAD_WORDS = new Set(['yes', 'yeah', 'yep', 'yup', 'sure', 'okay', 'ok']);
const APPROVE_PHRASES = new Set([
  'yes',
  'yeah',
  'yep',
  'yup',
  'yes please',
  'yes thanks',
  'yes thank you',
  'sure',
  'allow',
  'allow it',
  'approve',
  'approved',
  'confirm',
  'confirmed',
  'go ahead',
  'go for it',
  'proceed',
  'continue',
  'do it',
  'ok',
  'okay',
]);
const DENY_PHRASES = new Set([
  'no',
  'nope',
  'nah',
  'no thanks',
  'no thank you',
  'no please',
  'deny',
  'denied',
  'reject',
  'decline',
  'declined',
  'cancel',
  'cancel it',
  'cancel that',
  'abort',
  "don't",
  'do not',
  'stop',
  'stop it',
  'stop that',
  'never mind',
  'nevermind',
]);
function normalizeUtterance(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .replace(/[^\p{L}\p{N}'\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
/** Returns true for common speech-recognition silence/noise hallucinations. */
export function isPhantomTranscript(text) {
  const normalized = normalizeUtterance(text);
  return normalized.length > 0 && PHANTOM_TRANSCRIPTS.has(normalized);
}
/** Returns true for unambiguous stop/cancel utterances. */
export function isVoiceStopCommand(text) {
  const normalized = normalizeUtterance(text);
  return normalized.length > 0 && STOP_COMMAND_PATTERN.test(normalized);
}
/** Classifies a voice confirmation as 'approve', 'deny', or null when ambiguous. */
export function classifyVoiceConfirmation(text) {
  const normalized = normalizeUtterance(text);
  if (!normalized) return null;
  if (APPROVE_PHRASES.has(normalized)) return 'approve';
  if (DENY_PHRASES.has(normalized)) return 'deny';
  const trimmed = normalized
    .replace(/^please\s+/, '')
    .replace(/\s+(?:please|thanks|thank you)$/, '');
  if (trimmed !== normalized) {
    if (APPROVE_PHRASES.has(trimmed)) return 'approve';
    if (DENY_PHRASES.has(trimmed)) return 'deny';
  }
  const [lead, ...rest] = trimmed.split(' ');
  if (lead && APPROVE_LEAD_WORDS.has(lead) && rest.length > 0) {
    if (APPROVE_PHRASES.has(rest.join(' '))) return 'approve';
  }
  return null;
}
export const getHandsFreeEnabled = async () => {
  const result = await chromeStorageGet('local', [HANDS_FREE_ENABLED_KEY]);
  return Boolean(result?.[HANDS_FREE_ENABLED_KEY]);
};
export const setHandsFreeEnabled = (enabled) =>
  chromeStorageSet('local', { [HANDS_FREE_ENABLED_KEY]: Boolean(enabled) });
export function describeVoiceLoopState(snapshot = {}) {
  const enabled = Boolean(snapshot?.enabled);
  const state = snapshot?.state || VOICE_LOOP_STATES.IDLE;
  return {
    label: enabled ? 'Hands-free on' : 'Hands-free off',
    ariaPressed: enabled ? 'true' : 'false',
    statusText: snapshot?.status || STATUS_TEXT[state] || STATUS_TEXT.idle,
  };
}
function errorMessage(error, fallback) {
  if (!error) return fallback;
  if (typeof error === 'string' && error.trim()) return error;
  if (typeof error?.message === 'string' && error.message.trim()) return error.message;
  if (typeof error?.error === 'string' && error.error.trim()) return error.error;
  return fallback;
}
function isUnavailableError(error) {
  const code = String(error?.code || error?.error || '').toLowerCase();
  return ['unavailable', 'unsupported', 'not-supported', 'not_supported'].includes(code);
}
export function createVoiceLoop({
  listenOnce,
  speakText,
  stopSpeaking,
  sendInstruction,
  onStateChange,
  setListeningUI,
  onStopCommand,
  handleConfirmation,
} = {}) {
  let enabled = false;
  let state = VOICE_LOOP_STATES.IDLE;
  let error = null;
  let listenCancel = null;
  let listenToken = 0;
  let runToken = 0;
  let speechToken = 0;
  let speechErrorCount = 0;
  let phantomCount = 0;
  let persistQueue = Promise.resolve();
  function getSnapshot() {
    const base = STATUS_TEXT[state] || STATUS_TEXT.idle;
    return { state, enabled, status: error ? `${base}: ${error}` : base, error };
  }
  function emit() {
    callSafely(onStateChange, getSnapshot());
    callSafely(setListeningUI, state === VOICE_LOOP_STATES.LISTENING);
  }
  function cancelActiveListen() {
    listenToken += 1;
    const cancel = listenCancel;
    listenCancel = null;
    callSafely(cancel);
  }
  function cancelActiveSpeech() {
    speechToken += 1;
    callSafely(stopSpeaking);
  }
  function persistEnabled(value) {
    persistQueue = persistQueue
      .catch(() => {})
      .then(() => setHandsFreeEnabled(value))
      .catch(() => {});
    return persistQueue;
  }
  function pauseWithError(message) {
    cancelActiveListen();
    cancelActiveSpeech();
    runToken += 1;
    phantomCount = 0;
    enabled = false;
    state = VOICE_LOOP_STATES.PAUSED;
    error = message || 'Hands-free voice stopped';
    emit();
    persistEnabled(false);
  }
  function handleSendError(token, failure) {
    if (token !== runToken || state !== VOICE_LOOP_STATES.THINKING || !enabled) return;
    pauseWithError(errorMessage(failure, 'Failed to send voice instruction'));
  }
  function startListening() {
    if (!enabled || isActiveState(state)) return;
    if (typeof listenOnce !== 'function') {
      pauseWithError('Speech recognition is not available');
      return;
    }
    cancelActiveListen();
    const token = listenToken;
    error = null;
    state = VOICE_LOOP_STATES.LISTENING;
    emit();
    let stop;
    try {
      stop = listenOnce({
        lang: 'en-US',
        interimResults: false,
        onFinal: (transcript) => handleFinal(token, transcript),
        onError: (failure) => handleListenError(token, failure),
        onEnd: () => handleListenEnd(token),
      });
    } catch (failure) {
      handleListenError(token, failure);
      return;
    }
    if (token !== listenToken || state !== VOICE_LOOP_STATES.LISTENING || !enabled) {
      callSafely(stop);
      return;
    }
    listenCancel = typeof stop === 'function' ? stop : null;
  }
  function handleFinal(token, transcript) {
    if (token !== listenToken || state !== VOICE_LOOP_STATES.LISTENING || !enabled) return;
    const text = typeof transcript === 'string' ? transcript.trim() : '';
    if (!text) return;
    const cancelListen = listenCancel;
    listenCancel = null;
    listenToken += 1;
    callSafely(cancelListen);
    if (isPhantomTranscript(text)) {
      phantomCount += 1;
      if (phantomCount >= MAX_PHANTOM_TRANSCRIPTS) {
        pauseWithError('No speech detected');
        return;
      }
      state = VOICE_LOOP_STATES.IDLE;
      startListening();
      return;
    }
    phantomCount = 0;
    if (isVoiceStopCommand(text)) {
      try {
        const result = onStopCommand?.();
        if (result && typeof result.then === 'function') result.catch(() => {});
      } catch (_) {
        /* stop callbacks must never break the loop */
      }
      if (!enabled) return;
      state = VOICE_LOOP_STATES.IDLE;
      startListening();
      return;
    }
    const decision = classifyVoiceConfirmation(text);
    if (decision && typeof handleConfirmation === 'function') {
      let handled = false;
      try {
        handled = handleConfirmation(decision) === true;
      } catch (_) {
        /* treat a failing confirmation hook as unhandled */
      }
      if (handled) {
        if (!enabled) return;
        state = VOICE_LOOP_STATES.IDLE;
        startListening();
        return;
      }
    }
    const thisRun = ++runToken;
    state = VOICE_LOOP_STATES.THINKING;
    error = null;
    emit();
    if (typeof sendInstruction !== 'function') {
      handleSendError(thisRun, new Error('Cannot send voice instruction'));
      return;
    }
    try {
      const result = sendInstruction(text);
      if (result && typeof result.then === 'function')
        result.catch((failure) => handleSendError(thisRun, failure));
    } catch (failure) {
      handleSendError(thisRun, failure);
    }
  }
  function handleListenError(token, failure) {
    if (token !== listenToken) return;
    listenCancel = null;
    if (!enabled) return;
    pauseWithError(errorMessage(failure, 'Voice input failed'));
  }
  function handleListenEnd(token) {
    if (token !== listenToken) return;
    listenCancel = null;
    if (!enabled) return;
    pauseWithError('No speech detected');
  }
  function onRunFinished(text) {
    if (!enabled || state !== VOICE_LOOP_STATES.THINKING) return;
    runToken += 1;
    let cleaned = '';
    try {
      cleaned = prepareTextForSpeech(text);
    } catch (_) {
      /* ignore */
    }
    if (!cleaned || !cleaned.trim()) {
      state = VOICE_LOOP_STATES.IDLE;
      startListening();
      return;
    }
    if (typeof speakText !== 'function') {
      pauseWithError('Text-to-speech is not available');
      return;
    }
    error = null;
    state = VOICE_LOOP_STATES.SPEAKING;
    emit();
    const token = ++speechToken;
    let settled = false;
    const isCurrent = () =>
      !settled && token === speechToken && state === VOICE_LOOP_STATES.SPEAKING && enabled;
    const finishSpeech = () => {
      if (!isCurrent()) return;
      settled = true;
      speechErrorCount = 0;
      state = VOICE_LOOP_STATES.IDLE;
      startListening();
    };
    const failSpeech = (failure) => {
      if (!isCurrent()) return;
      settled = true;
      speechErrorCount += 1;
      const message = errorMessage(failure, 'Speech playback failed');
      if (isUnavailableError(failure) || speechErrorCount >= MAX_SPEECH_ERRORS) {
        pauseWithError(message);
        return;
      }
      state = VOICE_LOOP_STATES.IDLE;
      startListening();
    };
    try {
      const maybePromise = speakText(cleaned, {
        onStart: () => {},
        onEnd: finishSpeech,
        onError: failSpeech,
      });
      if (maybePromise && typeof maybePromise.then === 'function') maybePromise.catch(failSpeech);
    } catch (failure) {
      failSpeech(failure);
    }
  }
  function stopInternal(persist) {
    cancelActiveListen();
    cancelActiveSpeech();
    runToken += 1;
    enabled = false;
    state = VOICE_LOOP_STATES.IDLE;
    error = null;
    speechErrorCount = 0;
    phantomCount = 0;
    emit();
    if (persist) persistEnabled(false);
    return getSnapshot();
  }
  function stop() {
    return stopInternal(true);
  }
  const dispose = () => stopInternal(false);
  async function toggleHandsFree(forceEnabled) {
    const nextEnabled = typeof forceEnabled === 'boolean' ? forceEnabled : !enabled;
    if (!nextEnabled) {
      stop();
      await persistQueue;
      return getSnapshot();
    }
    if (enabled && isActiveState(state)) return getSnapshot();
    enabled = true;
    error = null;
    speechErrorCount = 0;
    phantomCount = 0;
    runToken += 1;
    state = VOICE_LOOP_STATES.IDLE;
    persistEnabled(true);
    startListening();
    await persistQueue;
    return getSnapshot();
  }
  return {
    toggleHandsFree,
    onRunFinished,
    stop,
    dispose,
    getState: () => state,
    getSnapshot,
  };
}
