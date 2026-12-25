import { afterEach, expect, it, vi } from 'vitest';
vi.mock('../loadingManager.js', () => ({ loadingManager: { showToast: vi.fn() } }));
import { loadingManager } from '../loadingManager.js';
import {
  getIsListening,
  getVoiceInputSettings,
  isMicrophonePermissionDenied,
  isMicrophonePermissionDismissed,
  listenOnce,
  persistGrantedVoiceInputState,
  startVoiceInput,
  stopVoiceInput,
  syncVoiceInputSettings,
} from '../src/chat/ChatVoice.js';
import { initializeMicrophonePermissionPage } from '../src/chat/ChatVoicePermissionPage.js';
function installSpeechRecognition(RecognitionClass) {
  const instances = [];
  class MockSpeechRecognition {
    constructor() {
      this.lang = '';
      this.continuous = true;
      this.interimResults = true;
      this.start = vi.fn();
      this.stop = vi.fn();
      this.abort = vi.fn();
      instances.push(this);
    }
  }
  const Ctor = RecognitionClass || MockSpeechRecognition;
  globalThis.window = { SpeechRecognition: Ctor };
  return instances;
}
afterEach(() => {
  delete globalThis.window;
  vi.unstubAllGlobals();
});
function makePermissionPageElements() {
  const fakeElement = (textContent = '') => {
    const listeners = {};
    return {
      textContent,
      disabled: false,
      style: {},
      addEventListener: (type, listener) => {
        listeners[type] = listener;
      },
    };
  };
  const allowButton = fakeElement('Allow microphone');
  const closeButton = fakeElement('Close tab');
  const status = fakeElement('');
  const elements = {
    allowMicButton: allowButton,
    closeMicButton: closeButton,
    micPermissionStatus: status,
  };
  return { allowButton, status, doc: { getElementById: (id) => elements[id] } };
}
it('returns one trimmed final transcript and stops without auto-restart', () => {
  const instances = installSpeechRecognition();
  const onFinal = vi.fn();
  const onTranscript = vi.fn();
  const onEnd = vi.fn();
  const onError = vi.fn();
  const stop = listenOnce({ onFinal, onTranscript, onError, onEnd });
  expect(typeof stop).toBe('function');
  expect(instances).toHaveLength(1);
  const recognition = instances[0];
  expect([recognition.lang, recognition.continuous]).toEqual(['en-US', false]);
  expect(recognition.interimResults).toBe(false);
  expect(recognition.start).toHaveBeenCalledTimes(1);
  expect(getIsListening()).toBe(false);
  const staleResult = recognition.onresult;
  const staleError = recognition.onerror;
  const staleEnd = recognition.onend;
  recognition.onresult({
    resultIndex: 0,
    results: [{ 0: { transcript: '  Hello world  ' }, isFinal: true }],
  });
  expect(onTranscript).toHaveBeenCalledWith('Hello world', true);
  expect(onFinal).toHaveBeenCalledWith('Hello world');
  expect(onEnd).toHaveBeenCalledTimes(1);
  expect(onError).not.toHaveBeenCalled();
  expect(recognition.stop).toHaveBeenCalled();
  staleResult({ resultIndex: 0, results: [{ 0: { transcript: 'again' }, isFinal: true }] });
  staleError({ error: 'no-speech' });
  staleEnd();
  expect(onFinal).toHaveBeenCalledTimes(1);
  expect(onError).not.toHaveBeenCalled();
  expect(onEnd).toHaveBeenCalledTimes(1);
});
it('reports interim transcripts when requested', () => {
  const instances = installSpeechRecognition();
  const onFinal = vi.fn();
  const onTranscript = vi.fn();
  listenOnce({ onFinal, onTranscript, interimResults: true });
  const recognition = instances[0];
  expect(recognition.interimResults).toBe(true);
  recognition.onresult({ resultIndex: 0, results: [{ 0: { transcript: 'Hel' }, isFinal: false }] });
  expect(onTranscript).toHaveBeenCalledWith('Hel', false);
  expect(onFinal).not.toHaveBeenCalled();
  recognition.onresult({
    resultIndex: 0,
    results: [{ 0: { transcript: 'Hello' }, isFinal: true }],
  });
  expect(onFinal).toHaveBeenCalledWith('Hello');
});
it('surfaces recognition errors once and ends', () => {
  const instances = installSpeechRecognition();
  const onFinal = vi.fn();
  const onError = vi.fn();
  const onEnd = vi.fn();
  listenOnce({ onFinal, onError, onEnd });
  const recognition = instances[0];
  recognition.onerror({ error: 'not-allowed' });
  expect(onError).toHaveBeenCalledTimes(1);
  expect(onError.mock.calls[0][0].code).toBe('not-allowed');
  expect(onFinal).not.toHaveBeenCalled();
  expect(onEnd).toHaveBeenCalledTimes(1);
  expect(recognition.stop).toHaveBeenCalled();
});
it('returns a silent stop function that ignores later events', () => {
  const instances = installSpeechRecognition();
  const onFinal = vi.fn();
  const onError = vi.fn();
  const onEnd = vi.fn();
  const stop = listenOnce({ onFinal, onError, onEnd });
  const recognition = instances[0];
  const staleResult = recognition.onresult;
  const staleError = recognition.onerror;
  const staleEnd = recognition.onend;
  stop();
  expect(recognition.stop).toHaveBeenCalledTimes(1);
  staleResult({ resultIndex: 0, results: [{ 0: { transcript: 'late' }, isFinal: true }] });
  staleError({ error: 'no-speech' });
  staleEnd();
  expect(onFinal).not.toHaveBeenCalled();
  expect(onError).not.toHaveBeenCalled();
  expect(onEnd).not.toHaveBeenCalled();
});
it('stops any active recognition before starting another', () => {
  const instances = installSpeechRecognition();
  const firstFinal = vi.fn();
  const secondFinal = vi.fn();
  listenOnce({ onFinal: firstFinal });
  const firstRecognition = instances[0];
  const staleFirstResult = firstRecognition.onresult;
  listenOnce({ onFinal: secondFinal });
  expect(instances).toHaveLength(2);
  expect(firstRecognition.stop).toHaveBeenCalled();
  staleFirstResult({ resultIndex: 0, results: [{ 0: { transcript: 'stale' }, isFinal: true }] });
  expect(firstFinal).not.toHaveBeenCalled();
  instances[1].onresult({
    resultIndex: 0,
    results: [{ 0: { transcript: 'fresh' }, isFinal: true }],
  });
  expect(secondFinal).toHaveBeenCalledWith('fresh');
});
it('refuses to listen when voice input is disabled or microphone permission is denied', async () => {
  const instances = installSpeechRecognition();
  const store = { voiceInputEnabled: false };
  globalThis.chrome = {
    runtime: { lastError: null },
    storage: {
      local: {
        get: (keys, callback) => callback({ ...store }),
        set: (values, callback) => {
          Object.assign(store, values);
          callback?.();
        },
      },
    },
  };
  try {
    await syncVoiceInputSettings();
    const onError = vi.fn();
    const onEnd = vi.fn();
    const stop = listenOnce({ onError, onEnd });
    expect(typeof stop).toBe('function');
    expect(instances).toHaveLength(0);
    await Promise.resolve();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0][0].code).toBe('disabled');
    expect(onEnd).toHaveBeenCalledTimes(1);
    store.voiceInputEnabled = true;
    store.voiceInputPermissionState = 'denied';
    await syncVoiceInputSettings();
    const deniedError = vi.fn();
    listenOnce({ onError: deniedError });
    await Promise.resolve();
    expect(deniedError.mock.calls[0][0].code).toBe('denied');
    expect(instances).toHaveLength(0);
  } finally {
    store.voiceInputEnabled = true;
    store.voiceInputPermissionState = 'unknown';
    await syncVoiceInputSettings().catch(() => {});
    delete globalThis.chrome;
  }
});
it('treats a dismissed microphone prompt as retryable instead of a denial', async () => {
  const instances = installSpeechRecognition();
  const store = { voiceInputEnabled: true, voiceInputPermissionState: 'unknown' };
  const set = vi.fn((values, callback) => {
    Object.assign(store, values);
    callback?.();
  });
  const createTab = vi.fn((options, callback) => callback?.({ id: 7 }));
  globalThis.chrome = {
    runtime: {
      lastError: null,
      getURL: (path) => `chrome-extension://test/${path}`,
    },
    storage: { local: { get: (keys, callback) => callback({ ...store }), set } },
    tabs: { create: createTab },
  };
  let rejectPermission;
  const getUserMedia = vi.fn(
    () =>
      new Promise((_, reject) => {
        rejectPermission = reject;
      })
  );
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
  const dismissed = Object.assign(new Error('Permission dismissed'), {
    name: 'NotAllowedError',
  });
  const denied = Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' });
  expect(isMicrophonePermissionDismissed(dismissed)).toBe(true);
  expect(isMicrophonePermissionDenied(dismissed)).toBe(false);
  expect(isMicrophonePermissionDenied(denied)).toBe(true);
  const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
  loadingManager.showToast.mockClear();
  try {
    const first = startVoiceInput(null, null);
    const second = startVoiceInput(null, null);
    expect(second).toBe(first);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    rejectPermission(dismissed);
    await first;
    expect(set).not.toHaveBeenCalled();
    expect(store).toEqual({ voiceInputEnabled: true, voiceInputPermissionState: 'unknown' });
    expect(instances).toHaveLength(0);
    expect(getIsListening()).toBe(false);
    expect(errorLog).not.toHaveBeenCalled();
    expect(createTab).toHaveBeenCalledWith(
      { url: 'chrome-extension://test/request-mic.html' },
      expect.any(Function)
    );
    expect(loadingManager.showToast).toHaveBeenCalledWith(
      expect.stringContaining('Allow access in the Prompt Paul tab that opened'),
      'info',
      8000
    );
    createTab.mockImplementationOnce((options, callback) => {
      chrome.runtime.lastError = { message: 'Tabs create failed.' };
      callback?.();
      chrome.runtime.lastError = null;
    });
    loadingManager.showToast.mockClear();
    const retry = startVoiceInput(null, null);
    await new Promise((resolve) => setTimeout(resolve, 0));
    rejectPermission(dismissed);
    await retry;
    expect(loadingManager.showToast).toHaveBeenCalledWith(
      expect.stringContaining('Open Prompt Paul Settings'),
      'info',
      8000
    );
  } finally {
    errorLog.mockRestore();
    delete globalThis.chrome;
  }
});
it('records a microphone grant without overriding a disabled voice setting', async () => {
  const store = { voiceInputEnabled: false, voiceInputPermissionState: 'unknown' };
  const set = vi.fn((values, callback) => {
    Object.assign(store, values);
    callback?.();
  });
  globalThis.chrome = {
    runtime: { lastError: null },
    storage: { local: { get: (keys, callback) => callback({ ...store }), set } },
  };
  try {
    await persistGrantedVoiceInputState();
    expect(store.voiceInputEnabled).toBe(false);
    expect(store.voiceInputPermissionState).toBe('granted');
    expect(store.voiceInputPermissionLastChecked).toEqual(expect.any(Number));
  } finally {
    store.voiceInputEnabled = true;
    store.voiceInputPermissionState = 'unknown';
    await syncVoiceInputSettings().catch(() => {});
    delete globalThis.chrome;
  }
});
it('does not start dictation when voice input is disabled while permission is pending', async () => {
  const instances = installSpeechRecognition();
  const store = { voiceInputEnabled: true, voiceInputPermissionState: 'unknown' };
  const set = vi.fn((values, callback) => {
    Object.assign(store, values);
    callback?.();
  });
  globalThis.chrome = {
    runtime: { lastError: null },
    storage: { local: { get: (keys, callback) => callback({ ...store }), set } },
  };
  let resolvePermission;
  const getUserMedia = vi.fn(
    () =>
      new Promise((resolve) => {
        resolvePermission = resolve;
      })
  );
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
  const stop = vi.fn();
  loadingManager.showToast.mockClear();
  try {
    const pending = startVoiceInput(null, null);
    await new Promise((resolve) => setTimeout(resolve, 0));
    store.voiceInputEnabled = false;
    resolvePermission({ getTracks: () => [{ stop }] });
    await pending;
    expect(stop).toHaveBeenCalledTimes(1);
    expect(instances).toHaveLength(0);
    expect(getIsListening()).toBe(false);
    expect(store.voiceInputEnabled).toBe(false);
    expect(store.voiceInputPermissionState).toBe('granted');
    expect(loadingManager.showToast).toHaveBeenCalledWith(
      'Voice input is disabled in Settings',
      'info'
    );
  } finally {
    store.voiceInputEnabled = true;
    store.voiceInputPermissionState = 'unknown';
    await syncVoiceInputSettings().catch(() => {});
    delete globalThis.chrome;
  }
});
it('does not start dictation when voice input settings cannot be verified after permission', async () => {
  const instances = installSpeechRecognition();
  const store = { voiceInputEnabled: true, voiceInputPermissionState: 'unknown' };
  const set = vi.fn((values, callback) => {
    Object.assign(store, values);
    callback?.();
  });
  let getCount = 0;
  const get = vi.fn((keys, callback) => {
    getCount += 1;
    if (getCount === 3) {
      globalThis.chrome.runtime.lastError = { message: 'Storage read failed.' };
      callback({});
      globalThis.chrome.runtime.lastError = null;
      return;
    }
    callback({ ...store });
  });
  globalThis.chrome = { runtime: { lastError: null }, storage: { local: { get, set } } };
  let resolvePermission;
  const getUserMedia = vi.fn(
    () =>
      new Promise((resolve) => {
        resolvePermission = resolve;
      })
  );
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
  const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
  loadingManager.showToast.mockClear();
  try {
    const pending = startVoiceInput(null, null);
    await new Promise((resolve) => setTimeout(resolve, 0));
    resolvePermission({ getTracks: () => [{ stop: vi.fn() }] });
    await pending;
    expect(getCount).toBeGreaterThanOrEqual(3);
    expect(instances).toHaveLength(0);
    expect(getIsListening()).toBe(false);
    expect(errorLog).toHaveBeenCalledWith(
      'Failed to verify voice input settings:',
      expect.any(Object)
    );
    expect(loadingManager.showToast).toHaveBeenCalledWith(
      'Could not verify voice input settings',
      'error'
    );
  } finally {
    errorLog.mockRestore();
    store.voiceInputEnabled = true;
    store.voiceInputPermissionState = 'unknown';
    await syncVoiceInputSettings().catch(() => {});
    delete globalThis.chrome;
  }
});
it('propagates storage read failures for strict voice settings checks', async () => {
  globalThis.chrome = {
    runtime: { lastError: { message: 'Storage read failed.' } },
    storage: { local: { get: (keys, callback) => callback({}) } },
  };
  try {
    await expect(getVoiceInputSettings({ propagateErrors: true })).rejects.toThrow(
      'Storage read failed.'
    );
  } finally {
    delete globalThis.chrome;
  }
});
it('requests microphone from the permission page and persists only after a grant', async () => {
  const { allowButton, status, doc } = makePermissionPageElements();
  const stop = vi.fn();
  const getUserMedia = vi.fn().mockResolvedValue({ getTracks: () => [{ stop }] });
  const persistGranted = vi.fn().mockResolvedValue();
  const closeTab = vi.fn();
  const scheduleClose = vi.fn();
  const page = initializeMicrophonePermissionPage({
    doc,
    nav: { mediaDevices: { getUserMedia } },
    getSettings: vi.fn().mockResolvedValue({ voiceInputEnabled: true }),
    persistGranted,
    closeTab,
    scheduleClose,
  });
  await page.requestMicrophoneAccess();
  expect(getUserMedia).toHaveBeenCalledWith({ audio: true });
  expect(stop).toHaveBeenCalledTimes(1);
  expect(persistGranted).toHaveBeenCalledTimes(1);
  expect(status.textContent).toContain('Microphone access granted');
  expect(allowButton.disabled).toBe(true);
  expect(scheduleClose).toHaveBeenCalledWith(closeTab);
});
it('keeps the microphone permission page retryable after a dismissed prompt', async () => {
  const { allowButton, status, doc } = makePermissionPageElements();
  const dismissed = Object.assign(new Error('Permission dismissed'), {
    name: 'NotAllowedError',
  });
  const persistGranted = vi.fn();
  const scheduleClose = vi.fn();
  const page = initializeMicrophonePermissionPage({
    doc,
    nav: { mediaDevices: { getUserMedia: vi.fn().mockRejectedValue(dismissed) } },
    getSettings: vi.fn().mockResolvedValue({ voiceInputEnabled: true }),
    persistGranted,
    closeTab: vi.fn(),
    scheduleClose,
  });
  await page.requestMicrophoneAccess();
  expect(persistGranted).not.toHaveBeenCalled();
  expect(allowButton.disabled).toBe(false);
  expect(status.textContent).toContain('dismissed');
  expect(scheduleClose).not.toHaveBeenCalled();
});
it('does not request microphone access when voice input is disabled or settings cannot be read', async () => {
  for (const [getSettings, expected] of [
    [vi.fn().mockResolvedValue({ voiceInputEnabled: false }), 'disabled'],
    [vi.fn().mockRejectedValue(new Error('Storage read failed.')), 'Could not read'],
  ]) {
    const { allowButton, status, doc } = makePermissionPageElements();
    const getUserMedia = vi.fn();
    const persistGranted = vi.fn();
    const page = initializeMicrophonePermissionPage({
      doc,
      nav: { mediaDevices: { getUserMedia } },
      getSettings,
      persistGranted,
      closeTab: vi.fn(),
      scheduleClose: vi.fn(),
    });
    await page.requestMicrophoneAccess();
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(persistGranted).not.toHaveBeenCalled();
    expect(status.textContent).toContain(expected);
    expect(allowButton.disabled).toBe(false);
  }
});
it('opens the permission page without calling getUserMedia when browser permission is prompt', async () => {
  installSpeechRecognition();
  const createTab = vi.fn((options, callback) => callback?.({ id: 11 }));
  const set = vi.fn();
  globalThis.chrome = {
    runtime: { lastError: null, getURL: (path) => `chrome-extension://test/${path}` },
    storage: {
      local: {
        get: (keys, callback) =>
          callback({ voiceInputEnabled: true, voiceInputPermissionState: 'unknown' }),
        set,
      },
    },
    tabs: { create: createTab },
  };
  const getUserMedia = vi.fn();
  vi.stubGlobal('navigator', {
    mediaDevices: { getUserMedia },
    permissions: { query: vi.fn().mockResolvedValue({ state: 'prompt' }) },
  });
  loadingManager.showToast.mockClear();
  try {
    await startVoiceInput(null, null);
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(set).not.toHaveBeenCalled();
    expect(createTab).toHaveBeenCalledWith(
      { url: 'chrome-extension://test/request-mic.html' },
      expect.any(Function)
    );
    expect(loadingManager.showToast).toHaveBeenCalledWith(
      expect.stringContaining('Allow access in the Prompt Paul tab that opened'),
      'info',
      8000
    );
  } finally {
    delete globalThis.chrome;
  }
});
it('skips the getUserMedia preflight when browser permission is already granted', async () => {
  const instances = installSpeechRecognition();
  const store = { voiceInputEnabled: true, voiceInputPermissionState: 'granted' };
  const set = vi.fn((values, callback) => {
    Object.assign(store, values);
    callback?.();
  });
  globalThis.chrome = {
    runtime: { lastError: null },
    storage: { local: { get: (keys, callback) => callback({ ...store }), set } },
  };
  const getUserMedia = vi.fn();
  vi.stubGlobal('navigator', {
    mediaDevices: { getUserMedia },
    permissions: { query: vi.fn().mockResolvedValue({ state: 'granted' }) },
  });
  try {
    await startVoiceInput(null, null);
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(instances).toHaveLength(1);
    expect(instances[0].start).toHaveBeenCalledTimes(1);
    stopVoiceInput(null, null);
  } finally {
    delete globalThis.chrome;
  }
});
it('cancels restart scheduling before awaiting persistence after a permission error', async () => {
  const instances = installSpeechRecognition();
  const store = { voiceInputEnabled: true, voiceInputPermissionState: 'granted' };
  let releaseDeniedWrite;
  const set = vi.fn((values, callback) => {
    if (values.voiceInputPermissionState === 'denied') {
      releaseDeniedWrite = () => {
        Object.assign(store, values);
        callback?.();
      };
      return;
    }
    Object.assign(store, values);
    callback?.();
  });
  globalThis.chrome = {
    runtime: { lastError: null },
    storage: { local: { get: (keys, callback) => callback({ ...store }), set } },
  };
  vi.stubGlobal('navigator', {
    mediaDevices: { getUserMedia: vi.fn() },
    permissions: { query: vi.fn().mockResolvedValue({ state: 'granted' }) },
  });
  const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
  loadingManager.showToast.mockClear();
  try {
    await startVoiceInput(null, null);
    const recognition = instances[0];
    expect(recognition.start).toHaveBeenCalledTimes(1);
    recognition.onstart();
    const errorHandling = recognition.onerror({ error: 'not-allowed' });
    recognition.onend();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(recognition.start).toHaveBeenCalledTimes(1);
    expect(recognition.stop).toHaveBeenCalled();
    expect(getIsListening()).toBe(false);
    releaseDeniedWrite();
    await errorHandling;
    expect(store.voiceInputEnabled).toBe(false);
    expect(store.voiceInputPermissionState).toBe('denied');
  } finally {
    errorLog.mockRestore();
    stopVoiceInput(null, null);
    store.voiceInputEnabled = true;
    store.voiceInputPermissionState = 'unknown';
    await syncVoiceInputSettings().catch(() => {});
    delete globalThis.chrome;
  }
});
it('re-arms continuous recognition after onend only when the listening intent remains', async () => {
  const instances = installSpeechRecognition();
  const store = { voiceInputEnabled: true, voiceInputPermissionState: 'granted' };
  globalThis.chrome = {
    runtime: { lastError: null },
    storage: {
      local: {
        get: (keys, callback) => callback({ ...store }),
        set: (values, callback) => callback?.(),
      },
    },
  };
  vi.stubGlobal('navigator', {
    mediaDevices: { getUserMedia: vi.fn() },
    permissions: { query: vi.fn().mockResolvedValue({ state: 'granted' }) },
  });
  try {
    await startVoiceInput(null, null);
    const recognition = instances[0];
    expect(recognition.start).toHaveBeenCalledTimes(1);
    recognition.onstart();
    recognition.onend();
    expect(recognition.start).toHaveBeenCalledTimes(1);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(recognition.start).toHaveBeenCalledTimes(2);
    recognition.onend();
    stopVoiceInput(null, null);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(recognition.start).toHaveBeenCalledTimes(2);
  } finally {
    stopVoiceInput(null, null);
    delete globalThis.chrome;
  }
});
it('fails gracefully when speech recognition is unsupported or cannot start', async () => {
  globalThis.window = {};
  const onError = vi.fn();
  const onEnd = vi.fn();
  const stop = listenOnce({ onError, onEnd });
  expect(typeof stop).toBe('function');
  await Promise.resolve();
  expect(onError).toHaveBeenCalledTimes(1);
  expect(onError.mock.calls[0][0].code).toBe('unsupported');
  expect(onEnd).toHaveBeenCalledTimes(1);
  class ThrowingRecognition {
    constructor() {
      this.start = vi.fn(() => {
        throw new Error('start blocked');
      });
      this.stop = vi.fn();
      this.abort = vi.fn();
    }
  }
  globalThis.window = { SpeechRecognition: ThrowingRecognition };
  const startError = vi.fn();
  const startEnd = vi.fn();
  listenOnce({ onError: startError, onEnd: startEnd });
  await Promise.resolve();
  expect(startError).toHaveBeenCalledTimes(1);
  expect(startError.mock.calls[0][0].code).toBe('start-failed');
  expect(startEnd).toHaveBeenCalledTimes(1);
});
