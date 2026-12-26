/** @fileoverview Input and storage validation utilities.
 * @module validation */
import { normalizePageActionSitePolicies } from './pageActionSitePolicies.js';
import { normalizeMemoryEntriesForBackup } from './memoryEntries.js';
export const MAX_TOOL_ARGUMENTS_BYTES = 16_384;
const MAX_API_KEY_LENGTH = 4_096;
const MAX_BACKUP_ARRAY_ITEMS = 500;
const ALLOWED_REASONING_LEVELS = new Set('none minimal low medium high xhigh max'.split(' '));
const THEME_VALUES = ['light', 'dark', 'system'];
const PLACEMENT_VALUES = ['top', 'right', 'bottom', 'left'];
const SEARCH_PROVIDER_VALUES = ['exa', 'brave'];
const RESERVED_TOOL_NAMES = Object.freeze(
  (
    'skills_list skill_view web_search page_get_state page_find_text page_wait page_batch ' +
    'page_click page_hover page_mark page_input page_set_value page_keypress page_select page_scroll ' +
    'page_list_tabs page_open_tab page_open_link page_switch_tab page_go_back page_close_tab ' +
    'page_request_user_input page_pause_for_user page_record_note page_update_plan'
  ).split(' ')
);
const ALLOWED_TOOL_METHODS = Object.freeze(['GET', 'POST', 'PUT', 'DELETE', 'PATCH']);
export const VOICE_INPUT_ENABLED_KEY = 'voiceInputEnabled';
export const VOICE_INPUT_PERMISSION_STATE_KEY = 'voiceInputPermissionState';
export const VOICE_INPUT_PERMISSION_LAST_CHECKED_KEY = 'voiceInputPermissionLastChecked';
// Provider credentials are excluded from backups and reconfigured on restore.
export const BACKUP_LOCAL_KEYS = Object.freeze(
  (
    'profiles lastSelectedProfileId instructions customSkills promptPaulTools analyticsConsent ' +
    'analyticsActConsent analyticsInstance analyticsRotateAt voiceInputEnabled ' +
    'voiceInputPermissionState voiceInputPermissionLastChecked webSearchEnabled searchProvider ' +
    'pageActionsTrustedMode pageActionsStrictMode pageActionsPreciseInput pageActionSitePolicies ' +
    'pageActionsMultiTabEnabled notchEnabled notchPosition notchPlacement pinnedQuickActions ' +
    'customSiteSuggestions memoryEntries memoryEnabled recentWorkEnabled'
  ).split(' ')
);
export const BACKUP_SYNC_KEYS = Object.freeze(['darkTheme', 'themePreference']);
const BOOLEAN_BACKUP_KEYS = new Set(
  (
    'analyticsConsent analyticsActConsent voiceInputEnabled webSearchEnabled pageActionsEnabled ' +
    'notchEnabled pageActionsTrustedMode pageActionsStrictMode pageActionsPreciseInput ' +
    'pageActionsMultiTabEnabled memoryEnabled recentWorkEnabled darkTheme'
  ).split(' ')
);
const invalid = (error) => ({ valid: false, error });
const valid = (value) => ({ valid: true, value });
export function isValidHttpUrl(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 2_048) return false;
  try {
    const parsed = new URL(trimmed);
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      !parsed.username &&
      !parsed.password
    );
  } catch (_) {
    return false;
  }
}
export function normalizeToolHttpMethod(method) {
  const normalized = String(method || '')
    .trim()
    .toUpperCase();
  if (!normalized) return '';
  return ALLOWED_TOOL_METHODS.includes(normalized) ? normalized : null;
}
export function formatToolRequestError(status = null) {
  return Number.isInteger(status) && status > 0
    ? `User tool request failed with HTTP ${status}.`
    : 'User tool request failed.';
}
export function normalizeToolDefinition(tool) {
  if (!tool || typeof tool !== 'object' || Array.isArray(tool)) {
    return invalid('Tool must be an object.');
  }
  const name = String(tool.name || '').trim();
  const description = String(tool.description || '').trim();
  const endpointUrl = String(tool.endpointUrl || '').trim();
  const httpMethod = normalizeToolHttpMethod(tool.httpMethod);
  const problems = [
    [
      !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(name) || name.length > 64,
      'Tool name must be 1–64 letters, numbers, underscores, or hyphens.',
    ],
    [
      RESERVED_TOOL_NAMES.includes(name.toLowerCase()),
      `Tool name '${name}' is reserved by Prompt Paul.`,
    ],
    [
      !description || description.length > 1024,
      'Tool description is required and must be at most 1,024 characters.',
    ],
    [endpointUrl && !isValidHttpUrl(endpointUrl), 'Tool endpoint URL must use http or https.'],
    [httpMethod === null, 'Tool HTTP method is not supported.'],
  ];
  for (const [failed, error] of problems) if (failed) return invalid(error);
  let parameters = '';
  if (typeof tool.parameters === 'string') {
    parameters = tool.parameters.trim();
  } else if (tool.parameters && typeof tool.parameters === 'object') {
    try {
      parameters = JSON.stringify(tool.parameters);
    } catch (_) {
      return invalid('Tool parameters must be valid JSON.');
    }
  }
  if (parameters) {
    if (new TextEncoder().encode(parameters).byteLength > 16_384) {
      return invalid('Tool parameters are too large.');
    }
    try {
      const parsed = JSON.parse(parameters);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return invalid('Tool parameters must be a JSON object.');
      }
    } catch (_) {
      return invalid('Tool parameters must be valid JSON.');
    }
  }
  const value = { name, description, parameters, endpointUrl, httpMethod };
  for (const key of ['id', 'createdAt', 'lastUpdated']) {
    if (typeof tool[key] === 'string' && tool[key].length <= 128) value[key] = tool[key];
  }
  return valid(value);
}
export function normalizeProfileRecord(profile) {
  if (!profile || typeof profile !== 'object' || Array.isArray(profile)) {
    return invalid('Profile must be an object.');
  }
  const id = String(profile.id || '').trim();
  const name = String(profile.name || '').trim();
  const provider = ['api', 'codex', 'hermes'].includes(profile.provider) ? profile.provider : 'api';
  const endpoint = String(profile.llmEndpoint || '').trim();
  const hermesEndpoint = String(
    profile.hermesEndpoint || (provider === 'hermes' ? profile.llmEndpoint : '') || ''
  ).trim();
  const hermesProfile = String(profile.hermesProfile || '').trim();
  const apiKey = String(profile.apiKey || '').trim();
  const modelName = String(profile.modelName || '').trim();
  const reasoningLevel = String(profile.reasoningLevel || '')
    .trim()
    .toLowerCase();
  const systemPrompt = String(profile.systemPrompt || '');
  const problems = [
    [!id || id.length > 128 || name.length > 128, 'Profile id and name are required and bounded.'],
    [
      provider === 'api' && endpoint && !isValidHttpUrl(endpoint),
      'Profile endpoint URL must use http or https.',
    ],
    [
      provider === 'hermes' && hermesEndpoint && !isValidHttpUrl(hermesEndpoint),
      'Hermes endpoint URL must use http or https.',
    ],
    [
      hermesProfile && !/^[A-Za-z0-9._-]{1,64}$/.test(hermesProfile),
      'Hermes profile name is invalid.',
    ],
    [
      apiKey.length > MAX_API_KEY_LENGTH || modelName.length > 256,
      'Profile credential or model name is too large.',
    ],
    [systemPrompt.length > 20_000, 'Profile system prompt is too large.'],
    [
      reasoningLevel && !ALLOWED_REASONING_LEVELS.has(reasoningLevel),
      'Profile reasoning level is not supported.',
    ],
  ];
  for (const [failed, error] of problems) if (failed) return invalid(error);
  const value = {
    id,
    name,
    provider,
    llmEndpoint: provider === 'api' ? endpoint : '',
    apiKey: provider === 'api' ? apiKey : '',
    modelName,
    systemPrompt,
  };
  if (provider === 'hermes') {
    value.hermesEndpoint = hermesEndpoint;
    value.hermesProfile = hermesProfile;
    if (profile.hermesRemoteConfirmed === true) value.hermesRemoteConfirmed = true;
  }
  if (reasoningLevel) value.reasoningLevel = reasoningLevel;
  const support = profile.modelToolSupport;
  if (support?.modelName === modelName && support?.endpoint === endpoint) {
    const toolSupport = { modelName, endpoint };
    if (typeof support.supportsTools === 'boolean')
      toolSupport.supportsTools = support.supportsTools;
    if (typeof support.supportsVision === 'boolean') {
      toolSupport.supportsVision = support.supportsVision;
    }
    if (Object.keys(toolSupport).length > 2) value.modelToolSupport = toolSupport;
  }
  if (typeof profile.lastUpdated === 'string') value.lastUpdated = profile.lastUpdated;
  return valid(value);
}
function normalizeRecordArray(value, label) {
  if (!Array.isArray(value) || value.length > MAX_BACKUP_ARRAY_ITEMS) {
    return invalid(`${label} must be a bounded array.`);
  }
  const records = [];
  for (const record of value) {
    if (!record || typeof record !== 'object' || Array.isArray(record)) {
      return invalid(`${label} contains an invalid record.`);
    }
    let serialized;
    try {
      serialized = JSON.stringify(record);
    } catch (_) {
      return invalid(`${label} contains non-serializable data.`);
    }
    if (new TextEncoder().encode(serialized).byteLength > 100_000) {
      return invalid(`${label} contains an oversized record.`);
    }
    records.push(JSON.parse(serialized));
  }
  return valid(records);
}
function normalizePinArray(value, label) {
  if (!Array.isArray(value) || value.length > MAX_BACKUP_ARRAY_ITEMS) {
    return invalid(`${label} must be a bounded array.`);
  }
  const validPins = value.filter(
    (pin) => typeof pin === 'string' && pin.trim() && pin.length <= 256
  );
  return valid([...new Set(validPins)]);
}
function normalizeTypedList(value, notArrayError, tooLargeError, normalizeEntry) {
  if (!Array.isArray(value)) return invalid(notArrayError);
  if (value.length > MAX_BACKUP_ARRAY_ITEMS) return invalid(tooLargeError);
  const entries = value.map(normalizeEntry);
  const bad = entries.find((entry) => !entry.valid);
  return bad ? invalid(bad.error) : valid(entries.map((entry) => entry.value));
}
const enumRule = (error, allowed) => (value) =>
  allowed.includes(value) ? valid(value) : invalid(error);
