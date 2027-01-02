/** @fileoverview Sync key allowlists, exclusions, and storage key helpers.
 * @module SyncPolicy */

export const SYNC_FORMAT_VERSION = 1;
export const SYNC_MANIFEST_KEY = 'ppSync.v1.manifest';
export const SYNC_ITEM_PREFIX = 'ppSync.v1.';
export const SYNC_DEVICE_KEY = 'ppSyncDevice';
export const SYNC_BASELINE_KEY = 'ppSyncBaseline';

export const SYNCABLE_KEYS = Object.freeze([
  'profiles',
  'lastSelectedProfileId',
  'instructions',
  'customSkills',
  'promptPaulTools',
  'exaSearchApiKey',
  'braveSearchApiKey',
  'hermesApiKeys',
  'voiceInputEnabled',
  'handsFreeVoiceEnabled',
  'webSearchEnabled',
  'searchProvider',
  'pageActionsTrustedMode',
  'pageActionsStrictMode',
  'pageActionsPreciseInput',
  'pageActionsMultiTabEnabled',
  'pageActionSitePolicies',
  'notchEnabled',
  'pinnedQuickActions',
  'memoryEntries',
  'memoryEnabled',
  'recentWorkEnabled',
]);

export const RECORD_LIST_KEYS = Object.freeze([
  'profiles',
  'instructions',
  'customSkills',
  'promptPaulTools',
  'memoryEntries',
]);

export const SET_MERGE_KEYS = Object.freeze(['pinnedQuickActions']);

export const EXCLUDED_LOCAL_KEYS = Object.freeze({
  analyticsConsent: 'Usage analytics consent is per browser profile and must be given locally.',
  analyticsActConsent:
    'Act outcome telemetry consent is per browser profile and must be given locally.',
  analyticsInstance: 'Device analytics identifier must stay on this device.',
  analyticsRotateAt: 'Device analytics rotation time follows the local analytics identifier.',
  voiceInputPermissionState: 'Browser microphone permission state is device-specific.',
  voiceInputPermissionLastChecked: 'Browser microphone permission timestamp is device-specific.',
  notchPosition: 'Notch position is tied to local screen geometry.',
  notchPlacement: 'Notch placement is tied to local screen geometry.',
  recentWorkEntries: 'Private local browsing and activity history stays on this device.',
  pageActionsEnabled: 'Host permission grant is managed per browser profile and device.',
  codexAuthByProfile: 'Device-bound rotating OAuth tokens must stay on this device.',
  codexPendingLoginByProfile: 'Pending device login handshakes must stay on this device.',
  hermesSessions: 'Device session pointers are local runtime state.',
  hermesSessionKeys: 'Device session pointers are local runtime state.',
  darkTheme: 'Theme preference is already synced by the existing theme sync.',
  themePreference: 'Theme preference is already synced by the existing theme sync.',
});

const SYNCABLE_KEY_SET = new Set(SYNCABLE_KEYS);

export function isSyncableKey(key) {
  return typeof key === 'string' && SYNCABLE_KEY_SET.has(key);
}

export function isSyncItemKey(key) {
  if (typeof key !== 'string') return false;
  if (key === SYNC_MANIFEST_KEY) return true;
  const prefix = `${SYNC_ITEM_PREFIX}c.`;
  if (!key.startsWith(prefix)) return false;
  const rest = key.slice(prefix.length);
  const separator = rest.lastIndexOf('.');
  if (separator <= 0 || separator === rest.length - 1) return false;
  const keyName = rest.slice(0, separator);
  const index = rest.slice(separator + 1);
  return isSyncableKey(keyName) && /^(?:0|[1-9]\d*)$/.test(index);
}
