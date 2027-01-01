/** @fileoverview Chat API configuration, tools, skills, and orchestrator run lifecycle helpers. */
/** @module ChatAPI */
import { loadingManager } from '../../loadingManager.js';
import {
  findProfile,
  modelSupportsVision,
  resolvePreferredProfile,
  isProfileUsable,
} from '../utils/profileRouting.js';
import { normalizeToolDefinition } from '../utils/validation.js';
import { buildHermesTurn } from '../utils/hermesContext.js';
import { setActiveRun } from './ChatRunRecovery.js';
import { localStoreGet } from './ChatDom.js';
const sendRuntime = (message) => chrome.runtime.sendMessage(message);
export async function selectOptimalProfile(profiles, selectedProfileId, mediaData) {
  const needsVision = mediaData && (mediaData.type === 'image' || mediaData.type === 'video');
  const currentProfile = findProfile(profiles, selectedProfileId) || findProfile(profiles);
  if (
    !needsVision ||
    currentProfile?.provider === 'hermes' ||
    (currentProfile && modelSupportsVision(currentProfile.modelName, currentProfile))
  )
    return { config: currentProfile, rerouted: false };
  if (!profiles.length || !currentProfile) return { config: currentProfile, rerouted: false };
  const visionProfile = profiles.find(
    (p) => isProfileUsable(p) && modelSupportsVision(p.modelName, p)
  );
  if (visionProfile) return { config: visionProfile, rerouted: true };
  return { config: currentProfile, rerouted: false };
}
const CACHE_TTL_MS = 30000;
let configCache = null;
let configCacheTimestamp = 0;
let configCacheVersion = 0;
let toolsCache = null;
let toolsCacheTimestamp = 0;
let toolsCacheVersion = 0;
let skillsCache = null;
let skillsCacheTimestamp = 0;
let skillsCacheVersion = 0;
let skillsCacheHoldUntil = 0;
const SKILLS_CACHE_CHANGE_HOLD_MS = 500;
const runOwnerTokens = new Map();
// Owner tokens are secrets kept only in memory. Bound the map so a missed terminal
// event cannot grow the panel; evicted runs recover their token via refreshRunOwnerToken.
const MAX_RUN_OWNER_TOKENS = 128;
const rememberRunOwnerToken = (runId, ownerToken) => {
  const key = String(runId);
  runOwnerTokens.delete(key);
  runOwnerTokens.set(key, ownerToken);
  while (runOwnerTokens.size > MAX_RUN_OWNER_TOKENS) {
    const oldestRunId = runOwnerTokens.keys().next().value;
    if (oldestRunId === undefined) break;
    runOwnerTokens.delete(oldestRunId);
  }
};
function invalidateConfigCache() {
  configCache = null;
  configCacheTimestamp = 0;
  configCacheVersion += 1;
}
function invalidateToolsCache() {
  toolsCache = null;
  toolsCacheTimestamp = 0;
  toolsCacheVersion += 1;
}
function invalidateSkillsCache() {
  skillsCache = null;
  skillsCacheTimestamp = 0;
  skillsCacheVersion += 1;
  skillsCacheHoldUntil = Date.now() + SKILLS_CACHE_CHANGE_HOLD_MS;
}
if (typeof chrome !== 'undefined' && chrome.storage)
  chrome.storage.onChanged?.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes.profiles || changes.lastSelectedProfileId) invalidateConfigCache();
    if (changes.promptPaulTools) invalidateToolsCache();
    if (changes.customSkills) invalidateSkillsCache();
  });
const cloneValue = (value) =>
  typeof structuredClone === 'function'
    ? structuredClone(value)
    : JSON.parse(JSON.stringify(value));
const cloneApiConfig = (config) => cloneValue(config);
export async function getApiConfigCached() {
  const now = Date.now();
  if (configCache && now - configCacheTimestamp < CACHE_TTL_MS) return cloneApiConfig(configCache);
  const version = configCacheVersion;
  const config = await getApiConfig();
  if (version === configCacheVersion) {
    configCache = cloneApiConfig(config);
    configCacheTimestamp = Date.now();
    return cloneApiConfig(configCache);
  }
  return cloneApiConfig(config);
}
export async function getApiConfig() {
  return new Promise((resolve, reject) => {
    chrome.storage.local.get(['profiles', 'lastSelectedProfileId'], (result) => {
      if (chrome.runtime.lastError) {
        const error = new Error(
          `Failed to read configuration: ${chrome.runtime.lastError.message}`
        );
        console.error('Chat: Storage read error:', chrome.runtime.lastError.message);
        loadingManager.showToast('Error reading configuration', 'error');
        reject(error);
        return;
      }
      const profiles = result.profiles || [];
      const selectedProfile = findProfile(profiles, result.lastSelectedProfileId);
      const defaultProfile = findProfile(profiles);
      const usableProfile = resolvePreferredProfile({ selectedProfile, defaultProfile });
      if (!usableProfile) {
        console.error('Chat: Configuration is incomplete or missing.');
        loadingManager.showToast('Please configure API settings in options', 'error');
        reject(
          new Error(
            'Configuration is incomplete. Please configure a usable provider in the options page.'
          )
        );
      } else resolve({ ...usableProfile, profileId: usableProfile.id });
    });
  });
}
const cloneToolList = (tools) =>
  tools.map((tool) =>
    tool && typeof tool === 'object' && !Array.isArray(tool) ? cloneValue(tool) : tool
  );
