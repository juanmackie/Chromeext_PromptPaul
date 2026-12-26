import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getSpeechVoices,
  isSpeechAvailable,
  pickPreferredVoice,
  prepareTextForSpeech,
  resetSpeechForTests,
  speakText,
  stopSpeaking,
} from '../src/chat/ChatSpeech.js';
const waitForSpeech = () => new Promise((resolve) => setTimeout(resolve, 0));
function installChromeTts({ voices = [], speakError = null } = {}) {
  const calls = { speak: [], stop: 0 };
  const chromeMock = {
    runtime: { lastError: null },
    tts: {
      getVoices: (callback) => callback(voices),
      speak: (utterance, options, callback) => {
        calls.speak.push({ utterance, options });
        if (speakError) {
          chromeMock.runtime.lastError = { message: speakError };
          callback?.();
          chromeMock.runtime.lastError = null;
        } else {
          callback?.();
        }
      },
      stop: (callback) => {
        calls.stop += 1;
        callback?.();
      },
    },
  };
  globalThis.chrome = chromeMock;
  return { chromeMock, calls };
}
function installWebSpeech({ voices = [], loadAsync = false } = {}) {
  const listeners = {};
  const calls = { speak: [], cancel: 0 };
  let voicesReady = !loadAsync;
  const synth = {
    getVoices: vi.fn(() => (voicesReady ? voices : [])),
    speak: vi.fn((utterance) => {
      calls.speak.push(utterance);
    }),
    cancel: vi.fn(() => {
      calls.cancel += 1;
    }),
    addEventListener: vi.fn((type, listener) => {
      listeners[type] = listener;
    }),
    removeEventListener: vi.fn(),
  };
  class MockUtterance {
    constructor(text) {
      this.text = text;
      this.lang = '';
      this.voice = null;
      this.rate = 1;
      this.pitch = 1;
      this.volume = 1;
      this.onstart = null;
      this.onend = null;
      this.onerror = null;
    }
  }
  globalThis.window = { speechSynthesis: synth, SpeechSynthesisUtterance: MockUtterance };
  return {
    calls,
    loadVoices: () => {
      voicesReady = true;
      listeners.voiceschanged?.();
    },
  };
}
afterEach(() => {
  resetSpeechForTests();
  delete globalThis.chrome;
  delete globalThis.window;
});
describe('voice preference', () => {
  const voices = [
    { voiceName: 'Google Deutsch', lang: 'de-DE', remote: true, eventTypes: ['start', 'end'] },
    { voiceName: 'Local English', lang: 'en-US', remote: false, eventTypes: ['start', 'end'] },
    {
      voiceName: 'Microsoft Natural English',
      lang: 'en-US',
      remote: true,
      eventTypes: ['start', 'end'],
    },
    {
      voiceName: 'Google UK English Female',
      lang: 'en-GB',
      remote: true,
      eventTypes: ['start', 'end'],
    },
    { voiceName: 'Google US English', lang: 'en-US', remote: true, eventTypes: ['start', 'end'] },
  ];
  it('prefers exact-language remote Google voices deterministically', () => {
    expect(pickPreferredVoice(voices, 'en-US').voiceName).toBe('Google US English');
    expect(pickPreferredVoice(voices, 'en-GB').voiceName).toBe('Google UK English Female');
    const reversed = [...voices].reverse();
    expect(pickPreferredVoice(reversed, 'en-US').voiceName).toBe('Google US English');
    expect(pickPreferredVoice(reversed, 'en-GB').voiceName).toBe('Google UK English Female');
  });
  it('puts remote matching-language voices before local and never picks non-English when English exists', () => {
    const noGoogle = voices.filter((voice) => !/google/i.test(voice.voiceName));
    expect(pickPreferredVoice(noGoogle, 'en-US').voiceName).toBe('Microsoft Natural English');
    const englishAndForeign = [
      { voiceName: 'Google Deutsch', lang: 'de-DE', remote: true },
      { voiceName: 'Local English', lang: 'en-US', remote: false },
    ];
    expect(pickPreferredVoice(englishAndForeign, 'en-US').voiceName).toBe('Local English');
  });
  it('falls back to the default voice when no matching language exists', () => {
    const foreign = [
      { voiceName: 'Español', lang: 'es-ES', remote: true },
      { voiceName: 'Français Default', lang: 'fr-FR', remote: false, default: true },
    ];
    expect(pickPreferredVoice(foreign, 'en-US').voiceName).toBe('Français Default');
    expect(pickPreferredVoice([], 'en-US')).toBeNull();
    expect(pickPreferredVoice(null, 'en-US')).toBeNull();
  });
  it('prefers voices that advertise an end event when other metadata ties', () => {
    const tied = [
      { voiceName: 'Other English A', lang: 'en-US', remote: true, eventTypes: ['start'] },
      { voiceName: 'Other English Z', lang: 'en-US', remote: true, eventTypes: ['start', 'end'] },
    ];
    expect(pickPreferredVoice(tied, 'en-US').voiceName).toBe('Other English Z');
  });
  it('supports Web Speech voices by name and localService for high-quality selection', () => {
    const synthVoices = [
      { name: 'Local English', lang: 'en-US', localService: true, default: true },
      { name: 'Mimic3 English', lang: 'en-US', localService: true, default: false },
      { name: 'Microsoft Natural English', lang: 'en-US', localService: false, default: false },
      { name: 'Google UK English Female', lang: 'en-GB', localService: false, default: false },
      { name: 'Google US English', lang: 'en-US', localService: false, default: false },
    ];
    expect(pickPreferredVoice(synthVoices, 'en-US').name).toBe('Google US English');
    expect(pickPreferredVoice(synthVoices, 'en-GB').name).toBe('Google UK English Female');
    const linuxVoices = [
      { name: 'English (United States)', lang: 'en-US', localService: true, default: true },
      { name: 'Mimic3 English', lang: 'en-US', localService: true, default: false },
    ];
    expect(pickPreferredVoice(linuxVoices, 'en-US').name).toBe('Mimic3 English');
  });
});
it('strips Markdown, code, links, HTML, emoji, and table pipes', () => {
  const input = [
    '## Title',
    '**Bold** text with a [link label](https://example.com/a).',
    '```js',
    'const spokenCode = true;',
    '```',
    'Run `inlineCode` now.',
    '| Name | Value |',
    '| --- | --- |',
    '| Alpha | 1 |',
    '<div class="x">Visible &amp; clean</div> 🚀',
    'Loaded skill: secret-tool',
    'Loaded skill: hidden chatter',
    'Final sentence.',
  ].join('\n');
  const result = prepareTextForSpeech(input);
  expect(result).toContain('Title');
  expect(result).toContain('Bold text with a link label.');
  expect(result).toContain('Run now.');
  expect(result).toContain('Name Value Alpha 1');
  expect(result).toContain('Visible & clean');
  expect(result).toContain('Final sentence.');
  expect(result).not.toContain('https://example.com');
  expect(result).not.toContain('spokenCode');
  expect(result).not.toContain('inlineCode');
  expect(result).not.toContain('<div');
  expect(result).not.toContain('🚀');
  expect(result).not.toContain('|');
  expect(result).not.toContain('---');
  expect(result).not.toContain('Loaded skill');
  expect(result).not.toContain('hidden chatter');
});
it('removes bare URLs and redacts secret-shaped values', () => {
  const result = prepareTextForSpeech(
    'See https://example.com/private and use sk-abcdefghijklmnopqrstuvwx with password: hunter2.'
  );
  expect(result).not.toContain('https://example.com');
  expect(result).not.toContain('sk-abcdefghijklmnopqrstuvwx');
  expect(result).not.toContain('hunter2');
  expect(result).toContain('redacted');
});
it('normalizes currency, clock times, and simple math operators for speech', () => {
  expect(prepareTextForSpeech('Total $19.99 now')).toBe('Total 19 dollars and 99 cents now');
  expect(prepareTextForSpeech('$5')).toBe('5 dollars');
  expect(prepareTextForSpeech('$1')).toBe('1 dollar');
  expect(prepareTextForSpeech('$0.99')).toBe('99 cents');
  expect(prepareTextForSpeech('€10')).toBe('10 euros');
  expect(prepareTextForSpeech('£2.50')).toBe('2 pounds and 50 pence');
  expect(prepareTextForSpeech('Meet at 14:05')).toBe('Meet at 14 oh 5');
  expect(prepareTextForSpeech('Meet at 9:00')).toBe("Meet at 9 o'clock");
  expect(prepareTextForSpeech('Meet at 9:00 am')).toBe('Meet at 9:00 am');
  expect(prepareTextForSpeech('Timestamp 15:04:05')).toBe('Timestamp 15:04:05');
  expect(prepareTextForSpeech('18 x 24')).toBe('18 times 24');
  expect(prepareTextForSpeech('18×24')).toBe('18 times 24');
  expect(prepareTextForSpeech('2 * 3')).toBe('2 times 3');
  expect(prepareTextForSpeech('10 / 2')).toBe('10 divided by 2');
});
it('keeps markdown, code, URL, and secret redaction intact alongside number normalization', () => {
  const result = prepareTextForSpeech(
    'Pay **$5** at 14:05 via `$10` https://example.test/$20 password: hunter2 sk-abcdefghijklmnopqrstuvwx. Use $19.99 for 18 x 24.'
  );
  expect(result).toContain('Pay 5 dollars at 14 oh 5 via');
  expect(result).toContain('password redacted');
  expect(result).toContain('Use 19 dollars and 99 cents for 18 times 24.');
  expect(result).not.toContain('**');
  expect(result).not.toContain('$10');
  expect(result).not.toContain('https://example.test');
  expect(result).not.toContain('hunter2');
  expect(result).not.toContain('sk-abcdefghijklmnopqrstuvwx');
  expect(result).not.toContain('$20');
});
it('returns empty text when nothing speakable remains', () => {
  expect([prepareTextForSpeech(''), prepareTextForSpeech('   \n  ')]).toEqual(['', '']);
  expect(prepareTextForSpeech('```js\nconst x = 1;\n```')).toBe('');
  expect(prepareTextForSpeech(null)).toBe('');
});
it('truncates at a sentence boundary within the cap and appends a short note', () => {
  const input = `${'First sentence. '.repeat(3)}${'Second sentence with more words. '.repeat(10)}`;
  const result = prepareTextForSpeech(input, 80);
  expect(result.length).toBeLessThanOrEqual(80);
  expect(result).toContain('First sentence.');
  expect(result).toContain('The rest is in the chat.');
  expect(result).not.toContain('Second');
});
it('handles long text without sentence punctuation and small caps', () => {
  const words = 'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda';
  const result = prepareTextForSpeech(words, 32);
  expect(result.length).toBeLessThanOrEqual(32);
  expect(result).toContain('The rest is in the chat.');
  expect(prepareTextForSpeech('Hello world', 0)).toBe('');
});
it('speaks cleaned text with the preferred voice and reports start/end', async () => {
  const { calls } = installChromeTts({
    voices: [
      { voiceName: 'Local English', lang: 'en-US', remote: false },
      { voiceName: 'Google US English', lang: 'en-US', remote: true },
    ],
  });
  const events = [];
  const promise = speakText('Hello **world**', {
    onStart: () => events.push('start'),
    onEnd: () => events.push('end'),
    onError: () => events.push('error'),
  });
  await waitForSpeech();
  expect(calls.speak).toHaveLength(1);
  expect(calls.speak[0].utterance).toBe('Hello world');
  expect(calls.speak[0].options).toMatchObject({
    voiceName: 'Google US English',
    rate: 1.05,
    pitch: 1,
    enqueue: false,
  });
  calls.speak[0].options.onEvent({ type: 'start' });
  calls.speak[0].options.onEvent({ type: 'end' });
  await expect(promise).resolves.toBe(true);
  expect(events).toEqual(['start', 'end']);
});
it('speaks through Web Speech synthesis and selects Google network voices', async () => {
  const { calls } = installWebSpeech({
    voices: [
      { name: 'Local English', lang: 'en-US', localService: true, default: true },
      { name: 'Microsoft Natural English', lang: 'en-US', localService: false },
      { name: 'Google US English', lang: 'en-US', localService: false },
    ],
  });
  const events = [];
  const promise = speakText('Hello **world**', {
    onStart: () => events.push('start'),
    onEnd: () => events.push('end'),
    onError: () => events.push('error'),
  });
  await waitForSpeech();
  expect(calls.speak).toHaveLength(1);
  const utterance = calls.speak[0];
  expect(utterance.text).toBe('Hello world');
  expect(utterance.voice.name).toBe('Google US English');
  expect(utterance.lang).toBe('en-US');
  expect(utterance.rate).toBe(1.05);
  utterance.onstart();
  utterance.onend();
  await expect(promise).resolves.toBe(true);
  expect(events).toEqual(['start', 'end']);
});
it('waits for asynchronously loaded Web Speech voices before choosing a voice', async () => {
  const { calls, loadVoices } = installWebSpeech({
    loadAsync: true,
    voices: [
      { name: 'Local English', lang: 'en-US', localService: true },
      { name: 'Google US English', lang: 'en-US', localService: false },
    ],
  });
  const promise = speakText('Hello');
  await waitForSpeech();
  expect(calls.speak).toHaveLength(0);
  loadVoices();
  await waitForSpeech();
  expect(calls.speak).toHaveLength(1);
  expect(calls.speak[0].voice.name).toBe('Google US English');
  calls.speak[0].onend();
  await expect(promise).resolves.toBe(true);
});
it('falls back to chrome.tts when Web Speech exposes no voices', async () => {
  const { calls: chromeCalls } = installChromeTts({
    voices: [{ voiceName: 'Google US English', lang: 'en-US', remote: true }],
  });
  const { calls: synthCalls, loadVoices } = installWebSpeech({ loadAsync: true, voices: [] });
  const promise = speakText('Hello');
  await waitForSpeech();
  expect(synthCalls.speak).toHaveLength(0);
  loadVoices();
  await waitForSpeech();
  expect(synthCalls.speak).toHaveLength(0);
  expect(chromeCalls.speak).toHaveLength(1);
  expect(chromeCalls.speak[0].options.voiceName).toBe('Google US English');
  chromeCalls.speak[0].options.onEvent({ type: 'end' });
  await expect(promise).resolves.toBe(true);
});
it('cancels Web Speech synthesis on stopSpeaking and ignores stale events', async () => {
  const { calls } = installWebSpeech({
    voices: [{ name: 'Google US English', lang: 'en-US', localService: false }],
  });
  const onEnd = vi.fn();
  const onError = vi.fn();
  const promise = speakText('Speak now', { onEnd, onError });
  await waitForSpeech();
  const utterance = calls.speak[0];
  stopSpeaking();
  await expect(promise).resolves.toBe(false);
  expect(calls.cancel).toBeGreaterThan(0);
  utterance.onend();
  utterance.onerror({ error: 'canceled' });
  expect(onEnd).not.toHaveBeenCalled();
  expect(onError).not.toHaveBeenCalled();
});
it('surfaces Web Speech synthesis errors without throwing and resolves false', async () => {
  const { calls } = installWebSpeech({
    voices: [{ name: 'Google US English', lang: 'en-US', localService: false }],
  });
  const onError = vi.fn();
  const onEnd = vi.fn();
  const promise = speakText('Hello', { onError, onEnd });
  await waitForSpeech();
  calls.speak[0].onerror({ error: 'network' });
  await expect(promise).resolves.toBe(false);
  expect(onError).toHaveBeenCalledTimes(1);
  expect(onError.mock.calls[0][0].code).toBe('tts-error');
  expect(onEnd).not.toHaveBeenCalled();
});
it('surfaces an error event without throwing and resolves false', async () => {
  const { calls } = installChromeTts();
  const onError = vi.fn();
  const onEnd = vi.fn();
  const promise = speakText('Hello', { onError, onEnd });
  await waitForSpeech();
  calls.speak[0].options.onEvent({ type: 'error', errorMessage: 'voice failed' });
  await expect(promise).resolves.toBe(false);
  expect(onError).toHaveBeenCalledTimes(1);
  expect(onError.mock.calls[0][0].message).toBe('voice failed');
  expect(onEnd).not.toHaveBeenCalled();
});
it('handles unavailable chrome.tts and empty text gracefully', async () => {
  const onError = vi.fn();
  await expect(speakText('Hello', { onError })).resolves.toBe(false);
  expect([onError.mock.calls[0][0].code, isSpeechAvailable()]).toEqual(['unavailable', false]);
  await expect(getSpeechVoices()).resolves.toEqual([]);
  const { calls } = installChromeTts();
  const onEmptyEnd = vi.fn();
  await expect(speakText('   ', { onEnd: onEmptyEnd })).resolves.toBe(false);
  expect(onEmptyEnd).toHaveBeenCalledTimes(1);
  expect(calls.speak).toHaveLength(0);
});
it('ignores stale events from canceled utterances', async () => {
  const { calls } = installChromeTts();
  const firstEnd = vi.fn();
  const secondEnd = vi.fn();
  const first = speakText('First', { onEnd: firstEnd });
  await waitForSpeech();
  const firstOptions = calls.speak[0].options;
  const second = speakText('Second', { onEnd: secondEnd });
  await waitForSpeech();
  expect(calls.speak).toHaveLength(2);
  expect(calls.stop).toBeGreaterThan(0);
  firstOptions.onEvent({ type: 'end' });
  expect(firstEnd).not.toHaveBeenCalled();
  await expect(first).resolves.toBe(false);
  calls.speak[1].options.onEvent({ type: 'end' });
  await expect(second).resolves.toBe(true);
  expect(secondEnd).toHaveBeenCalledTimes(1);
  expect(firstEnd).not.toHaveBeenCalled();
});
it('stopSpeaking cancels active speech and blocks its stale callbacks', async () => {
  const { calls } = installChromeTts();
  const onEnd = vi.fn();
  const promise = speakText('Speak now', { onEnd });
  await waitForSpeech();
  const options = calls.speak[0].options;
  stopSpeaking();
  await expect(promise).resolves.toBe(false);
  options.onEvent({ type: 'end' });
  expect(onEnd).not.toHaveBeenCalled();
  expect(calls.stop).toBeGreaterThan(0);
});
