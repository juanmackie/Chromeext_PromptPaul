/** @fileoverview Hands-free voice loop state machine: persists the toggle and */
/** @module ChatVoiceLoop */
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
// prettier-ignore
const ACTIVE_STATES = [VOICE_LOOP_STATES.LISTENING, VOICE_LOOP_STATES.THINKING, VOICE_LOOP_STATES.SPEAKING];
const isActiveState = (state) => ACTIVE_STATES.includes(state);
function getStorageLocal() {
  if (typeof chrome === 'undefined' || !chrome) return null;
  if (!chrome.storage || !chrome.storage.local) return null;
  return chrome.storage.local;
}
export const getHandsFreeEnabled = () =>
  new Promise((resolve) => {
    const local = getStorageLocal();
    if (!local || typeof local.get !== 'function') {
      resolve(false);
      return;
    }
    try {
      local.get([HANDS_FREE_ENABLED_KEY], (result) => {
        try {
          void chrome.runtime?.lastError;
        } catch (_) {
          resolve(false);
          return;
        }
        resolve(Boolean(result?.[HANDS_FREE_ENABLED_KEY]));
      });
    } catch (_) {
      resolve(false);
    }
  });
export const setHandsFreeEnabled = (enabled) =>
  new Promise((resolve, reject) => {
    const local = getStorageLocal();
    if (!local || typeof local.set !== 'function') {
      resolve();
      return;
    }
    try {
      local.set({ [HANDS_FREE_ENABLED_KEY]: Boolean(enabled) }, () => {
        try {
          const lastError = chrome.runtime?.lastError;
          if (lastError) {
            reject(new Error(lastError.message || 'Failed to save hands-free setting'));
            return;
          }
          resolve();
        } catch (error) {
          reject(error);
        }
      });
    } catch (error) {
      reject(error);
    }
  });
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
// prettier-ignore
export function createVoiceLoop({ listenOnce, speakText, stopSpeaking, sendInstruction, onStateChange, setListeningUI } = {}) {
  let enabled = false;
  let state = VOICE_LOOP_STATES.IDLE;
  let error = null;
  let listenCancel = null;
  let listenToken = 0;
  let runToken = 0;
  let speechToken = 0;
  let speechErrorCount = 0;
  let persistQueue = Promise.resolve();
  function getSnapshot() {
    const base = STATUS_TEXT[state] || STATUS_TEXT.idle;
    return { state, enabled, status: error ? `${base}: ${error}` : base, error };
  }
  function emit() {
    const snapshot = getSnapshot();
    try {
      if (typeof onStateChange === 'function') onStateChange(snapshot);
    } catch (_) { /* ignore */ }
    try {
      if (typeof setListeningUI === 'function') setListeningUI(state === VOICE_LOOP_STATES.LISTENING);
    } catch (_) { /* ignore */ }
  }
  function safeStopSpeaking() {
    if (typeof stopSpeaking !== 'function') return;
    try {
      stopSpeaking();
    } catch (_) { /* ignore */ }
  }
  function cancelActiveListen() {
    listenToken += 1;
    const cancel = listenCancel;
    listenCancel = null;
    if (typeof cancel === 'function') {
      try {
        cancel();
      } catch (_) { /* ignore */ }
    }
  }
  function cancelActiveSpeech() {
    speechToken += 1;
    safeStopSpeaking();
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
      if (typeof stop === 'function') {
        try {
          stop();
        } catch (_) { /* ignore */ }
      }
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
    try {
      if (typeof cancelListen === 'function') cancelListen();
    } catch (_) { /* ignore */ }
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
      if (result && typeof result.then === 'function') result.catch((failure) => handleSendError(thisRun, failure));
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
    let cleaned;
    try {
      cleaned = prepareTextForSpeech(text);
    } catch (_) {
      cleaned = '';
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
    const isCurrent = () => !settled && token === speechToken && state === VOICE_LOOP_STATES.SPEAKING && enabled;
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
