import { afterEach, expect, it, vi } from 'vitest';
import {
  HANDS_FREE_ENABLED_KEY,
  VOICE_LOOP_STATES,
  classifyVoiceConfirmation,
  createVoiceLoop,
  describeVoiceLoopState,
  getHandsFreeEnabled,
  isPhantomTranscript,
  isVoiceStopCommand,
  setHandsFreeEnabled,
} from '../src/chat/ChatVoiceLoop.js';
import { same } from './helpers/assertions.js';
const { IDLE, LISTENING, THINKING, SPEAKING, PAUSED } = VOICE_LOOP_STATES;
const eq = (actual, expected) => expect(actual).toBe(expected);
const matches = (actual, expected) => expect(actual).toMatchObject(expected);
function installStorage(store) {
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
}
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
  const speakText = vi.fn((text, callbacks = {}) => speaks.push({ text, callbacks }));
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
const calls = (fn) => fn.mock.calls.length;
afterEach(() => {
  delete globalThis.chrome;
});
it('flows listen -> submit -> thinking -> speak -> listen without double activity', async () => {
  const h = createHarness();
  await h.loop.toggleHandsFree();
  expect([h.loop.getState(), calls(h.listenOnce)]).toEqual([LISTENING, 1]);
  matches(h.states[0], { state: 'listening', enabled: true, status: 'Listening...', error: null });
  expect(describeVoiceLoopState(h.states[0])).toEqual({
    label: 'Hands-free on',
    ariaPressed: 'true',
    statusText: 'Listening...',
  });
  const firstListen = h.listens[0];
  firstListen.callbacks.onFinal('  open settings  ');
  expect(h.sendInstruction).toHaveBeenCalledWith('open settings');
  same([h.loop.getState(), firstListen.stopped, calls(h.listenOnce)], [THINKING, true, 1]);
  firstListen.callbacks.onFinal('duplicate');
  eq(calls(h.sendInstruction), 1);
  h.loop.onRunFinished('**Done** — see [docs](https://example.test) 🚀');
  expect([h.loop.getState(), h.speaks.length, h.speaks[0].text, calls(h.listenOnce)]).toEqual([
    SPEAKING,
    1,
    'Done — see docs',
    1,
  ]);
  h.loop.onRunFinished('second finish while speaking');
  eq(h.speaks.length, 1);
  h.speaks[0].callbacks.onEnd();
  expect([h.loop.getState(), calls(h.listenOnce)]).toEqual([LISTENING, 2]);
  matches(h.loop.getSnapshot(), { state: 'listening', enabled: true, error: null });
});
it('ignores empty transcripts and does not speak empty cleaned text', async () => {
  const h = createHarness();
  await h.loop.toggleHandsFree();
  h.listens[0].callbacks.onFinal('   ');
  expect([calls(h.sendInstruction), h.loop.getState()]).toEqual([0, LISTENING]);
  h.listens[0].callbacks.onFinal('hello');
  eq(calls(h.sendInstruction), 1);
  h.loop.onRunFinished('```js\nconst onlyCode = true;\n```');
  expect([h.speaks.length, h.loop.getState(), calls(h.listenOnce)]).toEqual([0, LISTENING, 2]);
});
it('stop cancels both recognition and speech and ignores stale callbacks', async () => {
  const listening = createHarness();
  await listening.loop.toggleHandsFree();
  const activeListen = listening.listens[0];
  listening.loop.stop();
  eq(activeListen.stopped, true);
  expect(listening.stopSpeaking).toHaveBeenCalled();
  expect([listening.loop.getState(), calls(listening.listenOnce)]).toEqual([IDLE, 1]);
  activeListen.callbacks.onFinal('late transcript');
  activeListen.callbacks.onEnd();
  eq(calls(listening.sendInstruction), 0);
  const speaking = createHarness();
  await speaking.loop.toggleHandsFree();
  speaking.listens[0].callbacks.onFinal('hello');
  speaking.loop.onRunFinished('The answer.');
  const activeSpeech = speaking.speaks[0];
  eq(speaking.loop.getState(), SPEAKING);
  speaking.loop.stop();
  eq(calls(speaking.stopSpeaking), 1);
  eq(speaking.loop.getState(), IDLE);
  activeSpeech.callbacks.onEnd();
  activeSpeech.callbacks.onError(new Error('late speech error'));
  expect([calls(speaking.listenOnce), speaking.loop.getState()]).toEqual([1, IDLE]);
});
it('bounds speech errors and surfaces the final error while stopping', async () => {
  const h = createHarness();
  await h.loop.toggleHandsFree();
  h.listens[0].callbacks.onFinal('first');
  h.loop.onRunFinished('First answer');
  h.speaks[0].callbacks.onError(new Error('voice glitch'));
  expect([h.loop.getState(), calls(h.listenOnce)]).toEqual([LISTENING, 2]);
  h.listens[1].callbacks.onFinal('second');
  h.loop.onRunFinished('Second answer');
  h.speaks[1].callbacks.onError(new Error('voice glitch'));
  eq(h.loop.getState(), PAUSED);
  matches(h.loop.getSnapshot(), { state: 'paused', enabled: false, error: 'voice glitch' });
  eq(calls(h.listenOnce), 2);
});
it('stops immediately on unavailable TTS or recognition errors', async () => {
  const ttsUnavailable = createHarness();
  await ttsUnavailable.loop.toggleHandsFree();
  ttsUnavailable.listens[0].callbacks.onFinal('hello');
  ttsUnavailable.loop.onRunFinished('Answer');
  ttsUnavailable.speaks[0].callbacks.onError(
    Object.assign(new Error('Text-to-speech is not available'), { code: 'unavailable' })
  );
  expect([ttsUnavailable.loop.getState(), calls(ttsUnavailable.listenOnce)]).toEqual([PAUSED, 1]);
  const recognition = createHarness();
  await recognition.loop.toggleHandsFree();
  recognition.listens[0].callbacks.onError(
    Object.assign(new Error('Speech recognition is not supported'), { code: 'unsupported' })
  );
  eq(recognition.loop.getState(), PAUSED);
  expect(recognition.loop.getSnapshot().error).toContain('not supported');
  const noSpeech = createHarness();
  await noSpeech.loop.toggleHandsFree();
  noSpeech.listens[0].callbacks.onEnd();
  eq(noSpeech.loop.getState(), PAUSED);
  eq(noSpeech.loop.getSnapshot().error, 'No speech detected');
});
it('pauses when sending the instruction fails', async () => {
  const sendInstruction = vi.fn(() => {
    throw new Error('send failed');
  });
  const h = createHarness({ sendInstruction });
  await h.loop.toggleHandsFree();
  h.listens[0].callbacks.onFinal('do something');
  eq(h.loop.getState(), PAUSED);
  expect([h.loop.getSnapshot().error, calls(h.listenOnce)]).toEqual(['send failed', 1]);
});
it('dispose cancels activity without wiping the persisted toggle', async () => {
  const store = {};
  installStorage(store);
  const h = createHarness();
  await h.loop.toggleHandsFree();
  eq(store.handsFreeVoiceEnabled, true);
  const activeListen = h.listens[0];
  h.loop.dispose();
  eq(activeListen.stopped, true);
  expect(h.stopSpeaking).toHaveBeenCalled();
  expect([h.loop.getState(), store.handsFreeVoiceEnabled]).toEqual([IDLE, true]);
  activeListen.callbacks.onFinal('late transcript');
  eq(calls(h.sendInstruction), 0);
});
it('persists handsFreeVoiceEnabled with default false', async () => {
  const store = {};
  installStorage(store);
  eq(HANDS_FREE_ENABLED_KEY, 'handsFreeVoiceEnabled');
  eq(await getHandsFreeEnabled(), false);
  await setHandsFreeEnabled(true);
  expect([store.handsFreeVoiceEnabled, await getHandsFreeEnabled()]).toEqual([true, true]);
  const h = createHarness();
  await h.loop.toggleHandsFree();
  eq(store.handsFreeVoiceEnabled, true);
  await h.loop.toggleHandsFree();
  expect([store.handsFreeVoiceEnabled, h.loop.getState()]).toEqual([false, IDLE]);
  expect(describeVoiceLoopState(h.loop.getSnapshot())).toEqual({
    label: 'Hands-free off',
    ariaPressed: 'false',
    statusText: 'Hands-free off',
  });
});
it('recognizes phantom transcripts without flagging real instructions', () => {
  for (const text of [
    'thank you',
    'Thank you.',
    'THANKS!',
    'thanks for watching',
    'Thank you for watching.',
    'you',
    'bye',
    'Bye-bye.',
  ])
    expect(isPhantomTranscript(text)).toBe(true);
  for (const text of ['thank you for the update', 'open settings', 'stop', '', '   ', null])
    expect(isPhantomTranscript(text)).toBe(false);
});
it('detects unambiguous stop commands but not phrases containing stop', () => {
  for (const text of [
    'stop',
    'Stop!',
    'stop it',
    'stop that',
    'please stop',
    'okay stop',
    'cancel',
    'cancel that',
    'abort',
    'never mind',
    'stop it now',
  ])
    expect(isVoiceStopCommand(text)).toBe(true);
  for (const text of [
    'stop the music',
    "don't stop",
    'stop by the store',
    'please stop the music',
    'no',
    'open settings',
    '',
  ])
    expect(isVoiceStopCommand(text)).toBe(false);
});
it('classifies clear voice confirmations and leaves ambiguous utterances null', () => {
  for (const text of [
    'yes',
    'Yes!',
    'yeah',
    'yep',
    'sure',
    'allow',
    'approve',
    'confirm',
    'go ahead',
    'okay',
    'Yes, go ahead.',
    'go ahead please',
  ])
    eq(classifyVoiceConfirmation(text), 'approve');
  for (const text of [
    'no',
    'Nope.',
    'nah',
    'deny',
    'reject',
    'cancel',
    "don't",
    'do not',
    'stop',
    'never mind',
  ])
    eq(classifyVoiceConfirmation(text), 'deny');
  for (const text of [
    'maybe',
    'yes and open settings',
    "don't stop",
    'stop the music',
    'open settings',
    '',
  ])
    eq(classifyVoiceConfirmation(text), null);
});
it('re-listens after a phantom transcript without sending or pausing', async () => {
  const h = createHarness();
  await h.loop.toggleHandsFree();
  h.listens[0].callbacks.onFinal('Thank you.');
  expect([
    calls(h.sendInstruction),
    h.speaks.length,
    h.loop.getState(),
    calls(h.listenOnce),
  ]).toEqual([0, 0, LISTENING, 2]);
  eq(h.listens[0].stopped, true);
  h.listens[1].callbacks.onFinal('open settings');
  expect(h.sendInstruction).toHaveBeenCalledWith('open settings');
  eq(h.loop.getState(), THINKING);
});
it('bounds repeated phantom transcripts and resets the guard on a real transcript', async () => {
  const h = createHarness();
  await h.loop.toggleHandsFree();
  h.listens[0].callbacks.onFinal('thanks');
  h.listens[1].callbacks.onFinal('thanks');
  h.listens[2].callbacks.onFinal('thanks');
  expect([h.loop.getState(), calls(h.listenOnce), calls(h.sendInstruction)]).toEqual([
    PAUSED,
    3,
    0,
  ]);
  eq(h.loop.getSnapshot().error, 'No speech detected');
  const syncListen = vi.fn((callbacks) => {
    callbacks.onFinal('thank you');
    return () => {};
  });
  const syncLoop = createVoiceLoop({
    listenOnce: syncListen,
    speakText: vi.fn(),
    stopSpeaking: vi.fn(),
    sendInstruction: vi.fn(),
  });
  await syncLoop.toggleHandsFree();
  expect([syncLoop.getState(), calls(syncListen)]).toEqual([PAUSED, 3]);
  const h2 = createHarness();
  await h2.loop.toggleHandsFree();
  h2.listens[0].callbacks.onFinal('thanks');
  h2.listens[1].callbacks.onFinal('real instruction');
  expect(h2.sendInstruction).toHaveBeenCalledWith('real instruction');
  eq(h2.loop.getState(), THINKING);
});
it('routes stop commands to onStopCommand instead of sending a chat prompt', async () => {
  const onStopCommand = vi.fn();
  const h = createHarness({ onStopCommand });
  await h.loop.toggleHandsFree();
  h.listens[0].callbacks.onFinal('stop');
  expect([
    calls(onStopCommand),
    calls(h.sendInstruction),
    h.loop.getState(),
    calls(h.listenOnce),
  ]).toEqual([1, 0, LISTENING, 2]);
  h.listens[1].callbacks.onFinal('stop the music');
  expect(h.sendInstruction).toHaveBeenCalledWith('stop the music');
  eq(h.loop.getState(), THINKING);
});
it('keeps listening when a stop callback fails and respects a stop that disables hands-free', async () => {
  const throwing = vi.fn(() => {
    throw new Error('stop hook failed');
  });
  const h = createHarness({ onStopCommand: throwing });
  await h.loop.toggleHandsFree();
  h.listens[0].callbacks.onFinal('cancel');
  expect([h.loop.getState(), calls(h.listenOnce), calls(h.sendInstruction)]).toEqual([
    LISTENING,
    2,
    0,
  ]);
  const rejecting = vi.fn(() => Promise.reject(new Error('stop failed')));
  const h2 = createHarness({ onStopCommand: rejecting });
  await h2.loop.toggleHandsFree();
  h2.listens[0].callbacks.onFinal('never mind');
  await Promise.resolve();
  expect([h2.loop.getState(), calls(h2.listenOnce)]).toEqual([LISTENING, 2]);
  let h3 = null;
  const stopLoop = vi.fn(() => h3.loop.stop());
  h3 = createHarness({ onStopCommand: stopLoop });
  await h3.loop.toggleHandsFree();
  h3.listens[0].callbacks.onFinal('stop');
  expect([h3.loop.getState(), calls(h3.listenOnce), calls(h3.sendInstruction)]).toEqual([
    IDLE,
    1,
    0,
  ]);
});
it('handles approve and deny voice confirmations through the optional hook before sending', async () => {
  const handleConfirmation = vi.fn(() => true);
  const h = createHarness({ handleConfirmation });
  await h.loop.toggleHandsFree();
  h.listens[0].callbacks.onFinal('Yes.');
  expect(handleConfirmation).toHaveBeenCalledWith('approve');
  expect([calls(h.sendInstruction), h.loop.getState(), calls(h.listenOnce)]).toEqual([
    0,
    LISTENING,
    2,
  ]);
  h.listens[1].callbacks.onFinal('nope');
  expect(handleConfirmation).toHaveBeenLastCalledWith('deny');
  expect([calls(h.sendInstruction), h.loop.getState(), calls(h.listenOnce)]).toEqual([
    0,
    LISTENING,
    3,
  ]);
  handleConfirmation.mockReturnValue(false);
  h.listens[2].callbacks.onFinal('yes');
  expect(h.sendInstruction).toHaveBeenCalledWith('yes');
  eq(h.loop.getState(), THINKING);
});
it('falls through to the model when confirmation handling throws or is absent', async () => {
  const throwing = vi.fn(() => {
    throw new Error('confirmation failed');
  });
  const h = createHarness({ handleConfirmation: throwing });
  await h.loop.toggleHandsFree();
  h.listens[0].callbacks.onFinal('approve');
  expect(throwing).toHaveBeenCalledWith('approve');
  expect(h.sendInstruction).toHaveBeenCalledWith('approve');
  eq(h.loop.getState(), THINKING);
  const plain = createHarness();
  await plain.loop.toggleHandsFree();
  plain.listens[0].callbacks.onFinal('no');
  expect(plain.sendInstruction).toHaveBeenCalledWith('no');
});
it('does not route ambiguous or stop-phrase utterances through confirmation', async () => {
  const handleConfirmation = vi.fn(() => true);
  const onStopCommand = vi.fn();
  const h = createHarness({ handleConfirmation, onStopCommand });
  await h.loop.toggleHandsFree();
  h.listens[0].callbacks.onFinal('stop the music');
  expect(handleConfirmation).not.toHaveBeenCalled();
  expect(onStopCommand).not.toHaveBeenCalled();
  expect(h.sendInstruction).toHaveBeenCalledWith('stop the music');
});
it('treats an unambiguous stop command as a stop even when a confirmation hook exists', async () => {
  const handleConfirmation = vi.fn(() => true);
  const onStopCommand = vi.fn();
  const h = createHarness({ handleConfirmation, onStopCommand });
  await h.loop.toggleHandsFree();
  h.listens[0].callbacks.onFinal('stop');
  expect(onStopCommand).toHaveBeenCalledTimes(1);
  expect(handleConfirmation).not.toHaveBeenCalled();
  expect([calls(h.sendInstruction), h.loop.getState()]).toEqual([0, LISTENING]);
});