const SEARCH_PROVIDER_RULE = enumRule(
  'searchProvider must be exa or brave.',
  SEARCH_PROVIDER_VALUES
);
const numericRule = (error) => (value) => (Number.isFinite(value) ? valid(value) : invalid(error));
const listRule = (kind, normalize) => (value) =>
  normalizeTypedList(
    value,
    `${kind} must be an array.`,
    `${kind} must be a bounded array.`,
    normalize
  );
const STORAGE_KEY_RULES = {
  profiles: listRule('Profiles', (profile) => normalizeProfileRecord({ ...profile, apiKey: '' })),
  promptPaulTools: listRule('Tools', normalizeToolDefinition),
  instructions: (value) => normalizeRecordArray(value, 'instructions'),
  customSkills: (value) => normalizeRecordArray(value, 'customSkills'),
  customSiteSuggestions: (value) => normalizeRecordArray(value, 'customSiteSuggestions'),
  pageActionSitePolicies: normalizePageActionSitePolicies,
  pinnedQuickActions: (value) => normalizePinArray(value, 'pinnedQuickActions'),
  memoryEntries: normalizeMemoryEntriesForBackup,
  themePreference: enumRule('themePreference must be light, dark, or system.', THEME_VALUES),
  searchProvider: (value) => (value === 'duckduckgo' ? valid('exa') : SEARCH_PROVIDER_RULE(value)),
  notchPosition: (value) =>
    Number.isFinite(value) && value >= 0 && value <= 100
      ? valid(value)
      : invalid('notchPosition must be a number from 0 to 100.'),
  notchPlacement: enumRule('notchPlacement must be top, right, bottom, or left.', PLACEMENT_VALUES),
  analyticsRotateAt: numericRule('analyticsRotateAt must be numeric.'),
  voiceInputPermissionLastChecked: numericRule('voiceInputPermissionLastChecked must be numeric.'),
};
function validateStorageValue(key, value) {
  if (BOOLEAN_BACKUP_KEYS.has(key)) {
    return typeof value === 'boolean' ? valid(value) : invalid(`${key} must be boolean.`);
  }
  const rule = STORAGE_KEY_RULES[key];
  if (rule) return rule(value);
  return typeof value === 'string' && value.length <= MAX_API_KEY_LENGTH
    ? valid(value)
    : invalid(`${key} must be a bounded string.`);
}
function normalizeStorageArea(area, allowedKeys, areaName) {
  if (!area || typeof area !== 'object' || Array.isArray(area)) {
    return invalid(`${areaName} storage must be an object.`);
  }
  const result = {};
  const warnings = [];
  for (const key of Object.keys(area)) {
    if (!allowedKeys.includes(key)) {
      warnings.push(`Skipped unsupported ${areaName} key '${key}'.`);
      continue;
    }
    const validated = validateStorageValue(key, area[key]);
    if (!validated.valid) return validated;
    result[key] = validated.value;
  }
  return { valid: true, value: result, warnings };
}
export function normalizeBackupPayload(backup) {
  if (!backup || typeof backup !== 'object' || Array.isArray(backup)) {
    return invalid('Backup must be a JSON object.');
  }
  if (!backup.local && !backup.sync) {
    return invalid('Invalid backup format: missing storage data.');
  }
  const local = backup.local
    ? normalizeStorageArea(backup.local, BACKUP_LOCAL_KEYS, 'local')
    : { valid: true, value: {}, warnings: [] };
  if (!local.valid) return local;
  const sync = backup.sync
    ? normalizeStorageArea(backup.sync, BACKUP_SYNC_KEYS, 'sync')
    : { valid: true, value: {}, warnings: [] };
  if (!sync.valid) return sync;
  return {
    valid: true,
    value: { timestamp: String(backup.timestamp || ''), local: local.value, sync: sync.value },
    warnings: [...(local.warnings || []), ...(sync.warnings || [])],
  };
}