export async function getTools() {
  const now = Date.now();
  if (toolsCache && now - toolsCacheTimestamp < CACHE_TTL_MS) return cloneToolList(toolsCache);
  const version = toolsCacheVersion;
  let result;
  try {
    result = await localStoreGet(['promptPaulTools']);
  } catch (_) {
    return [];
  }
  const definedTools = Array.isArray(result?.promptPaulTools) ? result.promptPaulTools : [];
  const tools = definedTools.flatMap((tool) => {
    const entry = normalizeToolDefinition(tool);
    if (entry.valid) return [entry.value];
    console.warn(`Chat: Skipping invalid user-defined tool: ${entry.error}`);
    return [];
  });
  if (version === toolsCacheVersion) {
    toolsCache = tools;
    toolsCacheTimestamp = Date.now();
  }
  return cloneToolList(tools);
}
const cloneSkillEntries = (entries) =>
  entries.map((entry) =>
    entry && typeof entry === 'object' && !Array.isArray(entry) ? cloneValue(entry) : entry
  );
const cloneSkillsResponse = (response) => ({
  skills: cloneSkillEntries(response.skills),
  slashCommands: cloneSkillEntries(response.slashCommands),
});
const unavailableSkillsResponse = () => ({ skills: [], slashCommands: [] });
export async function getSkillsCached() {
  const now = Date.now();
  if (skillsCache && now - skillsCacheTimestamp < CACHE_TTL_MS)
    return cloneSkillsResponse(skillsCache);
  const version = skillsCacheVersion;
  let response;
  try {
    response = await sendRuntime({ action: 'getSkills' });
  } catch (_) {
    return unavailableSkillsResponse();
  }
  if (!response || typeof response !== 'object' || Array.isArray(response))
    return unavailableSkillsResponse();
  const skills = Array.isArray(response.skills) ? response.skills : null;
  const slashCommands = Array.isArray(response.slashCommands) ? response.slashCommands : null;
  if (!skills && !slashCommands) return unavailableSkillsResponse();
  const snapshot = { skills: skills || [], slashCommands: slashCommands || [] };
  if (snapshot.skills.length === 0 && snapshot.slashCommands.length === 0)
    return unavailableSkillsResponse();
  if (version === skillsCacheVersion && Date.now() >= skillsCacheHoldUntil) {
    skillsCache = snapshot;
    skillsCacheTimestamp = Date.now();
  }
  return cloneSkillsResponse(snapshot);
}
export async function startRun(runConfig) {
  const safeRunConfig = { ...runConfig };
  delete safeRunConfig.apiKey;
  const response = await sendRuntime({ action: 'startRun', config: safeRunConfig });
  if (response.error) throw new Error(response.error);
  if (!response.runId || typeof response.ownerToken !== 'string' || !response.ownerToken)
    throw new Error('Run authorization was not established. Reload Prompt Paul and try again.');
  rememberRunOwnerToken(response.runId, response.ownerToken);
  if (response.sourceTabId != null) runConfig.sourceTabId = response.sourceTabId;
  await setActiveRun(response.runId, runConfig.sourceTabId);
  return response.runId;
}
export async function resumeActRun(checkpoint, options = {}) {
  const checkpointRunId = String(checkpoint?.runId || '').trim();
  if (!checkpointRunId) throw new Error('The Act checkpoint is invalid.');
  const confirmedSourceTabId = Number(options?.confirmedSourceTabId) || null;
  const response = await sendRuntime({
    action: 'resumeActRun',
    checkpointRunId,
    ...(confirmedSourceTabId != null ? { confirmedSourceTabId } : {}),
  });
  if (response?.requiresDestinationChoice) {
    const error = new Error(response.error || 'Choose where to continue this Act task.');
    error.destinationChoice = response;
    throw error;
  }
  if (!response?.success || !response.runId || !response.ownerToken)
    throw new Error(response?.error || 'The Act checkpoint could not be resumed.');
  rememberRunOwnerToken(response.runId, response.ownerToken);
  await setActiveRun(response.runId, response.sourceTabId ?? checkpoint.sourceTabId ?? null);
  return { runId: response.runId, sourceTabId: response.sourceTabId ?? null };
}
export async function resumeActCorrection({ checkpointRunId, instruction } = {}) {
  const normalizedCheckpointRunId = String(checkpointRunId || '').trim();
  const normalizedInstruction = typeof instruction === 'string' ? instruction.trim() : '';
  if (!normalizedCheckpointRunId) throw new Error('The Act checkpoint is invalid.');
  if (!normalizedInstruction)
    throw new Error('Enter the changed instruction to continue the Act task.');
  const response = await sendRuntime({
    action: 'resumeActCorrection',
    checkpointRunId: normalizedCheckpointRunId,
    instruction: normalizedInstruction,
  });
  if (!response?.success || !response.runId || !response.ownerToken)
    throw new Error(response?.error || 'The corrected Act task could not be started.');
  rememberRunOwnerToken(response.runId, response.ownerToken);
  await setActiveRun(response.runId, response.sourceTabId ?? null);
  return { runId: response.runId, sourceTabId: response.sourceTabId ?? null };
}
const getRunOwnerToken = (runId) => {
  if (!runId) return '';
  const key = String(runId);
  const ownerToken = runOwnerTokens.get(key);
  if (!ownerToken) return '';
  runOwnerTokens.delete(key);
  runOwnerTokens.set(key, ownerToken);
  return ownerToken;
};
export function setRunOwnerToken(runId, ownerToken) {
  if (!runId || typeof ownerToken !== 'string' || !ownerToken) return false;
  rememberRunOwnerToken(runId, ownerToken);
  return true;
}
export async function refreshRunOwnerToken(runId) {
  if (!runId) return false;
  if (getRunOwnerToken(runId)) return true;
  try {
    const response = await sendRuntime({ action: 'getRunJournal', runId });
    return (
      response?.active === true &&
      typeof response.ownerToken === 'string' &&
      setRunOwnerToken(runId, response.ownerToken)
    );
  } catch (_) {
    return false;
  }
}
export function clearRunOwnerToken(runId) {
  const key = String(runId || '');
  if (key) runOwnerTokens.delete(key);
}
export function resetRunState(streamState, runId) {
  streamState.resetRun();
  clearRunOwnerToken(runId);
}
export function getRunAuth(runId, sourceTabId = null) {
  return { ownerToken: getRunOwnerToken(runId), sourceTabId };
}
export async function requestRunAction(
  runId,
  action,
  payload = {},
  sourceTabId = null,
  fallbackError = 'The run request was not accepted.'
) {
  if (!(await refreshRunOwnerToken(runId)))
    throw new Error('Run reconnect authorization was not established. Reload Prompt Paul.');
  const response = await sendRuntime({
    action,
    runId,
    ...payload,
    ...getRunAuth(runId, sourceTabId),
  });
  if (!response?.success) {
    const error = new Error(response?.error || fallbackError);
    error.expired = response?.expired === true;
    throw error;
  }
  return response;
}
export async function executeRun(runId, messages) {
  try {
    const response = await sendRuntime({
      action: 'executeRun',
      runId,
      ownerToken: getRunOwnerToken(runId),
      requestConfig: { messages },
    });
    if (response?.error) throw new Error(response.error);
    if (response?.success === false)
      throw new Error(response.error || 'The background worker rejected the run.');
    return response || { success: true, accepted: true };
  } catch (error) {
    clearRunOwnerToken(runId);
    throw error;
  }
}
export function prepareRunMessages(config, messages) {
  if (config?.provider !== 'hermes') return messages;
  const turn = buildHermesTurn(messages, {
    modelId: config.modelName,
    instructions: config.systemPrompt,
  });
  const currentMessages = Array.isArray(turn.input)
    ? turn.input
    : [{ role: 'user', content: turn.input }];
  return [...turn.conversationHistory, ...currentMessages];
}
export async function abortRun(runId) {
  if (!runId) return false;
  try {
    if (!getRunOwnerToken(runId)) await refreshRunOwnerToken(runId);
    const response = await sendRuntime({
      action: 'abortRun',
      runId,
      ownerToken: getRunOwnerToken(runId),
    });
    const acknowledged = response?.success === true;
    if (acknowledged) clearRunOwnerToken(runId);
    return acknowledged;
  } catch (error) {
    console.error('[ChatAPI] abortRun failed:', error.message);
    return false;
  }
}
export async function pauseActRunForChange(runId) {
  if (!runId) return { success: false, error: 'A run id is required.' };
  try {
    if (!getRunOwnerToken(runId)) await refreshRunOwnerToken(runId);
    const response = await sendRuntime({
      action: 'pauseActRunForChange',
      runId,
      ownerToken: getRunOwnerToken(runId),
    });
    if (response?.success) clearRunOwnerToken(runId);
    return response || { success: false, error: 'The Act task could not be paused.' };
  } catch (error) {
    console.error('[ChatAPI] pauseActRunForChange failed:', error.message);
    return { success: false, error: error.message || 'The Act task could not be paused.' };
  }
}
