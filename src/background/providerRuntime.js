/** @fileoverview Background-owned provider runtime, credential storage, and stored-profile helpers. @module providerRuntime */
import { createKeyedOperationLock } from '../utils/keyedOperationLock.js';
import { createCodexAuthManager } from '../utils/codexAuth.js';
import { randomId } from '../utils/ids.js';
import {
  HERMES_API_KEYS_KEY,
  HERMES_SESSIONS_KEY,
  HERMES_SESSION_KEYS_KEY,
} from '../utils/hermesKeys.js';
import { getHermesEndpoint, resolvePreferredProfile } from '../utils/profileRouting.js';
import { normalizeProfileRecord } from '../utils/validation.js';
import { readStorageMap, updateStorageMap, writeStorageMap } from './messageUtils.js';
export async function getHermesCredential(profileId) {
  return (await readStorageMap(chrome.storage.local, HERMES_API_KEYS_KEY))[profileId] || '';
}
export const setHermesCredential = (profileId, value) =>
  updateStorageMap(chrome.storage.local, HERMES_API_KEYS_KEY, (keys) => (keys[profileId] = value));
export const removeHermesCredential = (profileId) =>
  updateStorageMap(chrome.storage.local, HERMES_API_KEYS_KEY, (keys) => delete keys[profileId]);
export function createProviderRuntime({ HermesTransport }) {
  const hermesSessionResetLock = createKeyedOperationLock();
  const hermesSessionKeyLock = createKeyedOperationLock();
  const sessionStore = {
    get: async (id) => (await readStorageMap(chrome.storage.local, HERMES_SESSIONS_KEY))[id] || '',
    set: (id, record) =>
      updateStorageMap(chrome.storage.local, HERMES_SESSIONS_KEY, (map) => {
        map[id] = record;
      }),
    delete: (id) =>
      updateStorageMap(chrome.storage.local, HERMES_SESSIONS_KEY, (map) => {
        delete map[id];
      }),
  };
  const getHermesSessionKey = (profileId) =>
    hermesSessionKeyLock.run(profileId, async () => {
      const keys = await readStorageMap(chrome.storage.local, HERMES_SESSION_KEYS_KEY);
      if (keys[profileId]) return keys[profileId];
      keys[profileId] = `prompt-paul-${randomId()}`.slice(0, 256);
      await writeStorageMap(chrome.storage.local, HERMES_SESSION_KEYS_KEY, keys);
      return keys[profileId];
    });
  const hermesTransport = new HermesTransport({
    credentialProvider: getHermesCredential,
    sessionKeyProvider: getHermesSessionKey,
    sessionStore,
  });
  return { codexAuthManager: createCodexAuthManager(), hermesSessionResetLock, hermesTransport };
}
export function readStoredProfiles(result, { profileId = '', fallbackToFirst = false } = {}) {
  const profiles = Array.isArray(result?.profiles) ? result.profiles : [];
  const requestedId = typeof profileId === 'string' ? profileId.trim() : '';
  const selectedProfile = profiles.find(
    (entry) => entry.id === (result?.lastSelectedProfileId || 'default')
  );
  const defaultProfile =
    profiles.find((entry) => entry.id === 'default') || (fallbackToFirst ? profiles[0] : null);
  const profile = requestedId
    ? profiles.find((entry) => entry.id === requestedId)
    : resolvePreferredProfile({ selectedProfile, defaultProfile });
  return { profiles, selectedProfile, defaultProfile, profile };
}
export async function loadStoredProfiles(storage, options) {
  return readStoredProfiles(await storage.get(['profiles', 'lastSelectedProfileId']), options);
}
export async function validateConfig() {
  const { selectedProfile, defaultProfile, profile } = await loadStoredProfiles(
    chrome.storage.local
  );
  if (profile) return profile;
  throw new Error(
    !selectedProfile && !defaultProfile
      ? 'No valid profiles found. Please create a profile in the options page.'
      : 'Configuration is incomplete. Please set API endpoint, API key, and model name in the options page.'
  );
}
const RUN_STORAGE_KEYS = ['profiles', 'promptPaulTools'];
let runStorageCache = null;
let runStorageVersion = 0;
function invalidateRunStorageCache() {
  runStorageCache = null;
  runStorageVersion += 1;
}
if (typeof chrome !== 'undefined' && chrome.storage?.onChanged?.addListener)
  chrome.storage.onChanged.addListener((changes, area) => {
    if (
      area === 'local' &&
      (changes.profiles || changes.lastSelectedProfileId || changes.promptPaulTools)
    )
      invalidateRunStorageCache();
  });
async function loadRunStorageSnapshot() {
  if (runStorageCache) return runStorageCache;
  const version = runStorageVersion;
  const snapshot = (await chrome.storage.local.get(RUN_STORAGE_KEYS)) || {};
  if (version === runStorageVersion) runStorageCache = snapshot;
  return snapshot;
}
const cloneTools = (tools) =>
  tools.map((tool) =>
    tool && typeof tool === 'object' && !Array.isArray(tool)
      ? typeof structuredClone === 'function'
        ? structuredClone(tool)
        : JSON.parse(JSON.stringify(tool))
      : tool
  );
export async function resolveStoredRunConfig(config) {
  const profileId = typeof config?.profileId === 'string' ? config.profileId.trim() : '';
  if (!profileId) {
    if (config?.pageActions && !config.provider) return config;
    throw new Error('A saved connection profile is required.');
  }
  const result = await loadRunStorageSnapshot();
  const profile = (result.profiles || []).find((entry) => entry.id === profileId);
  if (!profile) throw new Error('The selected connection profile was not found.');
  const normalized = normalizeProfileRecord(profile);
  if (!normalized.valid) throw new Error(normalized.error);
  const stored = normalized.value;
  const provider = stored.provider;
  const isApi = provider === 'api';
  return {
    ...config,
    provider,
    profileId: stored.id,
    modelName: stored.modelName,
    llmEndpoint: isApi ? stored.llmEndpoint : '',
    apiKey: isApi ? stored.apiKey : '',
    reasoningLevel: stored.reasoningLevel || '',
    systemPrompt: stored.systemPrompt || '',
    tools: Array.isArray(result.promptPaulTools) ? cloneTools(result.promptPaulTools) : [],
    ...(provider === 'hermes'
      ? {
          hermesEndpoint: getHermesEndpoint(stored),
          hermesProfile: stored.hermesProfile || '',
          hermesRemoteConfirmed: stored.hermesRemoteConfirmed === true,
        }
      : {}),
  };
}
