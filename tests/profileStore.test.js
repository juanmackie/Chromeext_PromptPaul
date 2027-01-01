import { describe, expect, it } from 'vitest';
import {
  createProfileStore,
  resolveSelectedProfile,
  resolveUsableProfile,
} from '../src/chat/ProfileStore.js';

const usableProfile = (id, modelName, overrides = {}) => ({
  id,
  provider: 'api',
  llmEndpoint: 'https://api.example.com/v1/chat/completions',
  apiKey: `key-${id}`,
  modelName,
  ...overrides,
});

function createFakeStorage({ data = {}, manual = false, lastError = null } = {}) {
  const state = {
    data: { ...data },
    gets: [],
    pending: [],
    listeners: new Set(),
    writes: 0,
    lastError,
  };
  const onChanged = {
    addListener(listener) {
      state.listeners.add(listener);
    },
    removeListener(listener) {
      state.listeners.delete(listener);
    },
  };
  const storage = {
    get(keys, callback) {
      state.gets.push([...keys]);
      if (manual) {
        state.pending.push({ keys, callback });
        return;
      }
      const result = {};
      for (const key of keys) {
        if (Object.prototype.hasOwnProperty.call(state.data, key)) result[key] = state.data[key];
      }
      callback(result);
    },
    set() {
      state.writes += 1;
    },
  };
  const store = createProfileStore({
    getStorage: () => storage,
    getOnChanged: () => onChanged,
    getLastError: () => state.lastError,
  });
  const emitChange = (changes, area = 'local') => {
    for (const listener of [...state.listeners]) listener(changes, area);
  };
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
  return { store, state, emitChange, flush };
}

