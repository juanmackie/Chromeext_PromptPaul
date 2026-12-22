/**
 * @fileoverview Chat Voice Module - Handles voice input functionality
 *
 * Responsibilities:
 * - Speech recognition setup and management
 * - Voice input settings persistence
 * - Microphone permission handling
 * - Voice toggle UI state
 *
 * @module ChatVoice
 * @requires ../../loadingManager.js
 */

import { loadingManager } from '../../loadingManager.js';

// Constants for storage keys
const VOICE_INPUT_ENABLED_KEY = 'voiceInputEnabled';
const VOICE_INPUT_PERMISSION_STATE_KEY = 'voiceInputPermissionState';
const VOICE_INPUT_PERMISSION_LAST_CHECKED_KEY = 'voiceInputPermissionLastChecked';

// Speech recognition support detection (resolved at call time so tests and
// late-loaded browser APIs are handled the same way).
function getSpeechRecognitionConstructor() {
  if (typeof window === 'undefined') return null;
  return window.SpeechRecognition || window.webkitSpeechRecognition || null;
}

function isSpeechRecognitionSupported() {
  return !!getSpeechRecognitionConstructor();
}

function callSafely(callback, ...args) {
  if (typeof callback !== 'function') return;
  try {
    callback(...args);
  } catch (error) {
    console.error('Voice callback failed:', error);
  }
}

function scheduleMicrotask(callback) {
  if (typeof queueMicrotask === 'function') queueMicrotask(callback);
  else Promise.resolve().then(callback);
}

// Module state
let speechRecognition = null;
let recognitionMode = null;
let cancelActiveOneShot = null;
let continuousRecognitionUi = { voiceToggleButton: null, userInput: null };
let isListening = false;
let firstPermissionDenial = true;
let voiceInputSettings = {
  voiceInputEnabled: true,
  voiceInputPermissionState: 'unknown',
};

/**
 * Get voice input settings from storage
 * @returns {Promise<Object>} - Voice input settings
 */
export function getVoiceInputSettings() {
  return new Promise((resolve) => {
    chrome.storage.local.get(
      [
        VOICE_INPUT_ENABLED_KEY,
        VOICE_INPUT_PERMISSION_STATE_KEY,
        VOICE_INPUT_PERMISSION_LAST_CHECKED_KEY,
      ],
      (result) => {
        const voiceInputEnabled = Object.prototype.hasOwnProperty.call(
          result || {},
          VOICE_INPUT_ENABLED_KEY
        )
          ? !!result[VOICE_INPUT_ENABLED_KEY]
          : true;

        resolve({
          voiceInputEnabled,
          voiceInputPermissionState: result?.[VOICE_INPUT_PERMISSION_STATE_KEY] || 'unknown',
          voiceInputPermissionLastChecked:
            result?.[VOICE_INPUT_PERMISSION_LAST_CHECKED_KEY] || null,
        });
      }
    );
  });
}

/**
 * Set voice input settings in storage
 * @param {Object} updates - Settings to update
 * @returns {Promise<void>}
 */
export function setVoiceInputSettings(updates) {
  return new Promise((resolve, reject) => {
    chrome.storage.local.set(updates, () => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }
      resolve();
    });
  });
}

/**
 * Check if microphone permission was denied
 * @param {Error} error - Error object
 * @returns {boolean} - True if permission was denied
 */
export function isMicrophonePermissionDenied(error) {
  if (!error) return false;

  const name = typeof error.name === 'string' ? error.name.toLowerCase() : '';
  const code = typeof error.error === 'string' ? error.error.toLowerCase() : '';
  const message = typeof error.message === 'string' ? error.message.toLowerCase() : '';

  return (
    name === 'notallowederror' ||
    name === 'permissiondeniederror' ||
    code === 'not-allowed' ||
    message.includes('permission denied') ||
    message.includes('permission dismissed') ||
    message.includes('not allowed')
  );
}

/**
 * Get the reason why voice toggle should be disabled
 * @param {Object} settings - Voice input settings
 * @returns {string|null} - Reason string or null if not disabled
 */
export function getVoiceToggleDisabledReason(settings = voiceInputSettings) {
  if (
    !isSpeechRecognitionSupported() ||
    !(navigator.mediaDevices && navigator.mediaDevices.getUserMedia)
  ) {
    return 'unsupported';
  }

  if (!settings.voiceInputEnabled) {
    return 'disabled';
  }

  if (settings.voiceInputPermissionState === 'denied') {
    return 'denied';
  }

  return null;
}

/**
 * Update voice toggle button UI state
 * @param {HTMLElement} voiceToggleButton - The voice toggle button element
 */
