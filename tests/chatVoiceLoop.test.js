/**
 * @fileoverview Hands-free voice loop state machine and persisted toggle.
 * @module chatVoiceLoop.test
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  HANDS_FREE_ENABLED_KEY,
  VOICE_LOOP_STATES,
  createVoiceLoop,
  describeVoiceLoopState,
  getHandsFreeEnabled,
  setHandsFreeEnabled,
} from '../src/chat/ChatVoiceLoop.js';

function createHarness(overrides = {}) {
  const listens = [];
  const listenOnce = vi.fn((callbacks) => {
    const entry = { callbacks, stopped: false };
    listens.push(entry);
    return () => {
      entry.stopped = true;
    };
  });
  const speaks = [];
  const speakText = vi.fn((text, callbacks = {}) => {
    speaks.push({ text, callbacks });
  });
  const stopSpeaking = vi.fn();
  const sendInstruction = vi.fn();
  const states = [];
  const ui = [];
  const loop = createVoiceLoop({
    listenOnce,
    speakText,
    stopSpeaking,
    sendInstruction,
    onStateChange: (snapshot) => states.push(snapshot),
    setListeningUI: (flag) => ui.push(flag),
    ...overrides,
  });
  return {
    loop,
    listens,
    speaks,
    listenOnce,
    speakText,
    stopSpeaking,
    sendInstruction,
    states,
    ui,
  };
}

afterEach(() => {
  delete globalThis.chrome;
});

describe('hands-free voice loop', () => {
  it('flows listen -> submit -> thinking -> speak -> listen without double activity', async () => {
    const h = createHarness();
    await h.loop.toggleHandsFree();

    expect(h.loop.getState()).toBe(VOICE_LOOP_STATES.LISTENING);
    expect(h.listenOnce).toHaveBeenCalledTimes(1);
    expect(h.states[0]).toMatchObject({
      state: 'listening',
      enabled: true,
      status: 'Listening...',
      error: null,
    });
    expect(describeVoiceLoopState(h.states[0])).toEqual({
      label: 'Hands-free on',
      ariaPressed: 'true',
      statusText: 'Listening...',
    });

    const firstListen = h.listens[0];
    firstListen.callbacks.onFinal('  open settings  ');
    expect(h.sendInstruction).toHaveBeenCalledWith('open settings');
    expect(h.loop.getState()).toBe(VOICE_LOOP_STATES.THINKING);
    expect(firstListen.stopped).toBe(true);
    expect(h.listenOnce).toHaveBeenCalledTimes(1);

    firstListen.callbacks.onFinal('duplicate');
    expect(h.sendInstruction).toHaveBeenCalledTimes(1);

    h.loop.onRunFinished('**Done** — see [docs](https://example.test) 🚀');
    expect(h.loop.getState()).toBe(VOICE_LOOP_STATES.SPEAKING);
    expect(h.speaks).toHaveLength(1);
    expect(h.speaks[0].text).toBe('Done — see docs');
    expect(h.listenOnce).toHaveBeenCalledTimes(1);

    h.loop.onRunFinished('second finish while speaking');
    expect(h.speaks).toHaveLength(1);

    h.speaks[0].callbacks.onEnd();
    expect(h.loop.getState()).toBe(VOICE_LOOP_STATES.LISTENING);
    expect(h.listenOnce).toHaveBeenCalledTimes(2);
    expect(h.loop.getSnapshot()).toMatchObject({ state: 'listening', enabled: true, error: null });
  });

  it('ignores empty transcripts and does not speak empty cleaned text', async () => {
    const h = createHarness();
    await h.loop.toggleHandsFree();

    h.listens[0].callbacks.onFinal('   ');
    expect(h.sendInstruction).not.toHaveBeenCalled();
    expect(h.loop.getState()).toBe(VOICE_LOOP_STATES.LISTENING);

    h.listens[0].callbacks.onFinal('hello');
    expect(h.sendInstruction).toHaveBeenCalledTimes(1);
    h.loop.onRunFinished('```js\nconst onlyCode = true;\n```');
    expect(h.speaks).toHaveLength(0);
    expect(h.loop.getState()).toBe(VOICE_LOOP_STATES.LISTENING);
    expect(h.listenOnce).toHaveBeenCalledTimes(2);
  });

  it('stop cancels both recognition and speech and ignores stale callbacks', async () => {
    const listening = createHarness();
    await listening.loop.toggleHandsFree();
    const activeListen = listening.listens[0];
    listening.loop.stop();

    expect(activeListen.stopped).toBe(true);
    expect(listening.stopSpeaking).toHaveBeenCalled();
    expect(listening.loop.getState()).toBe(VOICE_LOOP_STATES.IDLE);
    activeListen.callbacks.onFinal('late transcript');
    activeListen.callbacks.onEnd();
    expect(listening.sendInstruction).not.toHaveBeenCalled();
    expect(listening.listenOnce).toHaveBeenCalledTimes(1);

    const speaking = createHarness();
    await speaking.loop.toggleHandsFree();
    speaking.listens[0].callbacks.onFinal('hello');
    speaking.loop.onRunFinished('The answer.');
    const activeSpeech = speaking.speaks[0];
    expect(speaking.loop.getState()).toBe(VOICE_LOOP_STATES.SPEAKING);

    speaking.loop.stop();
    expect(speaking.stopSpeaking).toHaveBeenCalledTimes(1);
    expect(speaking.loop.getState()).toBe(VOICE_LOOP_STATES.IDLE);
    activeSpeech.callbacks.onEnd();
    activeSpeech.callbacks.onError(new Error('late speech error'));
    expect(speaking.listenOnce).toHaveBeenCalledTimes(1);
    expect(speaking.loop.getState()).toBe(VOICE_LOOP_STATES.IDLE);
  });

  it('bounds speech errors and surfaces the final error while stopping', async () => {
    const h = createHarness();
    await h.loop.toggleHandsFree();

    h.listens[0].callbacks.onFinal('first');
    h.loop.onRunFinished('First answer');
    h.speaks[0].callbacks.onError(new Error('voice glitch'));
    expect(h.loop.getState()).toBe(VOICE_LOOP_STATES.LISTENING);
    expect(h.listenOnce).toHaveBeenCalledTimes(2);

    h.listens[1].callbacks.onFinal('second');
    h.loop.onRunFinished('Second answer');
    h.speaks[1].callbacks.onError(new Error('voice glitch'));
    expect(h.loop.getState()).toBe(VOICE_LOOP_STATES.PAUSED);
    expect(h.loop.getSnapshot()).toMatchObject({
      state: 'paused',
      enabled: false,
      error: 'voice glitch',
    });
    expect(h.listenOnce).toHaveBeenCalledTimes(2);
  });

  it('stops immediately on unavailable TTS or recognition errors', async () => {
    const ttsUnavailable = createHarness();
    await ttsUnavailable.loop.toggleHandsFree();
    ttsUnavailable.listens[0].callbacks.onFinal('hello');
    ttsUnavailable.loop.onRunFinished('Answer');
    ttsUnavailable.speaks[0].callbacks.onError(
      Object.assign(new Error('Text-to-speech is not available'), { code: 'unavailable' })
    );
    expect(ttsUnavailable.loop.getState()).toBe(VOICE_LOOP_STATES.PAUSED);
    expect(ttsUnavailable.listenOnce).toHaveBeenCalledTimes(1);

    const recognition = createHarness();
    await recognition.loop.toggleHandsFree();
    recognition.listens[0].callbacks.onError(
      Object.assign(new Error('Speech recognition is not supported'), { code: 'unsupported' })
    );
    expect(recognition.loop.getState()).toBe(VOICE_LOOP_STATES.PAUSED);
    expect(recognition.loop.getSnapshot().error).toContain('not supported');

    const noSpeech = createHarness();
    await noSpeech.loop.toggleHandsFree();
    noSpeech.listens[0].callbacks.onEnd();
    expect(noSpeech.loop.getState()).toBe(VOICE_LOOP_STATES.PAUSED);
    expect(noSpeech.loop.getSnapshot().error).toBe('No speech detected');
  });

  it('pauses when sending the instruction fails', async () => {
    const sendInstruction = vi.fn(() => {
      throw new Error('send failed');
    });
    const h = createHarness({ sendInstruction });
    await h.loop.toggleHandsFree();
    h.listens[0].callbacks.onFinal('do something');

    expect(h.loop.getState()).toBe(VOICE_LOOP_STATES.PAUSED);
    expect(h.loop.getSnapshot().error).toBe('send failed');
    expect(h.listenOnce).toHaveBeenCalledTimes(1);
  });

  it('dispose cancels activity without wiping the persisted toggle', async () => {
    const store = {};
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
    const h = createHarness();
    await h.loop.toggleHandsFree();
    expect(store.handsFreeVoiceEnabled).toBe(true);
    const activeListen = h.listens[0];

    h.loop.dispose();

    expect(activeListen.stopped).toBe(true);
    expect(h.stopSpeaking).toHaveBeenCalled();
    expect(h.loop.getState()).toBe(VOICE_LOOP_STATES.IDLE);
    expect(store.handsFreeVoiceEnabled).toBe(true);
    activeListen.callbacks.onFinal('late transcript');
    expect(h.sendInstruction).not.toHaveBeenCalled();
  });

  it('persists handsFreeVoiceEnabled with default false', async () => {
    const store = {};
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

    expect(HANDS_FREE_ENABLED_KEY).toBe('handsFreeVoiceEnabled');
    expect(await getHandsFreeEnabled()).toBe(false);
    await setHandsFreeEnabled(true);
    expect(store.handsFreeVoiceEnabled).toBe(true);
    expect(await getHandsFreeEnabled()).toBe(true);

    const h = createHarness();
    await h.loop.toggleHandsFree();
    expect(store.handsFreeVoiceEnabled).toBe(true);
    await h.loop.toggleHandsFree();
    expect(store.handsFreeVoiceEnabled).toBe(false);
    expect(h.loop.getState()).toBe(VOICE_LOOP_STATES.IDLE);
    expect(describeVoiceLoopState(h.loop.getSnapshot())).toEqual({
      label: 'Hands-free off',
      ariaPressed: 'false',
      statusText: 'Hands-free off',
    });
  });
});