describe('chat profile snapshot store', () => {
  it('coalesces concurrent startup reads into one storage get', async () => {
    const profiles = [
      usableProfile('default', 'default-model'),
      usableProfile('selected', 'selected-model'),
    ];
    const { store, state } = createFakeStorage({ manual: true });
    const first = store.getSnapshot();
    const second = store.getSnapshot();
    expect(state.gets).toHaveLength(1);
    expect(state.gets[0]).toEqual(['profiles', 'lastSelectedProfileId']);
    state.pending.shift().callback({ profiles, lastSelectedProfileId: 'selected' });
    const [one, two] = await Promise.all([first, second]);
    expect(one).toBe(two);
    expect(resolveUsableProfile(one)).toMatchObject({
      id: 'selected',
      modelName: 'selected-model',
    });
    expect(state.gets).toHaveLength(1);
    expect(Object.isFrozen(one)).toBe(true);
    expect(Object.isFrozen(one.profiles)).toBe(true);
    expect(Object.isFrozen(one.profiles[0])).toBe(true);
  });

  it('updates selection and profile edits from storage changes without rereading', async () => {
    const profiles = [
      usableProfile('default', 'default-model'),
      usableProfile('profile_1', 'first-model'),
      usableProfile('profile_2', 'second-model'),
    ];
    const { store, state, emitChange } = createFakeStorage({
      data: { profiles, lastSelectedProfileId: 'default' },
    });
    const snapshots = [];
    const unsubscribe = store.subscribe((snapshot) => snapshots.push(snapshot));
    const initial = await store.getSnapshot();
    expect(state.gets).toHaveLength(1);

    state.data.lastSelectedProfileId = 'profile_2';
    emitChange({ lastSelectedProfileId: { oldValue: 'default', newValue: 'profile_2' } });
    expect(state.gets).toHaveLength(1);
    expect(resolveUsableProfile(snapshots.at(-1))).toMatchObject({
      id: 'profile_2',
      modelName: 'second-model',
    });

    state.data.profiles = profiles.map((profile) =>
      profile.id === 'profile_2' ? { ...profile, modelName: 'edited-model' } : profile
    );
    emitChange({ profiles: { oldValue: profiles, newValue: state.data.profiles } });
    expect(state.gets).toHaveLength(1);
    expect(resolveUsableProfile(snapshots.at(-1))).toMatchObject({
      id: 'profile_2',
      modelName: 'edited-model',
    });
    expect(resolveUsableProfile(initial)).toMatchObject({ id: 'default' });

    const restored = [usableProfile('restored', 'restored-model')];
    const previousProfiles = state.data.profiles;
    state.data = { profiles: restored, lastSelectedProfileId: 'restored' };
    emitChange({
      profiles: { oldValue: previousProfiles, newValue: restored },
      lastSelectedProfileId: { oldValue: 'profile_2', newValue: 'restored' },
    });
    expect(state.gets).toHaveLength(1);
    expect(resolveUsableProfile(snapshots.at(-1))).toMatchObject({
      id: 'restored',
      modelName: 'restored-model',
    });
    unsubscribe();
  });

  it('clears profiles or selection when storage removes them', async () => {
    const profiles = [
      usableProfile('default', 'default-model'),
      usableProfile('profile_1', 'first-model'),
    ];
    const cleared = createFakeStorage({
      data: { profiles, lastSelectedProfileId: 'profile_1' },
    });
    await cleared.store.getSnapshot();
    cleared.emitChange({ profiles: { oldValue: profiles } });
    const noProfiles = await cleared.store.getSnapshot();
    expect(noProfiles.profiles).toEqual([]);
    expect(noProfiles.lastSelectedProfileId).toBe('profile_1');
    expect(resolveUsableProfile(noProfiles)).toBeNull();
    expect(cleared.state.gets).toHaveLength(1);

    const deselected = createFakeStorage({
      data: { profiles, lastSelectedProfileId: 'profile_1' },
    });
    await deselected.store.getSnapshot();
    deselected.emitChange({ lastSelectedProfileId: { oldValue: 'profile_1' } });
    const noSelection = await deselected.store.getSnapshot();
    expect(noSelection.profiles).toHaveLength(2);
    expect(noSelection.lastSelectedProfileId).toBeUndefined();
    expect(resolveUsableProfile(noSelection)).toMatchObject({
      id: 'default',
      modelName: 'default-model',
    });
    expect(deselected.state.gets).toHaveLength(1);

    const removedBoth = createFakeStorage({
      data: { profiles, lastSelectedProfileId: 'profile_1' },
    });
    await removedBoth.store.getSnapshot();
    removedBoth.emitChange({
      profiles: { oldValue: profiles },
      lastSelectedProfileId: { oldValue: 'profile_1' },
    });
    const empty = await removedBoth.store.getSnapshot();
    expect(empty).toMatchObject({ profiles: [], lastSelectedProfileId: undefined });
    expect(removedBoth.state.gets).toHaveLength(1);
  });

  it('discards an in-flight read invalidated by a storage change before it resolves', async () => {
    const { store, state, emitChange, flush } = createFakeStorage({ manual: true });
    const notifications = [];
    const unsubscribe = store.subscribe((snapshot) => notifications.push(snapshot));
    const pendingSnapshot = store.getSnapshot();
    expect(state.pending).toHaveLength(1);

    emitChange({ lastSelectedProfileId: { oldValue: 'default', newValue: 'profile_2' } });
    expect(notifications).toHaveLength(0);
    state.pending.shift().callback({
      profiles: [usableProfile('default', 'stale-model')],
      lastSelectedProfileId: 'default',
    });
    await flush();
    expect(state.gets).toHaveLength(2);
    expect(notifications).toHaveLength(0);

    const freshProfiles = [
      usableProfile('default', 'default-model'),
      usableProfile('profile_2', 'fresh-model'),
    ];
    state.pending.shift().callback({
      profiles: freshProfiles,
      lastSelectedProfileId: 'profile_2',
    });
    const snapshot = await pendingSnapshot;
    expect(state.gets).toHaveLength(2);
    expect(resolveUsableProfile(snapshot)).toMatchObject({
      id: 'profile_2',
      modelName: 'fresh-model',
    });
    expect(notifications).toHaveLength(1);
    expect(resolveUsableProfile(notifications[0])).toMatchObject({ modelName: 'fresh-model' });
    unsubscribe();
  });

  it('applies a complete change during an initial read and ignores the stale result', async () => {
    const { store, state, emitChange, flush } = createFakeStorage({ manual: true });
    const pendingSnapshot = store.getSnapshot();
    const notifications = [];
    store.subscribe((snapshot) => notifications.push(snapshot));
    const restored = [usableProfile('restored', 'restored-model')];
    state.data = { profiles: restored, lastSelectedProfileId: 'restored' };
    emitChange({
      profiles: { oldValue: null, newValue: restored },
      lastSelectedProfileId: { oldValue: null, newValue: 'restored' },
    });
    expect(notifications).toHaveLength(1);
    expect(resolveUsableProfile(notifications[0])).toMatchObject({ id: 'restored' });
    state.pending.shift().callback({
      profiles: [usableProfile('stale', 'stale-model')],
      lastSelectedProfileId: 'stale',
    });
    await flush();
    const snapshot = await pendingSnapshot;
    expect(state.gets).toHaveLength(1);
    expect(resolveUsableProfile(snapshot)).toMatchObject({
      id: 'restored',
      modelName: 'restored-model',
    });
    expect(notifications).toHaveLength(1);
  });

  it('falls back safely for missing or corrupt profile storage', async () => {
    const missing = createFakeStorage({ data: {} });
    const missingSnapshot = await missing.store.getSnapshot();
    expect(missingSnapshot).toMatchObject({ profiles: [], lastSelectedProfileId: undefined });
    expect(resolveSelectedProfile(missingSnapshot)).toBeNull();
    expect(resolveUsableProfile(missingSnapshot)).toBeNull();
    expect(missing.state.gets).toHaveLength(1);

    const corrupt = createFakeStorage({
      data: { profiles: 'not-an-array', lastSelectedProfileId: 42 },
    });
    const corruptSnapshot = await corrupt.store.getSnapshot();
    expect(corruptSnapshot.profiles).toEqual([]);
    expect(resolveUsableProfile(corruptSnapshot)).toBeNull();
    corrupt.emitChange({ profiles: { oldValue: 'not-an-array', newValue: { bad: true } } });
    expect((await corrupt.store.getSnapshot()).profiles).toEqual([]);

    const corruptEntries = createFakeStorage({
      data: {
        profiles: [null, { id: 'broken', provider: 'api', modelName: 'broken-model' }],
        lastSelectedProfileId: 'broken',
      },
    });
    const entriesSnapshot = await corruptEntries.store.getSnapshot();
    expect(entriesSnapshot.profiles).toHaveLength(2);
    expect(resolveUsableProfile(entriesSnapshot)).toBeNull();

    const unavailable = createProfileStore({
      getStorage: () => null,
      getOnChanged: () => null,
    });
    expect(await unavailable.getSnapshot()).toMatchObject({
      profiles: [],
      lastSelectedProfileId: undefined,
    });
  });

  it('recovers from a failed storage read on the next snapshot request', async () => {
    const profiles = [usableProfile('default', 'default-model')];
    const { store, state } = createFakeStorage({
      data: { profiles },
      lastError: { message: 'fail' },
    });
    const notifications = [];
    store.subscribe((snapshot) => notifications.push(snapshot));
    await expect(store.getSnapshot()).rejects.toMatchObject({ message: 'fail' });
    expect(notifications).toHaveLength(0);
    expect(state.gets).toHaveLength(1);
    state.lastError = null;
    const snapshot = await store.getSnapshot();
    expect(state.gets).toHaveLength(2);
    expect(resolveUsableProfile(snapshot)).toMatchObject({
      id: 'default',
      modelName: 'default-model',
    });
  });

  it('reads only the profile keys and never writes storage', async () => {
    const { store, state, emitChange } = createFakeStorage({
      data: {
        profiles: [usableProfile('default', 'default-model', { apiKey: 'secret-key' })],
        lastSelectedProfileId: 'default',
      },
    });
    await store.getSnapshot();
    emitChange({
      profiles: {
        oldValue: state.data.profiles,
        newValue: [usableProfile('default', 'edited-model', { apiKey: 'secret-key' })],
      },
    });
    expect(state.gets).toEqual([['profiles', 'lastSelectedProfileId']]);
    expect(state.writes).toBe(0);
    expect(Object.keys(await store.getSnapshot()).sort()).toEqual([
      'lastSelectedProfileId',
      'profiles',
    ]);
  });

  it('resolves the raw selected profile separately from the preferred usable one', () => {
    const profiles = [
      usableProfile('default', 'default-model'),
      { id: 'broken', provider: 'api', modelName: 'broken-model' },
      usableProfile('selected', 'selected-model'),
    ];
    expect(resolveSelectedProfile({ profiles, lastSelectedProfileId: 'broken' })).toMatchObject({
      id: 'broken',
    });
    expect(resolveUsableProfile({ profiles, lastSelectedProfileId: 'broken' })).toMatchObject({
      id: 'default',
    });
    expect(resolveUsableProfile({ profiles, lastSelectedProfileId: 'selected' })).toMatchObject({
      id: 'selected',
    });
  });
});
