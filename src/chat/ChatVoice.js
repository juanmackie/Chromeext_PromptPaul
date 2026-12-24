/** @fileoverview Voice input: Web Speech recognition setup, settings and */
/** @module ChatVoice */
import { loadingManager } from '../../loadingManager.js';
import { callSafely } from './ChatDom.js';
const VOICE_INPUT_ENABLED_KEY = 'voiceInputEnabled';
const VOICE_INPUT_PERMISSION_STATE_KEY = 'voiceInputPermissionState';
const VOICE_INPUT_PERMISSION_LAST_CHECKED_KEY = 'voiceInputPermissionLastChecked';
// prettier-ignore
const BLOCK_TOASTS = {
  unsupported: ['Voice input not supported in this browser', 'error'],
  disabled: ['Voice input is disabled in Settings', 'info'],
  denied: ['Microphone permission denied. Re-enable voice input in Settings and test access again.', 'error'],
};
const VOICE_TOGGLE_TITLES = {
  unsupported: 'Voice input not supported',
  disabled: 'Voice input disabled in Settings',
  denied: 'Microphone permission denied - re-enable in Settings and test again',
};
function getSpeechRecognitionConstructor() {
  if (typeof window === 'undefined') return null;
  return window.SpeechRecognition || window.webkitSpeechRecognition || null;
}
const isSpeechRecognitionSupported = () => Boolean(getSpeechRecognitionConstructor());
function scheduleMicrotask(callback) {
  if (typeof queueMicrotask === 'function') queueMicrotask(callback);
  else Promise.resolve().then(callback);
}
function showBlocked(reason) {
  const [message, kind] = BLOCK_TOASTS[reason] || [];
  if (message) loadingManager.showToast(message, kind);
}
let speechRecognition = null;
let recognitionMode = null;
let cancelActiveOneShot = null;
let continuousRecognitionUi = { voiceToggleButton: null, userInput: null };
let isListening = false;
let firstPermissionDenial = true;
let voiceInputSettings = { voiceInputEnabled: true, voiceInputPermissionState: 'unknown' };
// prettier-ignore
export const getVoiceInputSettings = () =>
  new Promise((resolve) => {
    chrome.storage.local.get([VOICE_INPUT_ENABLED_KEY, VOICE_INPUT_PERMISSION_STATE_KEY, VOICE_INPUT_PERMISSION_LAST_CHECKED_KEY], (result) => {
      const hasEnabled = Object.prototype.hasOwnProperty.call(result || {}, VOICE_INPUT_ENABLED_KEY);
      resolve({
        voiceInputEnabled: hasEnabled ? Boolean(result[VOICE_INPUT_ENABLED_KEY]) : true,
        voiceInputPermissionState: result?.[VOICE_INPUT_PERMISSION_STATE_KEY] || 'unknown',
        voiceInputPermissionLastChecked: result?.[VOICE_INPUT_PERMISSION_LAST_CHECKED_KEY] || null,
      });
    });
  });