export function updateVoiceToggleButtonState(voiceToggleButton) {
  if (!voiceToggleButton) {
    return;
  }

  const disabledReason = getVoiceToggleDisabledReason();
  const shouldDisable = !!disabledReason;

  if (shouldDisable && isListening) {
    stopVoiceInput();
  }

  voiceToggleButton.disabled = shouldDisable;

  if (disabledReason === 'unsupported') {
    voiceToggleButton.title = 'Voice input not supported';
  } else if (disabledReason === 'disabled') {
    voiceToggleButton.title = 'Voice input disabled in Settings';
  } else if (disabledReason === 'denied') {
    voiceToggleButton.title = 'Microphone permission denied - re-enable in Settings and test again';
  } else {
    voiceToggleButton.title = 'Voice Input';
  }
}

/**
 * Sync voice input settings from storage
 * @returns {Promise<Object>} - Updated voice input settings
 */
export async function syncVoiceInputSettings() {
  voiceInputSettings = await getVoiceInputSettings();
  return voiceInputSettings;
}

/**
 * Persist denied microphone permission state
 * @returns {Promise<void>}
 */
export async function persistDeniedVoiceInputState() {
  await setVoiceInputSettings({
    [VOICE_INPUT_ENABLED_KEY]: false,
    [VOICE_INPUT_PERMISSION_STATE_KEY]: 'denied',
    [VOICE_INPUT_PERMISSION_LAST_CHECKED_KEY]: Date.now(),
  });
  await syncVoiceInputSettings();
}

/**
 * Persist granted microphone permission state
 * @returns {Promise<void>}
 */
export async function persistGrantedVoiceInputState() {
  await setVoiceInputSettings({
    [VOICE_INPUT_ENABLED_KEY]: true,
    [VOICE_INPUT_PERMISSION_STATE_KEY]: 'granted',
    [VOICE_INPUT_PERMISSION_LAST_CHECKED_KEY]: Date.now(),
  });
  await syncVoiceInputSettings();
}

/**
 * Toggle voice input on/off
 * @param {HTMLElement} voiceToggleButton - The voice toggle button element
 * @param {HTMLElement} userInput - The user input element
 * @returns {Promise<void>}
 */
export async function toggleVoiceInput(voiceToggleButton, userInput) {
  if (!isSpeechRecognitionSupported()) {
    loadingManager.showToast('Voice input not supported in this browser', 'error');
    return;
  }

  const disabledReason = getVoiceToggleDisabledReason();
  if (disabledReason === 'disabled') {
    loadingManager.showToast('Voice input is disabled in Settings', 'info');
    return;
  }

  if (disabledReason === 'denied') {
    loadingManager.showToast(
      'Microphone permission denied. Re-enable voice input in Settings and test access again.',
      'error'
    );
    return;
  }

  if (isListening) {
    stopVoiceInput(voiceToggleButton, userInput);
  } else {
    await startVoiceInput(voiceToggleButton, userInput);
  }
}

/**
 * Start voice input recognition
 * @param {HTMLElement} voiceToggleButton - The voice toggle button element
 * @param {HTMLElement} userInput - The user input element
 * @returns {Promise<void>}
 */
