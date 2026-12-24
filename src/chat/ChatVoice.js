/** @fileoverview Voice input: Web Speech recognition setup, settings and */
/** @module ChatVoice */
import { loadingManager } from '../../loadingManager.js';
import { callSafely, chromeStorageGet, chromeStorageSet } from './ChatDom.js';
const VOICE_INPUT_ENABLED_KEY = 'voiceInputEnabled';
const VOICE_INPUT_PERMISSION_STATE_KEY = 'voiceInputPermissionState';
const VOICE_INPUT_PERMISSION_LAST_CHECKED_KEY = 'voiceInputPermissionLastChecked';
const BLOCK_TOASTS = {
  unsupported: ['Voice input not supported in this browser', 'error'],
  disabled: ['Voice input is disabled in Settings', 'info'],
  denied: [
    'Microphone permission denied. Re-enable voice input in Settings and test access again.',
    'error',
  ],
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
export async function getVoiceInputSettings() {
  const result = await chromeStorageGet('local', [
    VOICE_INPUT_ENABLED_KEY,
    VOICE_INPUT_PERMISSION_STATE_KEY,
    VOICE_INPUT_PERMISSION_LAST_CHECKED_KEY,
  ]);
  const hasEnabled = Object.prototype.hasOwnProperty.call(result || {}, VOICE_INPUT_ENABLED_KEY);
  return {
    voiceInputEnabled: hasEnabled ? Boolean(result[VOICE_INPUT_ENABLED_KEY]) : true,
    voiceInputPermissionState: result?.[VOICE_INPUT_PERMISSION_STATE_KEY] || 'unknown',
    voiceInputPermissionLastChecked: result?.[VOICE_INPUT_PERMISSION_LAST_CHECKED_KEY] || null,
  };
}
export const setVoiceInputSettings = (updates) => chromeStorageSet('local', updates);
export function isMicrophonePermissionDenied(error) {
  if (!error) return false;
  const lower = (value) => (typeof value === 'string' ? value.toLowerCase() : '');
  const name = lower(error.name);
  const code = lower(error.error);
  const message = lower(error.message);
  return (
    ['notallowederror', 'permissiondeniederror'].includes(name) ||
    code === 'not-allowed' ||
    ['permission denied', 'permission dismissed', 'not allowed'].some((part) =>
      message.includes(part)
    )
  );
}
export function getVoiceToggleDisabledReason(settings = voiceInputSettings) {
  if (
    !isSpeechRecognitionSupported() ||
    !(navigator.mediaDevices && navigator.mediaDevices.getUserMedia)
  )
    return 'unsupported';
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
    for (const cls of ['active', 'listening']) voiceToggleButton.classList.toggle(cls, active);
    const icon = voiceToggleButton.querySelector('.material-symbols-outlined');
    if (icon) icon.textContent = active ? 'stop' : 'mic';
  }
  if (userInput)
    userInput.placeholder = active ? 'Listening... Speak now' : 'Type a prompt or paste an image';
}
function stopRecognition(recognition) {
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
async function handlePermissionDenied() {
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
    stopRecognition(recognition);
  }
  isListening = false;
  continuousRecognitionUi = { voiceToggleButton: null, userInput: null };
  applyContinuousUi(false, voiceToggleButton, userInput);
}
function stopActiveRecognitionForNewStart() {
  const cancelOneShot = cancelActiveOneShot;
  cancelActiveOneShot = null;
  callSafely(cancelOneShot);
  if (speechRecognition && recognitionMode === 'continuous') {
    const { voiceToggleButton, userInput } = continuousRecognitionUi;
    stopVoiceInput(voiceToggleButton, userInput);
    return;
  }
  if (speechRecognition) {
    const recognition = speechRecognition;
    speechRecognition = null;
    recognitionMode = null;
    stopRecognition(recognition);
  }
}
export const getIsListening = () => isListening;
function rejectListen(code, message, onError, onEnd) {
  scheduleMicrotask(() => {
    const error = new Error(message);
    error.code = code;
    callSafely(onError, error);
    callSafely(onEnd);
  });
  return function stopIgnored() {};
}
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
  if (settingBlock)
    return rejectListen(
      settingBlock,
      settingBlock === 'disabled'
        ? 'Voice input is disabled in Options.'
        : 'Microphone permission is denied. Re-enable voice input in Options.',
      onError,
      onEnd
    );
  const Recognition = getSpeechRecognitionConstructor();
  if (!Recognition)
    return rejectListen(
      'unsupported',
      'Speech recognition is not supported in this browser',
      onError,
      onEnd
    );
  const recognition = new Recognition();
  speechRecognition = recognition;
  recognitionMode = 'once';
  recognition.lang = lang || 'en-US';
  recognition.continuous = false;
  recognition.interimResults = Boolean(interimResults);
  let settled = false;
  let finalTranscript = '';
  const detach = () => {
    for (const name of ['onstart', 'onresult', 'onerror', 'onend']) {
      try {
        recognition[name] = null;
      } catch (_) {
        /* ignore */
      }
    }
  };
  const cleanup = () => {
    if (speechRecognition === recognition) {
      speechRecognition = null;
      if (recognitionMode === 'once') recognitionMode = null;
    }
    if (cancelActiveOneShot === stop) cancelActiveOneShot = null;
  };
  const release = (abort) => {
    cleanup();
    detach();
    if (abort) stopRecognition(recognition);
  };
  const stop = () => {
    if (settled) return;
    settled = true;
    release(true);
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
    release(true);
    callSafely(onTranscript, trimmed, true);
    callSafely(onFinal, trimmed);
    callSafely(onEnd);
  };
  recognition.onerror = (event) => {
    if (settled) return;
    settled = true;
    release(true);
    const code = typeof event?.error === 'string' ? event.error : 'unknown';
    const error = new Error(`Speech recognition error: ${code}`);
    error.code = code;
    callSafely(onError, error);
    callSafely(onEnd);
  };
  recognition.onend = () => {
    if (settled) return;
    settled = true;
    release(false);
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
      release(false);
      const failure = error instanceof Error ? error : new Error(String(error));
      if (!failure.code) failure.code = 'start-failed';
      callSafely(onError, failure);
      callSafely(onEnd);
    });
  }
  return stop;
}
