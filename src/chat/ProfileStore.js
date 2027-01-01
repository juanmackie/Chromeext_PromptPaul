/** @fileoverview Shared side-panel snapshot of stored profiles with coalesced reads and storage change updates. */
/** @module ProfileStore */
import { findProfile, resolvePreferredProfile } from '../utils/profileRouting.js';

const PROFILE_KEYS = ['profiles', 'lastSelectedProfileId'];
const EMPTY_PROFILES = Object.freeze([]);

function freezeProfiles(value) {
  if (!Array.isArray(value)) return EMPTY_PROFILES;
  return Object.freeze(
    value.map((profile) =>
      profile && typeof profile === 'object' ? Object.freeze({ ...profile }) : profile
    )
  );
}

function createSnapshot(profiles, lastSelectedProfileId) {
  return Object.freeze({ profiles, lastSelectedProfileId });
}

const EMPTY_SNAPSHOT = createSnapshot(EMPTY_PROFILES, undefined);

export function resolveSelectedProfile(snapshot) {
  const profiles = Array.isArray(snapshot?.profiles) ? snapshot.profiles : EMPTY_PROFILES;
  return findProfile(profiles, snapshot?.lastSelectedProfileId);
}

export function resolveUsableProfile(snapshot) {
  const profiles = Array.isArray(snapshot?.profiles) ? snapshot.profiles : EMPTY_PROFILES;
  return (
    resolvePreferredProfile({
      selectedProfile: findProfile(profiles, snapshot?.lastSelectedProfileId),
      defaultProfile: findProfile(profiles),
    }) || null
  );
}

export function createProfileStore({
  getStorage = () => (typeof chrome !== 'undefined' ? chrome.storage?.local : null),
  getOnChanged = () => (typeof chrome !== 'undefined' ? chrome.storage?.onChanged : null),
  getLastError = () => (typeof chrome !== 'undefined' ? chrome.runtime?.lastError : null),
} = {}) {
  const subscribers = new Set();
  let storage = null;
  let onChanged = null;
  let listener = null;
  let snapshot = EMPTY_SNAPSHOT;
  let loaded = false;
  let loadPromise = null;
  let generation = 0;
  let notifyAfterLoad = false;

  function notify() {
    if (subscribers.size === 0) return;
    const current = snapshot;
    for (const subscriber of [...subscribers]) {
      try {
        subscriber(current);
      } catch (_) {
        /* A subscriber failure must not break storage change propagation. */
      }
    }
  }

  function detachListener() {
    if (onChanged && listener && typeof onChanged.removeListener === 'function') {
      try {
        onChanged.removeListener(listener);
      } catch (_) {
        /* ignore */
      }
    }
    listener = null;
  }

  function handleStorageChanged(changes, area) {
    if (area !== 'local' || !changes) return;
    const profilesChanged = Boolean(changes.profiles);
    const selectionChanged = Boolean(changes.lastSelectedProfileId);
    if (!profilesChanged && !selectionChanged) return;
    generation += 1;
    if (loaded) {
      const nextProfiles = profilesChanged
        ? freezeProfiles(changes.profiles.newValue)
        : snapshot.profiles;
      const nextSelection = selectionChanged
        ? changes.lastSelectedProfileId.newValue
        : snapshot.lastSelectedProfileId;
      snapshot = createSnapshot(nextProfiles, nextSelection);
      notify();
      return;
    }
    if (profilesChanged && selectionChanged) {
      snapshot = createSnapshot(
        freezeProfiles(changes.profiles.newValue),
        changes.lastSelectedProfileId.newValue
      );
      loaded = true;
      notifyAfterLoad = false;
      notify();
      return;
    }
    notifyAfterLoad = true;
    void loadSnapshot().catch(() => {});
  }

  function ensureBinding() {
    const nextStorage = getStorage();
    if (nextStorage !== storage) {
      storage = nextStorage;
      snapshot = EMPTY_SNAPSHOT;
      loaded = false;
      generation += 1;
    }
    const nextOnChanged = getOnChanged();
    if (nextOnChanged !== onChanged) {
      detachListener();
      onChanged = nextOnChanged || null;
    }
    if (onChanged && !listener && typeof onChanged.addListener === 'function') {
      listener = handleStorageChanged;
      onChanged.addListener(listener);
    }
  }

  function readStorage() {
    const target = storage;
    if (!target || typeof target.get !== 'function') return Promise.resolve({});
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (result, error) => {
        if (settled) return;
        settled = true;
        if (error) reject(error);
        else resolve(result && typeof result === 'object' ? result : {});
      };
      try {
        target.get(PROFILE_KEYS, (result) => {
          const error = getLastError();
          finish(result, error);
        });
      } catch (error) {
        finish(null, error);
      }
    });
  }

  function loadSnapshot() {
    if (loaded) return Promise.resolve(snapshot);
    if (loadPromise) return loadPromise;
    let promise;
    promise = (async () => {
      try {
        while (!loaded) {
          ensureBinding();
          const requestGeneration = generation;
          const result = await readStorage();
          if (requestGeneration !== generation) continue;
          snapshot = createSnapshot(freezeProfiles(result.profiles), result.lastSelectedProfileId);
          loaded = true;
        }
        return snapshot;
      } finally {
        if (loadPromise === promise) loadPromise = null;
        if (notifyAfterLoad) {
          notifyAfterLoad = false;
          if (loaded) notify();
        }
      }
    })();
    loadPromise = promise;
    return promise;
  }

  function getSnapshot() {
    ensureBinding();
    return loadSnapshot();
  }

  function subscribe(subscriber) {
    if (typeof subscriber !== 'function') return () => {};
    ensureBinding();
    subscribers.add(subscriber);
    return () => {
      subscribers.delete(subscriber);
    };
  }

  return { getSnapshot, subscribe };
}

export const profileStore = createProfileStore();
