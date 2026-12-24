/** @fileoverview Background-owned ChatGPT subscription authentication for Codex profiles.
 * @module codexAuth */
import { storageGet, storageSet } from './chromeStorageAccess.js';
export const CODEX_AUTH_STORAGE_KEY = 'codexAuthByProfile';
export const CODEX_PENDING_LOGIN_STORAGE_KEY = 'codexPendingLoginByProfile';
export const CODEX_AUTH_ISSUER = 'https://auth.openai.com';
export const CODEX_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';
export const CODEX_API_ENDPOINT = 'https://chatgpt.com/backend-api/codex/responses';
const AUTH_KEY = CODEX_AUTH_STORAGE_KEY;
const PENDING_KEY = CODEX_PENDING_LOGIN_STORAGE_KEY;
const ISSUER = CODEX_AUTH_ISSUER;
const CLIENT_ID = CODEX_CLIENT_ID;
const DEVICE_AUTH_MAX_AGE_MS = 15 * 60_000;
const RESPONSES_ENDPOINT = `${ISSUER}/oauth/token`;
export function parseJwtClaims(token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) return null;
  try {
    const normalized = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const binary = atob(normalized + '='.repeat((4 - (normalized.length % 4)) % 4));
    const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch (_) {
    return null;
  }
}
export function extractCodexAccountId(tokens) {
  for (const claims of [tokens?.id_token, tokens?.access_token]
    .map(parseJwtClaims)
    .filter(Boolean)) {
    const accountId =
      claims.chatgpt_account_id ||
      claims['https://api.openai.com/auth']?.chatgpt_account_id ||
      claims.organizations?.[0]?.id;
    if (accountId) return String(accountId);
  }
  return '';
}
function normalizeTokenResponse(tokens, previous = {}) {
  const expiresIn = Number(tokens?.expires_in);
  const claims = parseJwtClaims(tokens?.id_token) || parseJwtClaims(tokens?.access_token);
  const email = typeof claims?.email === 'string' ? claims.email : '';
  const planType = String(
    claims?.plan_type ||
      claims?.chatgpt_plan_type ||
      claims?.['https://api.openai.com/auth']?.plan_type ||
      ''
  );
  return {
    accessToken: String(tokens?.access_token || previous.accessToken || ''),
    refreshToken: String(tokens?.refresh_token || previous.refreshToken || ''),
    expiresAt: Number.isFinite(expiresIn)
      ? Date.now() + Math.max(expiresIn, 60) * 1000
      : Number(previous.expiresAt || 0),
    accountId: extractCodexAccountId(tokens) || String(previous.accountId || ''),
    email: email || String(previous.email || ''),
    planType: planType || String(previous.planType || ''),
  };
}
export function sanitizeCodexAuth(auth) {
  if (!auth?.accessToken) {
    return { connected: false, email: '', accountId: '', planType: '', expiresAt: 0 };
  }
  return {
    connected: true,
    email: auth.email || '',
    accountId: auth.accountId || '',
    planType: auth.planType || '',
    expiresAt: Number(auth.expiresAt || 0),
  };
}
async function postRequest(fetchImpl, url, options, failureLabel) {
  const response = await fetchImpl(url, { method: 'POST', ...options });
  if (!response.ok) {
    const error = new Error(`${failureLabel} with HTTP ${response.status}.`);
    error.status = response.status;
    throw error;
  }
  return response.json();
}
const postJson = (fetchImpl, url, body) =>
  postRequest(
    fetchImpl,
    url,
    { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
    'Codex authentication request failed'
  );
const postForm = (fetchImpl, fields, failureLabel) =>
  postRequest(
    fetchImpl,
    RESPONSES_ENDPOINT,
    {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(fields).toString(),
    },
    failureLabel
  );
async function refreshCodexToken(fetchImpl, auth) {
  const tokens = await postForm(
    fetchImpl,
    { grant_type: 'refresh_token', refresh_token: auth.refreshToken, client_id: CLIENT_ID },
    'Codex token refresh failed'
  );
  return normalizeTokenResponse(tokens, auth);
}
export function createCodexAuthManager({
  storage = chrome.storage.local,
  pendingStorage = chrome.storage.session || chrome.storage.local,
  fetchImpl = fetch,
  tabs = chrome.tabs,
} = {}) {
  const refreshPromises = new Map();
  const readAuthMap = async () => {
    const result = await storageGet(storage, [AUTH_KEY]);
    return result[AUTH_KEY] || {};
  };
  const writeAuthMap = async (authMap) => {
    await storageSet(storage, { [AUTH_KEY]: authMap });
  };
  const getStoredAuth = async (profileId) => (await readAuthMap())[profileId] || null;
  const readPendingMap = async () => {
    const result = await storageGet(pendingStorage, [PENDING_KEY]);
    return result[PENDING_KEY] || {};
  };
  const writePendingMap = async (value) => {
    await storageSet(pendingStorage, { [PENDING_KEY]: value });
  };
  async function getAuthStatus(profileId) {
    try {
      return sanitizeCodexAuth(await getValidAuth(profileId));
    } catch (_) {
      return sanitizeCodexAuth(null);
    }
  }
  async function getValidAuth(profileId) {
    const auth = await getStoredAuth(profileId);
    if (!auth?.accessToken || !auth.refreshToken) return null;
    if (Number(auth.expiresAt || 0) > Date.now() + 60_000) return auth;
    if (!refreshPromises.has(profileId)) {
      const refreshPromise = refreshCodexToken(fetchImpl, auth)
        .then(async (refreshed) => {
          const authMap = await readAuthMap();
          authMap[profileId] = refreshed;
          await writeAuthMap(authMap);
          return refreshed;
        })
        .finally(() => refreshPromises.delete(profileId));
      refreshPromises.set(profileId, refreshPromise);
    }
    return refreshPromises.get(profileId);
  }
  async function startLogin(profileId) {
    if (!profileId) throw new Error('A Codex profile is required for sign-in.');
    const device = await postJson(fetchImpl, `${ISSUER}/api/accounts/deviceauth/usercode`, {
      client_id: CLIENT_ID,
    });
    const pending = {
      profileId,
      deviceAuthId: String(device.device_auth_id || ''),
      userCode: String(device.user_code || device.usercode || ''),
      intervalSeconds: Math.max(Number.parseInt(device.interval, 10) || 5, 1),
      expiresAt: Date.now() + DEVICE_AUTH_MAX_AGE_MS,
    };
    if (!pending.deviceAuthId || !pending.userCode) {
      throw new Error('Codex did not return a valid device sign-in request.');
    }
    await writePendingMap({ [profileId]: pending });
    if (tabs?.create) {
      await new Promise((resolve) => tabs.create({ url: `${ISSUER}/codex/device` }, resolve));
    }
    return {
      verificationUrl: `${ISSUER}/codex/device`,
      userCode: pending.userCode,
      intervalSeconds: pending.intervalSeconds,
      expiresAt: pending.expiresAt,
    };
  }
  async function pollLogin(profileId) {
    const pending = (await readPendingMap())[profileId];
    if (!pending || pending.expiresAt <= Date.now()) {
      throw new Error('The Codex sign-in code expired. Start sign-in again.');
    }
    const response = await fetchImpl(`${ISSUER}/api/accounts/deviceauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ device_auth_id: pending.deviceAuthId, user_code: pending.userCode }),
    });
    if (response.status === 403 || response.status === 404) {
      return { pending: true, retryAfterMs: pending.intervalSeconds * 1000 };
    }
    if (!response.ok) {
      throw new Error(`Codex device sign-in failed with HTTP ${response.status}.`);
    }
    const code = await response.json();
    const tokens = normalizeTokenResponse(
      await postForm(
        fetchImpl,
        {
          grant_type: 'authorization_code',
          code: code.authorization_code,
          redirect_uri: `${ISSUER}/deviceauth/callback`,
          client_id: CLIENT_ID,
          code_verifier: code.code_verifier,
        },
        'Codex token exchange failed'
      )
    );
    if (!tokens.accessToken || !tokens.refreshToken) {
      throw new Error('Codex sign-in did not return usable credentials.');
    }
    const authMap = await readAuthMap();
    authMap[profileId] = tokens;
    await writeAuthMap(authMap);
    await writePendingMap({});
    return { pending: false, status: sanitizeCodexAuth(tokens) };
  }
  async function logout(profileId) {
    const authMap = await readAuthMap();
    delete authMap[profileId];
    await writeAuthMap(authMap);
    const pending = await readPendingMap();
    delete pending[profileId];
    await writePendingMap(pending);
  }
  return { getValidAuth, getAuthStatus, startLogin, pollLogin, logout };
}