export async function startVoiceInput(voiceToggleButton, userInput) {
  try {
    const settings = await syncVoiceInputSettings();
    const disabledReason = getVoiceToggleDisabledReason(settings);

    if (disabledReason === 'disabled') {
      loadingManager.showToast('Voice input is disabled in Settings', 'info');
      return;
    }

    if (disabledReason === 'denied') {
      loadingManager.showToast(
        'Microphone permission denied. Re-enable voice input in Settings and test access again.',
        'error'
      );
      return;
    }

    if (!isSpeechRecognitionSupported()) {
      loadingManager.showToast('Voice input not supported in this browser', 'error');
      return;
    }

    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    stream.getTracks().forEach((track) => track.stop());
    await persistGrantedVoiceInputState();

    stopActiveRecognitionForNewStart();
    const Recognition = getSpeechRecognitionConstructor();
    if (!Recognition) {
      loadingManager.showToast('Voice input not supported in this browser', 'error');
      return;
    }
    const recognition = new Recognition();
    speechRecognition = recognition;
    recognitionMode = 'continuous';
    continuousRecognitionUi = { voiceToggleButton, userInput };
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.lang = 'en-US';

    recognition.onstart = function () {
      if (speechRecognition !== recognition) return;
      isListening = true;
      if (voiceToggleButton) {
        voiceToggleButton.classList.add('active', 'listening');
        const icon = voiceToggleButton.querySelector('.material-symbols-outlined');
        if (icon) icon.textContent = 'stop';
      }
      if (userInput) userInput.placeholder = 'Listening... Speak now';
      loadingManager.showToast('Listening... Click to stop', 'info');
    };

    recognition.onresult = function (event) {
      if (speechRecognition !== recognition) return;
      let finalTranscript = '';

      for (let i = event.resultIndex; i < event.results.length; i++) {
        const transcript = event.results[i][0].transcript;
        if (event.results[i].isFinal) {
          finalTranscript += transcript;
        }
      }

      if (finalTranscript && userInput) {
        userInput.value += finalTranscript + ' ';
        userInput.focus();
        userInput.selectionStart = userInput.selectionEnd = userInput.value.length;
      }
    };

    recognition.onerror = async function (event) {
      if (speechRecognition !== recognition) return;
      console.error('Speech recognition error:', event.error);

      if (event.error === 'not-allowed') {
        try {
          await persistDeniedVoiceInputState();
        } catch (storageError) {
          console.error('Failed to persist denied microphone state:', storageError);
        }

        if (firstPermissionDenial) {
          loadingManager.showToast(
            'Microphone access denied. Re-enable voice input in Settings after updating the browser microphone permission.',
            'error',
            8000
          );
          firstPermissionDenial = false;
        } else {
          loadingManager.showToast('Microphone access denied', 'error');
        }
        stopVoiceInput(voiceToggleButton, userInput);
      } else if (event.error === 'no-speech') {
        // Ignore no-speech error to allow auto-restart in onend
        console.warn('Speech recognition: No speech detected (will restart)');
      } else {
        loadingManager.showToast('Voice error: ' + event.error, 'error');
        stopVoiceInput(voiceToggleButton, userInput);
      }
    };

    recognition.onend = function () {
      if (speechRecognition !== recognition || recognitionMode !== 'continuous') return;
      if (isListening) {
        try {
          recognition.start();
        } catch (error) {
          console.error('Failed to restart voice input:', error);
          stopVoiceInput(voiceToggleButton, userInput);
        }
      }
    };

    recognition.start();
  } catch (error) {
    console.error('Failed to start voice input:', error);

    if (isMicrophonePermissionDenied(error)) {
      try {
        await persistDeniedVoiceInputState();
      } catch (storageError) {
        console.error('Failed to persist denied microphone state:', storageError);
      }

      if (firstPermissionDenial) {
        loadingManager.showToast(
          'Microphone access denied. Re-enable voice input in Settings after updating the browser microphone permission.',
          'error',
          8000
        );
        firstPermissionDenial = false;
      } else {
        loadingManager.showToast('Microphone access denied', 'error');
      }
    } else {
      loadingManager.showToast('Failed to start voice input', 'error');
    }

    stopVoiceInput(voiceToggleButton, userInput);
  }
}

/**
 * Stop voice input recognition
 * @param {HTMLElement} voiceToggleButton - The voice toggle button element
 * @param {HTMLElement} userInput - The user input element
 */
export function stopVoiceInput(voiceToggleButton, userInput) {
  if (speechRecognition && recognitionMode === 'continuous') {
    const recognition = speechRecognition;
    speechRecognition = null;
    recognitionMode = null;
    try {
      recognition.stop();
    } catch (_) {
      try {
        recognition.abort?.();
      } catch (_) {
        // Recognition already ended.
      }
    }
  }

  isListening = false;
  continuousRecognitionUi = { voiceToggleButton: null, userInput: null };
  if (voiceToggleButton) {
    voiceToggleButton.classList.remove('active', 'listening');
    const icon = voiceToggleButton.querySelector('.material-symbols-outlined');
    if (icon) icon.textContent = 'mic';
  }
  if (userInput) {
    userInput.placeholder = 'Type a prompt or paste an image';
  }
}

function stopActiveRecognitionForNewStart() {
  const cancelOneShot = cancelActiveOneShot;
  cancelActiveOneShot = null;
  if (typeof cancelOneShot === 'function') {
    try {
      cancelOneShot();
    } catch (_) {
      // Ignore cancellation failures from an already-ended recognition.
    }
  }

  if (speechRecognition && recognitionMode === 'continuous') {
    const { voiceToggleButton, userInput } = continuousRecognitionUi;
    stopVoiceInput(voiceToggleButton, userInput);
    return;
  }
  if (speechRecognition) {
    const recognition = speechRecognition;
    speechRecognition = null;
    recognitionMode = null;
    try {
      recognition.stop();
    } catch (_) {
      // Recognition already ended.
    }
  }
}

/**
 * Get current dictation listening state
 * @returns {boolean} - True if continuous dictation is active
 */
export function getIsListening() {
  return isListening;
}

