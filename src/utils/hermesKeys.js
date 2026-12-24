/** @fileoverview Background-owned Hermes credential validation and cleanup.
 * @module hermesKeys */
export const HERMES_API_KEYS_KEY = 'hermesApiKeys';
export const HERMES_SESSIONS_KEY = 'hermesSessions';
export const HERMES_SESSION_KEYS_KEY = 'hermesSessionKeys';
const HERMES_KEY_MIN_LENGTH = 8;
const HERMES_KEY_MAX_LENGTH = 512;
function hasControlCharacter(value) {
  return [...value].some((character) => {
    const code = character.charCodeAt(0);
    return code < 0x20 || code === 0x7f;
  });
}
export function validateHermesKey(value) {
  if (typeof value !== 'string')
    return { ok: false, error: 'The Hermes API key must be a string.' };
  const key = value.trim();
  if (!key) return { ok: false, error: 'The Hermes API key cannot be empty.' };
  if (key.length < HERMES_KEY_MIN_LENGTH) {
    return {
      ok: false,
      error: `The Hermes API key must be at least ${HERMES_KEY_MIN_LENGTH} characters.`,
    };
  }
  if (key.length > HERMES_KEY_MAX_LENGTH) {
    return {
      ok: false,
      error: `The Hermes API key cannot exceed ${HERMES_KEY_MAX_LENGTH} characters.`,
    };
  }
  if (hasControlCharacter(key) || /\s/.test(key)) {
    return {
      ok: false,
      error: 'The Hermes API key cannot contain spaces or control characters.',
    };
  }
  return { ok: true, value: key };
}
async function removeStoredKey(chrome, storageKey, profileId) {
  const result = await chrome.storage.local.get(storageKey);
  const map = { ...(result?.[storageKey] || {}) };
  if (!(profileId in map)) return;
  delete map[profileId];
  await chrome.storage.local.set({ [storageKey]: map });
}
export async function removeProfileHermesState(profileId, chrome) {
  await removeStoredKey(chrome, HERMES_API_KEYS_KEY, profileId);
  await removeStoredKey(chrome, HERMES_SESSIONS_KEY, profileId);
  await removeStoredKey(chrome, HERMES_SESSION_KEYS_KEY, profileId);
}
