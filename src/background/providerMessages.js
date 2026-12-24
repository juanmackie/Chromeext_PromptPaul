/** @fileoverview Runtime message handling for provider accounts, connections, and instruction improvement. @module providerMessages */
import { isProfileUsable, resolvePreferredProfile } from '../utils/profileRouting.js';
import { redactProviderErrorMessage as redact } from '../utils/runResilience.js';
import { actionDispatcher, extensionOnly, reply, respondAsync } from './messageUtils.js';
import { normalizeProfileRecord } from '../utils/validation.js';
import { readBoundedResponseText } from '../utils/streamSafety.js';
const profileIdOf = (request) => (typeof request.profileId === 'string' ? request.profileId : '');
const missingHermesProfile = (send) =>
  reply(send, { success: false, error: 'A Hermes profile is required.' });
const hostOf = (endpoint) => {
  try {
    return new URL(endpoint).hostname;
  } catch (_) {
    return '';
  }
};
const asyncAuthAction = (method, build) =>
  extensionOnly((request, sender, d) =>
    respondAsync(d.sendResponse, d.codexAuthManager[method](request.profileId), build)
  );
const withHermesProfile = (handler) =>
  extensionOnly((request, sender, d) => {
    const profileId = profileIdOf(request);
    return profileId ? handler(request, d, profileId) : missingHermesProfile(d.sendResponse);
  });
