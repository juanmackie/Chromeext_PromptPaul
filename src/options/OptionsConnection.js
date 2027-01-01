/** @fileoverview LLM provider connection, model discovery, and profile credential form handlers for Options. @module OptionsConnection */
import * as limits from './OptionsLimits.js';
import * as defaults from './OptionsDefaults.js';
import * as validation from '../utils/validation.js';
import * as routing from '../utils/profileRouting.js';
import * as ui from './OptionsUI.js';
import * as dom from './OptionsDom.js';
import {
  ensureCodexProfile,
  getStoredProfiles,
  persistProfileModelSettings,
  providerLabel,
  resolveCodexProfileId,
} from './OptionsProfiles.js';
let modelLoadSequence = 0;
let codexLoginPollTimer = null;
let pendingClearApiKey = false;
const modelMetadataByProfile = new Map();
let callbacks;
const PROMPT_TEMPLATES = Object.freeze({
  general:
    'You are a helpful, knowledgeable, and friendly AI assistant. Provide clear, accurate, and concise responses while being respectful and professional.',
  code:
    'You are an expert code reviewer and programming assistant. Analyze code for best ' +
    'practices, potential bugs, security issues, and suggest improvements. Provide clear ' +
    'explanations and examples.',
  summarizer:
    'You are a professional summarizer. Extract key information and present it in a clear, structured format. Focus on the most important points while maintaining accuracy.',
  analyst:
    'You are a data analyst and insights expert. Analyze information systematically, identify patterns and trends, and provide actionable insights with supporting evidence.',
  writer:
    'You are a creative writing assistant. Help with storytelling, character development, plot structure, and writing style. Provide constructive feedback and creative suggestions.',
});
const setMaterialIcon = (button, icon) => {
  const iconEl = button?.querySelector?.('.material-symbols-outlined');
  if (iconEl) iconEl.textContent = icon;
};
const addOption = (value, text, select) => {
  const option = document.createElement('option');
  option.value = value;
  option.textContent = text;
  select.appendChild(option);
  return option;
};
const selectedModelValue = () => {
  const select = dom.byId('modelName');
  if (select.value === defaults.CUSTOM_MODEL_VALUE)
    return dom.byId('customModelName').value.trim() || '';
  return select.value.trim();
};
const setCustomModelVisibility = (show) =>
  dom.byId('customModelName').classList.toggle('d-none', !show);
