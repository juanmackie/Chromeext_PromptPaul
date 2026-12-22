/**
 * @fileoverview Programmatic one-shot speech recognition for the hands-free loop.
 * @module chatVoice.test
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../loadingManager.js', () => ({
  loadingManager: { showToast: vi.fn() },
}));

import { getIsListening, listenOnce, syncVoiceInputSettings } from '../src/chat/ChatVoice.js';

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
});

describe('listenOnce', () => {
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
    expect(recognition.lang).toBe('en-US');
    expect(recognition.continuous).toBe(false);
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

    recognition.onresult({
      resultIndex: 0,
      results: [{ 0: { transcript: 'Hel' }, isFinal: false }],
    });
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

    staleFirstResult({
      resultIndex: 0,
      results: [{ 0: { transcript: 'stale' }, isFinal: true }],
    });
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
});