function handleVerifyProfileConnection(request, sender, d) {
  d.chrome.storage.local.get(['profiles', 'lastSelectedProfileId'], (result) => {
    const profiles = Array.isArray(result?.profiles) ? result.profiles : [];
    const requestedId = typeof request.profileId === 'string' ? request.profileId.trim() : '';
    const profile = requestedId
      ? profiles.find((entry) => entry.id === requestedId)
      : resolvePreferredProfile({
          selectedProfile: profiles.find(
            (entry) => entry.id === (result?.lastSelectedProfileId || 'default')
          ),
          defaultProfile: profiles.find((entry) => entry.id === 'default'),
        });
    if (!profile)
      return d.sendResponse({ success: false, error: 'Choose a saved connection profile first.' });
    const endpoint =
      profile.provider === 'hermes'
        ? d.getHermesEndpoint(profile)
        : String(profile.llmEndpoint || '').trim();
    const modelName = String(profile.modelName || '').slice(0, 120);
    const provider = ['api', 'codex', 'hermes'].includes(profile.provider)
      ? profile.provider
      : 'api';
    const base = { connected: true, provider, modelName, endpointHost: hostOf(endpoint) };
    const fail = (error) =>
      d.sendResponse({
        success: false,
        error: redact(error?.message || 'The connection check failed.').slice(0, 200),
      });
    if (provider === 'hermes') {
      if (!isProfileUsable(profile))
        return fail(new Error('Save the Hermes gateway endpoint before checking the connection.'));
      d.hermesTransport
        .checkConnection({ ...profile, hermesEndpoint: d.getHermesEndpoint(profile) })
        .then((check) =>
          d.sendResponse({
            success: true,
            result: {
              ...base,
              healthWarning: check?.healthWarning || null,
              clientToolsAvailable: d.supportsHermesClientTools(check?.capabilities),
            },
          })
        )
        .catch(fail);
      return;
    }
    if (!isProfileUsable(profile))
      return fail(
        new Error(
          provider === 'codex'
            ? 'Save a Codex profile and choose a model before checking the connection.'
            : 'Save a complete API profile (endpoint, key, and model) before checking.'
        )
      );
    const authPromise =
      provider === 'codex' ? d.codexAuthManager.getValidAuth(profile.id) : Promise.resolve(null);
    authPromise
      .then(async (auth) => {
        if (provider === 'codex' && !auth?.accessToken)
          throw new Error('Connect this Codex profile in Options before checking.');
        const models = await d.fetchAvailableModels({
          profile,
          auth,
          clientVersion: d.chrome.runtime?.getManifest?.()?.version || '0.0.0',
          timeoutMs: 12_000,
        });
        d.sendResponse({
          success: true,
          result: { ...base, modelCount: Array.isArray(models) ? Math.min(models.length, 200) : 0 },
        });
      })
      .catch(fail);
  });
  return true;
}
const handlers = {
  codexAuthStatus: asyncAuthAction('getAuthStatus', (status) => ({ success: true, status })),
  getAvailableModels: extensionOnly((request, sender, d) => {
    d.chrome.storage.local.get(['profiles'], (result) => {
      const profile = (result.profiles || []).find((entry) => entry.id === request.profileId);
      if (!profile)
        return d.sendResponse({ success: false, error: 'The selected profile was not found.' });
      const auth =
        profile.provider === 'codex'
          ? d.codexAuthManager.getValidAuth(profile.id)
          : Promise.resolve(null);
      auth
        .then((cred) =>
          d.fetchAvailableModels({
            profile,
            auth: cred,
            clientVersion: d.chrome.runtime.getManifest()?.version || '0.0.0',
          })
        )
        .then((models) => d.sendResponse({ success: true, models }))
        .catch((error) => d.sendResponse({ success: false, error: error.message }));
    });
    return true;
  }),
  codexLoginStart: asyncAuthAction('startLogin', (login) => ({ success: true, login })),
  codexLoginPoll: asyncAuthAction('pollLogin', (result) => ({ success: true, ...result })),
  codexLogout: asyncAuthAction('logout', () => ({ success: true })),
  verifyProfileConnection: extensionOnly(handleVerifyProfileConnection),
  testHermesConnection: extensionOnly((request, sender, d) => {
    d.chrome.storage.local
      .get(['profiles'])
      .then(async ({ profiles = [] }) => {
        const profile = profiles.find((entry) => entry.id === request.profileId);
        if (!profile || profile.provider !== 'hermes')
          throw new Error('Save the selected profile as Hermes before testing the connection.');
        const result = await d.hermesTransport.checkConnection({
          ...profile,
          hermesEndpoint: d.getHermesEndpoint(profile),
        });
        const capabilities = result?.capabilities;
        d.sendResponse({
          success: true,
          result: {
            healthy: true,
            healthWarning: result?.healthWarning || null,
            capabilityCount:
              capabilities && typeof capabilities === 'object'
                ? Object.keys(capabilities).length
                : 0,
            clientToolsAvailable: d.supportsHermesClientTools(capabilities),
          },
        });
      })
      .catch((error) => d.sendResponse({ success: false, error: error.message }));
    return true;
  }, 'Hermes connection tests must come from Prompt Paul.'),
  hermesKeyStatus: extensionOnly((request, sender, d) =>
    respondAsync(d.sendResponse, d.getHermesCredential(profileIdOf(request)), (key) => ({
      success: true,
      configured: Boolean(key),
    }))
  ),
  hermesKeySet: withHermesProfile((request, d, profileId) => {
    const validation = d.validateHermesKey(request.value);
    if (!validation.ok) return reply(d.sendResponse, { success: false, error: validation.error });
    return respondAsync(d.sendResponse, d.setHermesCredential(profileId, validation.value), () => ({
      success: true,
    }));
  }),
  hermesKeyRemove: withHermesProfile((request, d, profileId) =>
    respondAsync(d.sendResponse, d.removeHermesCredential(profileId), () => ({ success: true }))
  ),
  hermesProfileDeleted: withHermesProfile((request, d, profileId) =>
    respondAsync(d.sendResponse, d.removeProfileHermesState(profileId, d.chrome), () => ({
      success: true,
    }))
  ),
  endHermesConversation: extensionOnly((request, sender, d) => {
    const profileId = profileIdOf(request);
    if (!profileId) return missingHermesProfile(d.sendResponse);
    const resetPromise = d.hermesSessionResetLock.tryRun(profileId, async () => {
      const { profiles = [] } = await d.chrome.storage.local.get(['profiles']);
      const profile = profiles.find((entry) => entry.id === profileId);
      if (!profile || profile.provider !== 'hermes')
        throw new Error('The selected Hermes profile was not found.');
      const activeHermesRun = [...d.runOrchestrator.activeRuns.values()].some(
        (run) => run.config?.provider === 'hermes' && run.config?.profileId === profileId
      );
      if (activeHermesRun)
        throw new Error('Stop the active Hermes response before starting a new chat.');
      const sessionId = await d.hermesTransport.getStoredSession(profileId);
      if (sessionId)
        await d.hermesTransport.endSession(
          { ...profile, hermesEndpoint: d.getHermesEndpoint(profile) },
          sessionId
        );
      await d.hermesTransport.clearStoredSession(profileId);
      return { endedSession: Boolean(sessionId) };
    });
    if (!resetPromise)
      return reply(d.sendResponse, {
        success: false,
        error: 'A Hermes chat reset is already in progress.',
      });
    return respondAsync(d.sendResponse, resetPromise, (result) => ({ success: true, ...result }));
  }, 'Hermes chat resets must come from Prompt Paul.'),
};
export const providerActionHandlers = handlers;
export const handleProviderMessage = actionDispatcher(handlers);
const IMPROVE_INSTRUCTION_TIMEOUT_MS = 30_000;
const IMPROVE_INSTRUCTION_SYSTEM_PROMPT =
  'You are an expert prompt engineer. Improve the following prompt for a large language model to be clearer, more concise, and more effective. Only return the improved prompt text, nothing else.';