function setModelSelection(modelName) {
  const select = dom.byId('modelName');
  const value = String(modelName || '').trim();
  const values = Array.from(select.options || []).map((entry) => entry.value);
  if (value && values.includes(value)) {
    select.value = value;
    setCustomModelVisibility(false);
  } else if (values.includes(defaults.CUSTOM_MODEL_VALUE)) {
    select.value = defaults.CUSTOM_MODEL_VALUE;
    dom.byId('customModelName').value = value;
    setCustomModelVisibility(true);
  } else if (value) {
    addOption(value, `${value} (saved)`, select);
    select.value = value;
    setCustomModelVisibility(false);
  }
}
function updateReasoningOptions(profileId, modelId, savedLevel = '') {
  const group = dom.byId('reasoningLevelGroup');
  const select = dom.byId('reasoningLevel');
  const metadata = modelMetadataByProfile.get(profileId)?.get(modelId);
  const levels = metadata?.reasoningLevels || [];
  if (!levels.length || dom.byId('providerSelect').value !== 'codex') {
    group.classList.add('d-none');
    return;
  }
  const current = String(savedLevel || select.value || metadata.defaultReasoningLevel || '').trim();
  select.innerHTML = '';
  for (const level of levels) {
    addOption(
      level.value,
      level.description ? `${level.label}: ${level.description}` : level.label,
      select
    );
  }
  select.value = levels.some((level) => level.value === current)
    ? current
    : metadata.defaultReasoningLevel || levels[0].value;
  group.classList.remove('d-none');
}
function showSavedModelFallback(profile, label = 'Model list unavailable') {
  dom.byId('reasoningLevelGroup').classList.add('d-none');
  const select = dom.byId('modelName');
  select.innerHTML = '';
  addOption('', label, select);
  addOption(defaults.CUSTOM_MODEL_VALUE, 'Enter model ID manually…', select);
  if (profile.modelName) addOption(profile.modelName, `${profile.modelName} (saved)`, select);
  setModelSelection(profile.modelName || '');
}
async function loadAvailableModels(profile) {
  const sequence = ++modelLoadSequence;
  const select = dom.byId('modelName');
  if (!profile?.id) return;
  select.disabled = true;
  select.innerHTML = '<option value="">Loading models…</option>';
  setCustomModelVisibility(false);
  if (profile.provider === 'hermes') {
    select.innerHTML = '<option value="">Hermes gateway default model</option>';
    select.value = '';
    select.disabled = false;
    updateReasoningOptions(profile.id, '', '');
    return;
  }
  try {
    if (profile.provider === 'codex') {
      const status = await chrome.runtime.sendMessage({
        action: 'codexAuthStatus',
        profileId: profile.id,
      });
      if (!status?.status?.connected)
        return showSavedModelFallback(profile, 'Sign in to load models');
    } else if (!profile.apiKey || !profile.llmEndpoint) {
      return showSavedModelFallback(profile, 'Save API settings to load models');
    }
    const response = await chrome.runtime.sendMessage({
      action: 'getAvailableModels',
      profileId: profile.id,
    });
    if (sequence !== modelLoadSequence) return;
    if (!response?.success) throw new Error(response?.error || 'Unable to load models.');
    const models = response.models || [];
    if (!models.length) {
      throw new Error(
        profile.provider === 'codex'
          ? 'No visible Codex models were returned for this account.'
          : 'No models were returned by this endpoint.'
      );
    }
    const metadata = new Map(
      models.map((model) => [model.id, { ...model, endpoint: profile.llmEndpoint }])
    );
    modelMetadataByProfile.set(profile.id, metadata);
    select.innerHTML = '';
    for (const model of models)
      addOption(
        model.id,
        model.displayName === model.id ? model.id : `${model.displayName} (${model.id})`,
        select
      );
    if (profile.provider !== 'codex')
      addOption(defaults.CUSTOM_MODEL_VALUE, 'Custom model ID…', select);
    setModelSelection(profile.modelName || models[0]?.id || '');
    const selected = selectedModelValue();
    updateReasoningOptions(profile.id, selected, profile.reasoningLevel);
    if (profile.provider === 'codex' && selected && selected !== profile.modelName) {
      const info = metadata.get(selected);
      await persistProfileModelSettings(
        profile.id,
        selected,
        info?.defaultReasoningLevel ||
          profile.reasoningLevel ||
          defaults.DEFAULT_CODEX_REASONING_LEVEL
      );
    }
  } catch (error) {
    if (sequence !== modelLoadSequence) return;
    showSavedModelFallback(profile);
    updateReasoningOptions(profile.id, profile.modelName, profile.reasoningLevel);
    dom.showError(
      `${error.message} Select “Enter model ID manually…” to continue, or reconnect Codex and refresh.`
    );
  } finally {
    if (sequence === modelLoadSequence) select.disabled = false;
  }
}
function updateCurrentConfig(endpoint, key, model, timestamp, systemPrompt, profile) {
  dom.byId('currentEndpoint').textContent = endpoint || 'Not set';
  dom.byId('currentApiKey').textContent = key ? '********' + key.slice(-4) : 'Not set';
  dom.byId('currentModelName').textContent = model || 'Not set';
  dom.byId('lastUpdated').textContent = timestamp || 'Not set';
  dom.byId('currentSystemPrompt').textContent = systemPrompt || 'Not set';
  dom.byId('currentProfile').textContent = profile || 'Default';
}
function updateProfileSummary(profile) {
  const provider = profile?.provider || 'api';
  dom.byId('profileProviderBadge').textContent = providerLabel(provider);
  dom.byId('profileProviderBadge').className =
    `ext-badge ${provider === 'hermes' ? 'ext-badge--warning' : 'ext-badge--info'}`;
  dom.byId('profileStateText').textContent =
    `${providerLabel(provider)} settings are saved per profile.`;
}
function setFieldError(fieldId, message) {
  const field = dom.byId(fieldId);
  field.classList.add('error');
  field.setAttribute('aria-invalid', 'true');
  const errorEl = dom.byId(`${fieldId}Error`);
  errorEl.textContent = message;
  errorEl.style.display = 'block';
}
function clearFieldErrors() {
  for (const fieldId of ['llmEndpoint', 'apiKey', 'modelName']) {
    const field = dom.byId(fieldId);
    field.classList.remove('error');
    field.removeAttribute('aria-invalid');
    const errorEl = dom.byId(`${fieldId}Error`);
    errorEl.textContent = '';
    errorEl.style.display = 'none';
  }
}
function validateInputs(endpoint, key, model) {
  clearFieldErrors();
  const errors = [];
  const fail = (fieldId, entry, label = entry) => {
    errors.push(entry);
    setFieldError(fieldId, label);
  };
  if (!endpoint) fail('llmEndpoint', 'API endpoint is required');
  else if (!validation.isValidHttpUrl(endpoint))
    fail(
      'llmEndpoint',
      'Please enter a valid HTTP(S) URL for the API endpoint',
      'Endpoint must use http or https'
    );
  if (!key) fail('apiKey', 'API key is required');
  if (!model) fail('modelName', 'Model name is required');
  if (errors.length) dom.showError(errors.join('. '));
  return errors.length === 0;
}
function updateCodexConnectionControls(provider, profileId) {
  const isCodex = provider === 'codex';
  const isHermes = provider === 'hermes';
  const providerSelect = dom.byId('providerSelect');
  dom.byId('codexConnectionPanel').classList.toggle('d-none', !isCodex);
  dom.byId('apiConnectionFields').classList.toggle('d-none', isCodex);
  dom.byId('hermesConnectionPanel').classList.toggle('d-none', !isHermes);
  if (!isHermes) dom.byId('hermesRemoteConfirmed').checked = false;
  const endpoint = dom.byId('llmEndpoint');
  endpoint.required = !isCodex;
  endpoint.placeholder = isHermes
    ? 'http://127.0.0.1:8642'
    : 'https://your-llm-provider.example/v1/chat/completions';
  const apiKey = dom.byId('apiKey');
  apiKey.required = provider === 'api' && apiKey.dataset.configured !== 'true';
  apiKey.placeholder = isHermes ? 'Optional Hermes API key' : 'sk-...';
  dom.byId('apiKeyLabelText').textContent = isHermes ? 'API Key (optional)' : 'API Key';
  dom.byId('apiKeyHint').classList.toggle('d-none', !isHermes);
  dom.byId('modelName').required = !isCodex && !isHermes;
  dom.byId('providerModelControls').classList.toggle('d-none', isHermes);
  dom.byId('refreshModelsButton').disabled = isHermes;
  dom.byId('revertDefaultsButton').classList.toggle('d-none', !(!isCodex && !isHermes));
  providerSelect.disabled = Boolean(profileId && profileId !== 'add_new_profile');
  providerSelect.title = providerSelect.disabled
    ? 'Create a new connection profile to use another connection type.'
    : '';
  if (!isCodex || !profileId) return;
  chrome.runtime
    .sendMessage({ action: 'codexAuthStatus', profileId })
    .then((response) => {
      const status = response?.status || {};
      const text = status.connected
        ? `Connected${status.email ? ` as ${status.email}` : ''}${status.planType ? ` (${status.planType})` : ''}.`
        : 'Not connected.';
      dom.byId('codexConnectionStatus').textContent = text;
      dom.byId('connectCodexButton').textContent = status.connected
        ? 'Reconnect'
        : 'Sign in with ChatGPT';
      dom.byId('disconnectCodexButton').classList.toggle('d-none', !status.connected);
    })
    .catch((error) => console.warn('Options: Failed to check Codex auth status:', error));
}
async function startCodexLogin() {
  const profileId = await resolveCodexProfileId();
  const response = await chrome.runtime.sendMessage({ action: 'codexLoginStart', profileId });
  if (!response?.success) throw new Error(response?.error || 'Unable to start Codex sign-in.');
  const code = dom.byId('codexDeviceCode');
  code.textContent = `Enter ${response.login.userCode} at ${response.login.verificationUrl}. Waiting for approval...`;
  code.classList.remove('d-none');
  if (codexLoginPollTimer) clearInterval(codexLoginPollTimer);
  const poll = async () => {
    const result = await chrome.runtime.sendMessage({ action: 'codexLoginPoll', profileId });
    if (!result?.success) throw new Error(result?.error || 'Codex sign-in failed.');
    if (result.pending) return;
    clearInterval(codexLoginPollTimer);
    codexLoginPollTimer = null;
    code.classList.add('d-none');
    await ensureCodexProfile(profileId);
    callbacks.reloadOptions?.();
    updateCodexConnectionControls('codex', profileId);
    dom.showStatus('Codex subscription connected.');
  };
  codexLoginPollTimer = setInterval(
    () =>
      poll().catch((error) => {
        clearInterval(codexLoginPollTimer);
        codexLoginPollTimer = null;
        dom.showError(error.message);
      }),
    Math.max(response.login.intervalSeconds, 1) * 1000
  );
  await poll();
}
async function saveOptions(e) {
  e.preventDefault();
  const provider = dom.byId('providerSelect').value || 'api';
  const selectedProfileId = dom.byId('profileSelect').value;
  const llmEndpointValue = dom.byId('llmEndpoint').value.trim();
  const apiKey = dom.byId('apiKey');
  const apiKeyValue = apiKey.value.trim();
  const apiKeyIsMaskedConfigured = apiKey.dataset.configured === 'true';
  const hasConfiguredCredential = apiKeyIsMaskedConfigured || pendingClearApiKey;
  const modelNameValue = selectedModelValue();
  const reasoningLevelValue = dom.byId('reasoningLevel').value || '';
  const systemPromptValue = dom.byId('systemPrompt').value.trim();
  if (
    provider === 'api' &&
    !validateInputs(
      llmEndpointValue,
      apiKeyValue || (hasConfiguredCredential ? 'configured' : ''),
      modelNameValue
    )
  )
    return;
  if (
    provider === 'hermes' &&
    (!llmEndpointValue || !validation.isValidHttpUrl(llmEndpointValue))
  ) {
    setFieldError('llmEndpoint', 'Enter the Hermes gateway URL.');
    return dom.showError('Hermes gateway endpoint is required.');
  }
  const hermesProfileValue = dom.byId('hermesProfile').value.trim() || '';
  if (
    provider === 'hermes' &&
    hermesProfileValue &&
    !/^[A-Za-z0-9._-]{1,64}$/.test(hermesProfileValue)
  ) {
    return dom.showError(
      'Hermes profile must use letters, numbers, dots, underscores, or hyphens.'
    );
  }
  const saveButton = dom.byId('save');
  saveButton.disabled = true;
  try {
    let profiles = (await getStoredProfiles()).map((entry) => ({ ...entry }));
    let profile = routing.findProfile(profiles, selectedProfileId);
    const effectiveStoredApiKey =
      provider === 'hermes' || pendingClearApiKey ? '' : profile?.apiKey || '';
    const resolvedCredential = ui.resolveCredentialValue(
      apiKeyValue,
      !pendingClearApiKey && apiKeyIsMaskedConfigured,
      effectiveStoredApiKey
    );
    const updatedFields = {
      provider,
      llmEndpoint: llmEndpointValue,
      apiKey: resolvedCredential,
      hermesProfile: hermesProfileValue,
      hermesRemoteConfirmed:
        provider === 'hermes' && dom.byId('hermesRemoteConfirmed').checked === true,
      modelName: provider === 'hermes' ? '' : modelNameValue,
      reasoningLevel: reasoningLevelValue,
      systemPrompt: systemPromptValue,
      lastUpdated: new Date().toLocaleString(),
    };
    if (profile) Object.assign(profile, updatedFields);
    else {
      profile = {
        id: selectedProfileId,
        name: selectedProfileId === 'default' ? 'Default' : 'New Profile ' + Date.now(),
        ...updatedFields,
      };
      profiles.push(profile);
    }
    const discoveredModel = modelMetadataByProfile.get(selectedProfileId)?.get(modelNameValue);
    const hasTools = typeof discoveredModel?.supportsTools === 'boolean';
    const hasVision = typeof discoveredModel?.supportsVision === 'boolean';
    if (discoveredModel?.endpoint === profile.llmEndpoint && (hasTools || hasVision)) {
      const support = { modelName: modelNameValue, endpoint: profile.llmEndpoint };
      if (hasTools) support.supportsTools = discoveredModel.supportsTools;
      if (hasVision) support.supportsVision = discoveredModel.supportsVision;
      profile.modelToolSupport = support;
    } else if (
      profile.modelToolSupport?.modelName !== modelNameValue ||
      profile.modelToolSupport?.endpoint !== profile.llmEndpoint
    ) {
      delete profile.modelToolSupport;
    }
    const normalized = validation.normalizeProfileRecord(profile);
    if (!normalized.valid) return dom.showError(`Unable to save profile: ${normalized.error}`);
    const index = profiles.findIndex((entry) => entry.id === selectedProfileId);
    if (index < 0)
      return dom.showError('Unable to save profile: the selected profile was not found.');
    profiles[index] = normalized.value;
    profile = normalized.value;
    profiles = profiles.slice(0, limits.MAX_IMPORTED_RECORDS);
    try {
      await dom.setLocal({ profiles, lastSelectedProfileId: selectedProfileId });
    } catch (error) {
      console.error('Options: Error saving profile settings to local storage:', error);
      return dom.showError('Error saving profile settings: ' + error.message);
    }
    dom.showStatus(`Settings for profile '${profile.name}' saved.`);
    ui.flashSaveFeedback(saveButton, false);
    const sendKey = (action, value) =>
      chrome.runtime
        .sendMessage({ action, profileId: selectedProfileId, ...(value ? { value } : {}) })
        .then((res) => {
          if (!res?.success)
            throw new Error(
              res?.error || (value ? 'Failed to store Hermes key.' : 'Failed to clear Hermes key.')
            );
        });
    const isSet = provider === 'hermes' && Boolean(apiKeyValue);
    const shouldSend = provider !== 'hermes' || Boolean(apiKeyValue) || !apiKeyIsMaskedConfigured;
    const hermesKeyAction = shouldSend
      ? sendKey(isSet ? 'hermesKeySet' : 'hermesKeyRemove', isSet ? apiKeyValue : '')
      : Promise.resolve();
    hermesKeyAction.catch((error) =>
      console.error('Options: Error syncing Hermes credential:', error)
    );
    pendingClearApiKey = false;
    callbacks.reloadOptions?.();
    callbacks.markConnectionTrackerClean?.();
    callbacks.refreshSetupStatus?.();
  } finally {
    saveButton.disabled = false;
  }
}
async function loadProfileSettings(profileId) {
  pendingClearApiKey = false;
  const profiles = await getStoredProfiles();
  const profile = routing.findProfile(profiles, profileId) || routing.findProfile(profiles);
  if (!profile) return;
  const isHermes = profile.provider === 'hermes';
  dom.byId('providerSelect').value = profile.provider || 'api';
  updateProfileSummary(profile);
  dom.byId('llmEndpoint').value = isHermes
    ? routing.getHermesEndpoint(profile)
    : profile.llmEndpoint || '';
  dom.byId('hermesProfile').value = profile.hermesProfile || '';
  dom.byId('hermesRemoteConfirmed').checked = profile.hermesRemoteConfirmed === true;
  const configuredCredential = isHermes ? false : Boolean(profile.apiKey);
  ui.applyCredentialMask(dom.byId('apiKey'), configuredCredential);
  if (isHermes) {
    chrome.runtime
      .sendMessage({ action: 'hermesKeyStatus', profileId: profile.id })
      .then((response) =>
        ui.applyCredentialMask(
          dom.byId('apiKey'),
          response?.success && response.configured === true
        )
      )
      .catch((error) => console.warn('Options: Failed to check Hermes key status:', error));
  }
  dom.byId('modelName').innerHTML = '<option value="">Loading models…</option>';
  dom.byId('modelName').value = '';
  dom.byId('customModelName').value = '';
  dom.byId('reasoningLevel').value = profile.reasoningLevel || '';
  dom.byId('systemPrompt').value = profile.systemPrompt || '';
  updateCurrentConfig(
    isHermes ? routing.getHermesEndpoint(profile) : profile.llmEndpoint,
    configuredCredential ? 'configured' : profile.apiKey,
    profile.modelName,
    profile.lastUpdated || new Date().toLocaleString(),
    profile.systemPrompt,
    profile.name
  );
  updateCodexConnectionControls(profile.provider || 'api', profile.id);
  loadAvailableModels(profile).then(() => callbacks.markConnectionTrackerClean?.());
}
export function setupConnectionHandlers({
  reloadOptions,
  refreshSetupStatus,
  markConnectionTrackerClean,
} = {}) {
  callbacks = { reloadOptions, refreshSetupStatus, markConnectionTrackerClean };
  const apiKeyInput = dom.byId('apiKey');
  const apiKeyToggle = dom.byId('apiKeyToggle');
  const apiKeyCopy = dom.byId('apiKeyCopy');
  ui.wirePasswordToggle(apiKeyToggle, apiKeyInput);
  apiKeyCopy.addEventListener('click', async () => {
    try {
      let value = apiKeyInput.value;
      if (!value && apiKeyInput.dataset.configured === 'true') {
        const result = await dom.getLocal(['profiles', 'lastSelectedProfileId']);
        const storedProfiles = result.profiles || [];
        const id = result.lastSelectedProfileId || 'default';
        const profile =
          routing.findProfile(storedProfiles, id) || routing.findProfile(storedProfiles);
        value = profile?.apiKey || '';
      }
      if (!value) {
        console.warn('No API key to copy (not configured).');
        return;
      }
      await navigator.clipboard.writeText(value);
      setMaterialIcon(apiKeyCopy, 'check');
      setTimeout(() => setMaterialIcon(apiKeyCopy, 'content_copy'), 2000);
    } catch (err) {
      console.error('Failed to copy:', err);
    }
  });
  const promptTemplate = dom.byId('promptTemplate');
  const systemPrompt = dom.byId('systemPrompt');
  const charCount = dom.byId('charCount');
  const updateCharacterCount = () => {
    charCount.textContent = systemPrompt.value.length;
  };
  promptTemplate.addEventListener('change', () => {
    const template = PROMPT_TEMPLATES[promptTemplate.value];
    if (!template) return;
    systemPrompt.value = template;
    systemPrompt.dispatchEvent(new Event('input', { bubbles: true }));
    updateCharacterCount();
  });
  systemPrompt.addEventListener('input', updateCharacterCount);
  updateCharacterCount();
  dom.byId('providerSelect').addEventListener('change', (event) => {
    updateCodexConnectionControls(event.target.value, dom.byId('profileSelect').value);
    if (event.target.value !== 'hermes') return;
    dom.byId('modelName').required = false;
    dom.byId('modelName').innerHTML = '<option value="">Hermes gateway default model</option>';
    dom.byId('modelName').value = '';
  });
  dom.byId('modelName').addEventListener('change', (event) => {
    setCustomModelVisibility(event.target.value === defaults.CUSTOM_MODEL_VALUE);
    updateReasoningOptions(
      dom.byId('profileSelect').value,
      selectedModelValue(),
      dom.byId('reasoningLevel').value
    );
  });
  dom.byId('refreshModelsButton').addEventListener('click', () => {
    const profileId = dom.byId('profileSelect').value;
    if (!profileId || profileId === 'add_new_profile')
      return dom.showError('Select a profile before refreshing models.');
    getStoredProfiles().then((profiles) => {
      const profile = routing.findProfile(profiles, profileId);
      if (profile) loadAvailableModels(profile);
    });
  });
  dom
    .byId('connectCodexButton')
    .addEventListener('click', () =>
      startCodexLogin().catch((error) => dom.showError(error.message))
    );
  dom.byId('disconnectCodexButton').addEventListener('click', async () => {
    const profileId = dom.byId('profileSelect').value;
    const response = await chrome.runtime.sendMessage({ action: 'codexLogout', profileId });
    if (!response?.success) dom.showError(response?.error || 'Unable to disconnect Codex.');
    else updateCodexConnectionControls('codex', profileId);
  });
  dom.byId('testHermesButton').addEventListener('click', async () => {
    const profileId = dom.byId('profileSelect').value;
    const status = dom.byId('hermesConnectionStatus');
    if (!profileId || profileId === 'add_new_profile') {
      status.textContent = 'Select and save a Hermes profile first.';
      return;
    }
    status.textContent = 'Testing…';
    try {
      const profiles = await getStoredProfiles();
      const storedProfile = routing.findProfile(profiles, profileId);
      if (storedProfile?.provider !== 'hermes')
        throw new Error('Save this profile as Hermes before testing the connection.');
      const savedEndpoint = routing.getHermesEndpoint(storedProfile);
      const currentEndpoint = dom.byId('llmEndpoint').value.trim() || '';
      if (!savedEndpoint || (currentEndpoint && currentEndpoint !== savedEndpoint))
        throw new Error('Save Settings before testing the Hermes connection.');
      const response = await chrome.runtime.sendMessage({
        action: 'testHermesConnection',
        profileId,
      });
      if (!response?.success) throw new Error(response?.error || 'Hermes connection failed.');
      const warning = response.result?.healthWarning?.message;
      const act =
        response.result?.clientToolsAvailable === true
          ? ' Act is available.'
          : ' Act requires a Hermes gateway with client-tool support.';
      status.textContent = warning
        ? `Connected to Hermes. ${warning}${act}`
        : `Connected to Hermes.${act}`;
    } catch (error) {
      status.textContent = error.message;
    }
  });
  dom.byId('optionsForm').addEventListener('submit', saveOptions);
  dom.byId('revertDefaultsButton').addEventListener('click', () => {
    pendingClearApiKey = true;
    dom.byId('llmEndpoint').value = defaults.STARTER_OPENROUTER_ENDPOINT;
    ui.applyCredentialMask(dom.byId('apiKey'), false, 'sk-...');
    setModelSelection(defaults.STARTER_OPENROUTER_MODEL);
    dom.showStatus('Settings reverted to defaults. Click "Save Settings" to apply.');
  });
  return { loadProfileSettings, selectedModelValue };
}
