import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createMenuController } from '../src/background/contextMenus.js';
const MODALITY_CONTEXTS = ['selection', 'image', 'video', 'audio'];
const BASE_MENU_COUNT = 14;
function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
function createHarness({ instructions = [], onGet = null, onRemoveAll = null } = {}) {
  const state = {
    instructions,
    creates: [],
    generations: [],
    removeAllCalls: 0,
    storageGets: 0,
    onGet,
    onRemoveAll,
  };
  globalThis.chrome = {
    storage: {
      local: {
        get: vi.fn(async () => {
          state.storageGets += 1;
          const snapshot = { instructions: JSON.parse(JSON.stringify(state.instructions)) };
          if (state.onGet) {
            const hook = state.onGet;
            state.onGet = null;
            return hook(snapshot);
          }
          return snapshot;
        }),
      },
    },
    contextMenus: {
      create: vi.fn((config, callback) => {
        state.creates.push(config);
        state.generations.at(-1)?.push(config);
        callback?.();
      }),
      removeAll: vi.fn((callback) => {
        state.removeAllCalls += 1;
        state.generations.push([]);
        if (state.onRemoveAll) {
          const hook = state.onRemoveAll;
          state.onRemoveAll = null;
          hook(() => callback?.());
          return;
        }
        callback?.();
      }),
      onClicked: { addListener() {} },
    },
    runtime: { lastError: null, getURL: (path) => `chrome-extension://test/${path}` },
  };
  const controller = createMenuController({ executeTabContentExtraction: vi.fn() });
  return { state, controller };
}
let logSpy;
let errorSpy;
let warnSpy;
let previousChrome;
beforeEach(() => {
  previousChrome = globalThis.chrome;
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  logSpy.mockRestore();
  errorSpy.mockRestore();
  warnSpy.mockRestore();
  if (previousChrome === undefined) delete globalThis.chrome;
  else globalThis.chrome = previousChrome;
});
it('coalesces a burst of rebuild requests into one rebuild and one trailing rebuild', async () => {
  const instructions = Array.from({ length: 12 }, (_, index) => ({
    id: `i${index}`,
    name: `Instruction ${index}`,
  }));
  const { state, controller } = createHarness({ instructions });
  const pending = Array.from({ length: 20 }, () =>
    controller.queueMenuRebuild('instructions-changed')
  );
  await Promise.all(pending);
  expect(state.removeAllCalls).toBe(2);
  expect(state.storageGets).toBe(2);
  expect(state.creates).toHaveLength(2 * (BASE_MENU_COUNT + instructions.length));
  expect(state.generations.map((menus) => menus.length)).toEqual([26, 26]);
  expect(state.generations[0].map(({ id }) => id)).toEqual(
    state.generations[1].map(({ id }) => id)
  );
  expect(logSpy.mock.calls.map(([message]) => message)).toEqual([
    'Menu rebuilt: instructions-changed',
    'Menu rebuilt: instructions-changed',
  ]);
});
it('builds the menu once with preserved ids, contexts, parents, and duplicate skipping', async () => {
  const { state, controller } = createHarness({
    instructions: [
      { id: 'alpha', name: 'Alpha' },
      { id: 'alpha', name: 'Duplicate Alpha' },
      { id: 'beta', name: 'Beta' },
    ],
  });
  await controller.queueMenuRebuild('onInstalled');
  expect(state.removeAllCalls).toBe(1);
  expect(state.storageGets).toBe(1);
  const menus = state.generations[0];
  expect(menus.map(({ id }) => id)).toEqual([
    'oneoff_instruction',
    'start_chat',
    'prompt_paul',
    'summarize',
    'analyze',
    'explain',
    'polish',
    'shorten',
    'formal',
    'casual',
    'proofread',
    'customInstructions',
    'custom_alpha',
    'custom_beta',
    'separator',
    'manageInstructions',
  ]);
  for (const item of menus) expect(item.contexts).toEqual(MODALITY_CONTEXTS);
  expect(menus.find(({ id }) => id === 'prompt_paul')).toEqual({
    id: 'prompt_paul',
    title: 'Query Prompt Paul',
    contexts: MODALITY_CONTEXTS,
  });
  expect(menus.find(({ id }) => id === 'summarize')).toMatchObject({
    parentId: 'prompt_paul',
  });
  expect(menus.find(({ id }) => id === 'proofread')).toMatchObject({ title: 'Proof Read' });
  expect(menus.find(({ id }) => id === 'custom_alpha')).toMatchObject({
    title: 'Alpha',
    parentId: 'customInstructions',
  });
  expect(menus.find(({ id }) => id === 'separator')).toMatchObject({ type: 'separator' });
  expect(warnSpy).toHaveBeenCalledWith('Skipping duplicate instruction ID: custom_alpha');
});
it('applies the latest stored instructions in the trailing rebuild and resolves in-flight callers after it', async () => {
  const removeAllGate = createDeferred();
  const removeAllReached = createDeferred();
  const { state, controller } = createHarness({
    instructions: [{ id: 'old', name: 'Old' }],
    onRemoveAll: (release) => {
      removeAllReached.resolve();
      removeAllGate.promise.then(release);
    },
  });
  const first = controller.queueMenuRebuild('instructions-changed');
  await removeAllReached.promise;
  state.instructions = [{ id: 'new', name: 'New' }];
  const second = controller.queueMenuRebuild('instructions-changed');
  const third = controller.queueMenuRebuild('instructions-changed');
  removeAllGate.resolve();
  await second;
  expect(state.removeAllCalls).toBe(2);
  expect(state.storageGets).toBe(2);
  await Promise.all([first, third]);
  expect(state.generations[0].map(({ id }) => id)).toContain('custom_old');
  expect(state.generations[0].map(({ id }) => id)).not.toContain('custom_new');
  const trailing = state.generations[1];
  expect(trailing.map(({ id }) => id)).toContain('custom_new');
  expect(trailing.map(({ id }) => id)).not.toContain('custom_old');
  expect(trailing.find(({ id }) => id === 'custom_new')).toMatchObject({ title: 'New' });
  await controller.queueMenuRebuild('onStartup');
  expect(state.removeAllCalls).toBe(3);
});
it('runs the trailing rebuild after an in-flight failure without losing the request', async () => {
  const getGate = createDeferred();
  const getReached = createDeferred();
  const { state, controller } = createHarness({
    instructions: [{ id: 'old', name: 'Old' }],
    onGet: () => {
      getReached.resolve();
      return getGate.promise;
    },
  });
  const first = controller.queueMenuRebuild('onInstalled');
  await getReached.promise;
  state.instructions = [{ id: 'latest', name: 'Latest' }];
  const second = controller.queueMenuRebuild('instructions-changed');
  getGate.reject(new Error('storage unavailable'));
  await Promise.all([first, second]);
  expect(state.removeAllCalls).toBe(1);
  expect(state.generations[0].map(({ id }) => id)).toContain('custom_latest');
  expect(errorSpy).toHaveBeenCalledWith('Menu rebuild failed (onInstalled):', expect.any(Error));
  expect(logSpy).toHaveBeenCalledWith('Menu rebuilt: instructions-changed');
});
it('retries after a failed rebuild when the next request arrives', async () => {
  const { state, controller } = createHarness({
    instructions: [{ id: 'kept', name: 'Kept' }],
    onGet: () => {
      throw new Error('storage read failed');
    },
  });
  await expect(controller.queueMenuRebuild('onStartup')).resolves.toBeUndefined();
  expect(state.removeAllCalls).toBe(0);
  expect(state.creates).toHaveLength(0);
  expect(errorSpy).toHaveBeenCalledWith('Menu rebuild failed (onStartup):', expect.any(Error));
  await controller.queueMenuRebuild('instructions-changed');
  expect(state.removeAllCalls).toBe(1);
  expect(state.generations[0].map(({ id }) => id)).toContain('custom_kept');
  expect(logSpy).toHaveBeenCalledWith('Menu rebuilt: instructions-changed');
});
it('rebuilds separately for install and startup requests', async () => {
  const { state, controller } = createHarness();
  await controller.queueMenuRebuild('onInstalled');
  await controller.queueMenuRebuild('onStartup');
  expect(state.removeAllCalls).toBe(2);
  expect(state.storageGets).toBe(2);
  expect(logSpy.mock.calls.map(([message]) => message)).toEqual([
    'Menu rebuilt: onInstalled',
    'Menu rebuilt: onStartup',
  ]);
});