export async function improveInstructionForProfile(prompt) {
  if (typeof prompt !== 'string' || !prompt.trim())
    throw new Error('The instruction is empty; nothing to improve.');
  const result = await chrome.storage.local.get(['profiles', 'lastSelectedProfileId']);
  const storedProfile = (result.profiles || []).find(
    (entry) => entry.id === (result.lastSelectedProfileId || 'default')
  );
  if (!storedProfile) throw new Error('The selected connection profile was not found.');
  const normalizedProfile = normalizeProfileRecord(storedProfile);
  if (!normalizedProfile.valid) throw new Error(normalizedProfile.error);
  const profile = normalizedProfile.value;
  if (profile.provider === 'codex' || profile.provider === 'hermes') {
    const error = new Error(
      `Improve Instruction is not supported for ${profile.provider === 'hermes' ? 'Hermes' : 'Codex'} profiles yet. Switch to an API connection profile to use it.`
    );
    error.capability = 'unsupported';
    throw error;
  }
  if (!profile.llmEndpoint || !profile.apiKey || !profile.modelName)
    throw new Error('API configuration is incomplete. Please set it up in settings.');
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), IMPROVE_INSTRUCTION_TIMEOUT_MS);
  try {
    const response = await fetch(profile.llmEndpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${profile.apiKey}` },
      body: JSON.stringify({
        model: profile.modelName,
        messages: [
          { role: 'system', content: IMPROVE_INSTRUCTION_SYSTEM_PROMPT },
          { role: 'user', content: prompt },
        ],
        temperature: 0.7,
      }),
      signal: controller.signal,
    });
    clearTimeout(timeoutId);
    if (!response.ok) throw new Error(`API request failed with status ${response.status}.`);
    const bodyText = await readBoundedResponseText(response);
    let responseData;
    try {
      responseData = JSON.parse(bodyText);
    } catch (parseError) {
      throw new Error('Invalid response format from API: not valid JSON.', { cause: parseError });
    }
    const content = responseData?.choices?.[0]?.message?.content;
    if (typeof content !== 'string' || !content.trim())
      throw new Error('Invalid response format from API: Missing message content.');
    return content.trim();
  } catch (error) {
    clearTimeout(timeoutId);
    if (error.name === 'AbortError')
      throw new Error('The improve request timed out. Your instruction was left unchanged.', {
        cause: error,
      });
    if (error.capability === 'unsupported') throw error;
    if (error.message === 'Invalid response format from API: Missing message content.') throw error;
    throw new Error('The improve request failed. Your instruction was left unchanged.', {
      cause: error,
    });
  }
}