/**
 * Listen for one final spoken instruction without modifying the composer.
 * Stops any active dictation or one-shot recognition first and never restarts.
 *
 * @param {Object} [options]
 * @param {Function} [options.onFinal] - Called once with the trimmed final transcript.
 * @param {Function} [options.onTranscript] - Called with (transcript, isFinal).
 * @param {Function} [options.onError] - Called once on error with an Error carrying `code`.
 * @param {Function} [options.onEnd] - Called once after final or error.
 * @param {string} [options.lang='en-US'] - Recognition language.
 * @param {boolean} [options.interimResults=false] - Request interim transcripts.
 * @returns {Function} Stop function that cancels silently without callbacks.
 */
export function listenOnce({
  onFinal,
  onTranscript,
  onError,
  onEnd,
  lang = 'en-US',
  interimResults = false,
} = {}) {
  stopActiveRecognitionForNewStart();

  const settingBlock =
    voiceInputSettings.voiceInputEnabled === false
      ? 'disabled'
      : voiceInputSettings.voiceInputPermissionState === 'denied'
        ? 'denied'
        : null;
  if (settingBlock) {
    scheduleMicrotask(() => {
      const error = new Error(
        settingBlock === 'disabled'
          ? 'Voice input is disabled in Options.'
          : 'Microphone permission is denied. Re-enable voice input in Options.'
      );
      error.code = settingBlock;
      callSafely(onError, error);
      callSafely(onEnd);
    });
    return function stopDisabled() {};
  }

  const Recognition = getSpeechRecognitionConstructor();
  if (!Recognition) {
    scheduleMicrotask(() => {
      const error = new Error('Speech recognition is not supported in this browser');
      error.code = 'unsupported';
      callSafely(onError, error);
      callSafely(onEnd);
    });
    return function stopUnsupported() {};
  }

  const recognition = new Recognition();
  speechRecognition = recognition;
  recognitionMode = 'once';
  recognition.lang = lang || 'en-US';
  recognition.continuous = false;
  recognition.interimResults = !!interimResults;

  let settled = false;
  let finalTranscript = '';

  const detach = () => {
    try {
      recognition.onstart = null;
      recognition.onresult = null;
      recognition.onerror = null;
      recognition.onend = null;
    } catch (_) {
      // Ignore detached mock objects.
    }
  };

  const cleanup = () => {
    if (speechRecognition === recognition) {
      speechRecognition = null;
      if (recognitionMode === 'once') recognitionMode = null;
    }
    if (cancelActiveOneShot === stop) cancelActiveOneShot = null;
  };

  const abortRecognition = () => {
    try {
      recognition.stop();
    } catch (_) {
      try {
        recognition.abort?.();
      } catch (_) {
        // Recognition already ended.
      }
    }
  };

  const stop = () => {
    if (settled) return;
    settled = true;
    cleanup();
    detach();
    abortRecognition();
  };
  cancelActiveOneShot = stop;

  recognition.onresult = (event) => {
    if (settled) return;
    const results = event?.results || [];
    const startIndex = typeof event?.resultIndex === 'number' ? event.resultIndex : 0;
    let interim = '';
    let final = '';
    for (let i = startIndex; i < results.length; i += 1) {
      const result = results[i];
      const transcript = result?.[0]?.transcript || '';
      if (result?.isFinal) final += transcript;
      else interim += transcript;
    }
    if (interim) callSafely(onTranscript, interim, false);
    if (final) {
      finalTranscript += final;
      const trimmed = finalTranscript.trim();
      if (trimmed) {
        settled = true;
        cleanup();
        detach();
        abortRecognition();
        callSafely(onTranscript, trimmed, true);
        callSafely(onFinal, trimmed);
        callSafely(onEnd);
      }
    }
  };

  recognition.onerror = (event) => {
    if (settled) return;
    settled = true;
    cleanup();
    detach();
    abortRecognition();
    const code = typeof event?.error === 'string' ? event.error : 'unknown';
    const error = new Error(`Speech recognition error: ${code}`);
    error.code = code;
    callSafely(onError, error);
    callSafely(onEnd);
  };

  recognition.onend = () => {
    if (settled) return;
    settled = true;
    cleanup();
    detach();
    const trimmed = finalTranscript.trim();
    if (trimmed) {
      callSafely(onTranscript, trimmed, true);
      callSafely(onFinal, trimmed);
    }
    callSafely(onEnd);
  };

  try {
    recognition.start();
  } catch (error) {
    scheduleMicrotask(() => {
      if (settled) return;
      settled = true;
      cleanup();
      detach();
      const failure = error instanceof Error ? error : new Error(String(error));
      if (!failure.code) failure.code = 'start-failed';
      callSafely(onError, failure);
      callSafely(onEnd);
    });
  }

  return stop;
}
