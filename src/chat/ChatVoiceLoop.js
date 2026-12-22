/**
 * @fileoverview Chat Voice Loop - Hands-free listen/send/speak state machine
 *
 * Responsibilities:
 * - Persist the hands-free toggle (`handsFreeVoiceEnabled`, default false)
 * - Drive listenOnce -> sendInstruction -> onRunFinished -> speakText -> listen
 * - Prevent listening while thinking/speaking, double submissions, and
 *   infinite error loops
 * - Report bounded UI state for the chat panel toggle and status line
 *
 * @module ChatVoiceLoop
 */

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

function getStorageLocal() {
  if (typeof chrome === 'undefined' || !chrome) return null;
  if (!chrome.storage || !chrome.storage.local) return null;
  return chrome.storage.local;
}

/**
 * Read the persisted hands-free preference (default false).
 * @returns {Promise<boolean>}
 */
export function getHandsFreeEnabled() {
  return new Promise((resolve) => {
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
}

/**
 * Persist the hands-free preference.
 * @param {boolean} enabled
 * @returns {Promise<void>}
 */
export function setHandsFreeEnabled(enabled) {
  return new Promise((resolve, reject) => {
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
}

/**
 * Describe loop state for chat panel button/status rendering.
 * @param {{state?: string, enabled?: boolean, status?: string}} [snapshot]
 * @returns {{label: string, ariaPressed: string, statusText: string}}
 */
export function describeVoiceLoopState(snapshot = {}) {
  const enabled = Boolean(snapshot?.enabled);
  const state = snapshot?.state || VOICE_LOOP_STATES.IDLE;
  const statusText = snapshot?.status || STATUS_TEXT[state] || STATUS_TEXT.idle;
  return {
    label: enabled ? 'Hands-free on' : 'Hands-free off',
    ariaPressed: enabled ? 'true' : 'false',
    statusText,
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
  return (
    code === 'unavailable' ||
    code === 'unsupported' ||
    code === 'not-supported' ||
    code === 'not_supported'
  );
}

/**
 * Create a hands-free voice loop manager.
 *
 * @param {Object} deps
 * @param {Function} deps.listenOnce - One-shot recognizer returning a stop fn.
 * @param {Function} deps.speakText - TTS wrapper accepting callbacks.
 * @param {Function} [deps.stopSpeaking] - Cancel active TTS.
 * @param {Function} deps.sendInstruction - Submit transcript as user prompt.
 * @param {Function} [deps.onStateChange] - Receives `{state, enabled, status, error}`.
 * @param {Function} [deps.setListeningUI] - Receives boolean listening flag.
 * @returns {Object} Loop manager with toggleHandsFree, onRunFinished, stop,
 *   getState, getSnapshot.
 */
export function createVoiceLoop({
  listenOnce,
  speakText,
  stopSpeaking,
  sendInstruction,
  onStateChange,
  setListeningUI,
} = {}) {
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
    return {
      state,
      enabled,
      status: error ? `${base}: ${error}` : base,
      error,
    };
  }

  function emit() {
    const snapshot = getSnapshot();
    if (typeof onStateChange === 'function') {
      try {
        onStateChange(snapshot);
      } catch (_) {
        // UI callback failure must not break the loop.
      }
    }
    if (typeof setListeningUI === 'function') {
      try {
        setListeningUI(state === VOICE_LOOP_STATES.LISTENING);
      } catch (_) {
        // UI callback failure must not break the loop.
      }
    }
  }

  function safeStopSpeaking() {
    if (typeof stopSpeaking !== 'function') return;
    try {
      stopSpeaking();
    } catch (_) {
      // Ignore TTS cancellation failures.
    }
  }

  function cancelActiveListen() {
    listenToken += 1;
    const cancel = listenCancel;
    listenCancel = null;
    if (typeof cancel === 'function') {
      try {
        cancel();
      } catch (_) {
        // Ignore recognition cancellation failures.
      }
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
    if (!enabled) return;
    if (
      state === VOICE_LOOP_STATES.LISTENING ||
      state === VOICE_LOOP_STATES.THINKING ||
      state === VOICE_LOOP_STATES.SPEAKING
    ) {
      return;
    }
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
        } catch (_) {
          // Ignore stale recognition cancellation failures.
        }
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
    if (typeof cancelListen === 'function') {
      try {
        cancelListen();
      } catch (_) {
        // Ignore recognition cancellation failures.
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
      if (result && typeof result.then === 'function') {
        result.catch((failure) => handleSendError(thisRun, failure));
      }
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

    const finishSpeech = () => {
      if (settled || token !== speechToken || state !== VOICE_LOOP_STATES.SPEAKING || !enabled) {
        return;
      }
      settled = true;
      speechErrorCount = 0;
      state = VOICE_LOOP_STATES.IDLE;
      startListening();
    };

    const failSpeech = (failure) => {
      if (settled || token !== speechToken || state !== VOICE_LOOP_STATES.SPEAKING || !enabled) {
        return;
      }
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
      if (maybePromise && typeof maybePromise.then === 'function') {
        maybePromise.catch(failSpeech);
      }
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

  /**
   * Cancel active recognition and speech without changing the persisted toggle.
   * Used when the panel unloads so reopening resumes the user's chosen setting.
   */
  function dispose() {
    return stopInternal(false);
  }

  async function toggleHandsFree(forceEnabled) {
    const nextEnabled = typeof forceEnabled === 'boolean' ? forceEnabled : !enabled;
    if (!nextEnabled) {
      stop();
      await persistQueue;
      return getSnapshot();
    }
    if (
      enabled &&
      (state === VOICE_LOOP_STATES.LISTENING ||
        state === VOICE_LOOP_STATES.THINKING ||
        state === VOICE_LOOP_STATES.SPEAKING)
    ) {
      return getSnapshot();
    }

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