export const setVoiceInputSettings = (updates) =>
  new Promise((resolve, reject) => {
    chrome.storage.local.set(updates, () => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }
      resolve();
    });
  });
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
// prettier-ignore
export function getVoiceToggleDisabledReason(settings = voiceInputSettings) {
  if (!isSpeechRecognitionSupported() || !(navigator.mediaDevices && navigator.mediaDevices.getUserMedia)) return 'unsupported';
  if (!settings.voiceInputEnabled) return 'disabled';
  if (settings.voiceInputPermissionState === 'denied') return 'denied';
  return null;
}
export function updateVoiceToggleButtonState(voiceToggleButton) {
  if (!voiceToggleButton) return;
  const disabledReason = getVoiceToggleDisabledReason();
  const shouldDisable = Boolean(disabledReason);
  if (shouldDisable && isListening) stopVoiceInput();
  voiceToggleButton.disabled = shouldDisable;
  voiceToggleButton.title = VOICE_TOGGLE_TITLES[disabledReason] || 'Voice Input';
}
export async function syncVoiceInputSettings() {
  voiceInputSettings = await getVoiceInputSettings();
  return voiceInputSettings;
}
async function persistVoiceState(enabled, permissionState) {
  await setVoiceInputSettings({
    [VOICE_INPUT_ENABLED_KEY]: enabled,
    [VOICE_INPUT_PERMISSION_STATE_KEY]: permissionState,
    [VOICE_INPUT_PERMISSION_LAST_CHECKED_KEY]: Date.now(),
  });
  await syncVoiceInputSettings();
}
export const persistDeniedVoiceInputState = () => persistVoiceState(false, 'denied');
export const persistGrantedVoiceInputState = () => persistVoiceState(true, 'granted');
export function toggleVoiceInput(voiceToggleButton, userInput) {
  if (!isSpeechRecognitionSupported()) {
    showBlocked('unsupported');
    return Promise.resolve();
  }
  const disabledReason = getVoiceToggleDisabledReason();
  if (disabledReason) {
    showBlocked(disabledReason);
    return Promise.resolve();
  }
  if (isListening) {
    stopVoiceInput(voiceToggleButton, userInput);
    return Promise.resolve();
  }
  return startVoiceInput(voiceToggleButton, userInput);
}
function applyContinuousUi(active, voiceToggleButton, userInput) {
  if (voiceToggleButton) {
    for (const cls of ['active', 'listening']) {
      if (active) voiceToggleButton.classList.add(cls);
      else voiceToggleButton.classList.remove(cls);
    }
    const icon = voiceToggleButton.querySelector('.material-symbols-outlined');
    if (icon) icon.textContent = active ? 'stop' : 'mic';
  }
  if (userInput)
    userInput.placeholder = active ? 'Listening... Speak now' : 'Type a prompt or paste an image';
}
// prettier-ignore
async function handlePermissionDenied() {
  try {
    await persistDeniedVoiceInputState();
  } catch (storageError) {
    console.error('Failed to persist denied microphone state:', storageError);
  }
  if (firstPermissionDenial) {
    loadingManager.showToast('Microphone access denied. Re-enable voice input in Settings after updating the browser microphone permission.', 'error', 8000);
    firstPermissionDenial = false;
  } else loadingManager.showToast('Microphone access denied', 'error');
}
export async function startVoiceInput(voiceToggleButton, userInput) {
  try {
    const settings = await syncVoiceInputSettings();
    const disabledReason = getVoiceToggleDisabledReason(settings);
    if (disabledReason) {
      showBlocked(disabledReason);
      return;
    }
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    stream.getTracks().forEach((track) => track.stop());
    await persistGrantedVoiceInputState();
    stopActiveRecognitionForNewStart();
    const Recognition = getSpeechRecognitionConstructor();
    if (!Recognition) {
      showBlocked('unsupported');
      return;
    }
    const recognition = new Recognition();
    speechRecognition = recognition;
    recognitionMode = 'continuous';
    continuousRecognitionUi = { voiceToggleButton, userInput };
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.lang = 'en-US';
    recognition.onstart = () => {
      if (speechRecognition !== recognition) return;
      isListening = true;
      applyContinuousUi(true, voiceToggleButton, userInput);
      loadingManager.showToast('Listening... Click to stop', 'info');
    };
    recognition.onresult = (event) => {
      if (speechRecognition !== recognition) return;
      let finalTranscript = '';
      for (let i = event.resultIndex; i < event.results.length; i++) {
        if (event.results[i].isFinal) finalTranscript += event.results[i][0].transcript;
      }
      if (finalTranscript && userInput) {
        userInput.value += finalTranscript + ' ';
        userInput.focus();
        userInput.selectionStart = userInput.selectionEnd = userInput.value.length;
      }
    };
    recognition.onerror = async (event) => {
      if (speechRecognition !== recognition) return;
      console.error('Speech recognition error:', event.error);
      if (event.error === 'not-allowed') {
        await handlePermissionDenied();
        stopVoiceInput(voiceToggleButton, userInput);
      } else if (event.error === 'no-speech')
        console.warn('Speech recognition: No speech detected (will restart)');
      else {
        loadingManager.showToast('Voice error: ' + event.error, 'error');
        stopVoiceInput(voiceToggleButton, userInput);
      }
    };
    recognition.onend = () => {
      if (speechRecognition !== recognition || recognitionMode !== 'continuous') return;
      if (!isListening) return;
      try {
        recognition.start();
      } catch (error) {
        console.error('Failed to restart voice input:', error);
        stopVoiceInput(voiceToggleButton, userInput);
      }
    };
    recognition.start();
  } catch (error) {
    console.error('Failed to start voice input:', error);
    if (isMicrophonePermissionDenied(error)) await handlePermissionDenied();
    else loadingManager.showToast('Failed to start voice input', 'error');
    stopVoiceInput(voiceToggleButton, userInput);
  }
}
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
        /* ignore */
      }
    }
  }
  isListening = false;
  continuousRecognitionUi = { voiceToggleButton: null, userInput: null };
  applyContinuousUi(false, voiceToggleButton, userInput);
}
function stopActiveRecognitionForNewStart() {
  const cancelOneShot = cancelActiveOneShot;
  cancelActiveOneShot = null;
  if (typeof cancelOneShot === 'function') {
    try {
      cancelOneShot();
    } catch (_) {
      /* ignore */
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
      /* ignore */
    }
  }
}
export const getIsListening = () => isListening;
// prettier-ignore
export function listenOnce({ onFinal, onTranscript, onError, onEnd, lang = 'en-US', interimResults = false } = {}) {
  stopActiveRecognitionForNewStart();
  const settingBlock =
    voiceInputSettings.voiceInputEnabled === false ? 'disabled' : voiceInputSettings.voiceInputPermissionState === 'denied' ? 'denied' : null;
  if (settingBlock) {
    scheduleMicrotask(() => {
      const error = new Error(
        settingBlock === 'disabled' ? 'Voice input is disabled in Options.' : 'Microphone permission is denied. Re-enable voice input in Options.'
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
  recognition.interimResults = Boolean(interimResults);
  let settled = false;
  let finalTranscript = '';
  const detach = () => {
    try {
      recognition.onstart = null;
      recognition.onresult = null;
      recognition.onerror = null;
      recognition.onend = null;
    } catch (_) { /* ignore */ }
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
      } catch (_) { /* ignore */ }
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
    if (!final) return;
    finalTranscript += final;
    const trimmed = finalTranscript.trim();
    if (!trimmed) return;
    settled = true;
    cleanup();
    detach();
    abortRecognition();
    callSafely(onTranscript, trimmed, true);
    callSafely(onFinal, trimmed);
    callSafely(onEnd);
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
