/**
 * @fileoverview Renders the current chat mode, model, and reasoning level in the sidebar.
 * @module ChatModelStatus
 */

import { resolvePreferredProfile } from '../utils/profileRouting.js';

let boundElements = null;
let effectiveProfileOverride = null;

function formatMode(provider) {
  const normalizedProvider = String(provider || '')
    .trim()
    .toLowerCase();
  if (normalizedProvider === 'codex') return 'Codex';
  if (normalizedProvider === 'hermes') return 'Hermes';
  if (normalizedProvider === 'api') return 'API';
  return normalizedProvider ? normalizedProvider.toUpperCase() : 'API';
}

function formatReasoning(level) {
  const normalizedLevel = String(level || '')
    .trim()
    .toLowerCase();
  return normalizedLevel || 'Auto';
}

export function formatModel(modelName) {
  const normalizedModel = String(modelName || '').trim();
  return normalizedModel || 'Not set';
}

/**
 * Resolve the profile a chat run would use: the selected profile when it is
 * usable, otherwise the default. Uses the same resolver as ChatAPI so the
 * sidebar cannot display a profile the run would not use.
 * @param {Array} profiles
 * @param {string} [lastSelectedProfileId]
 * @returns {Object|null}
 */
export function resolveDisplayedProfile(profiles, lastSelectedProfileId) {
  const list = Array.isArray(profiles) ? profiles : [];
  const selectedProfile = list.find(
    (profile) => profile.id === (lastSelectedProfileId || 'default')
  );
  const defaultProfile = list.find((profile) => profile.id === 'default');
  return resolvePreferredProfile({ selectedProfile, defaultProfile });
}

function renderProfile(elements, profile) {
  const mode = profile ? formatMode(profile.provider) : ' - ';
  const model = formatModel(profile?.modelName);
  const reasoning = formatReasoning(profile?.reasoningLevel);

  elements.modeElement.textContent = mode;
  elements.modelElement.textContent = model;
  elements.reasoningElement.textContent = reasoning;
  elements.statusElement.title = `Current mode: ${mode}. Model: ${model}. Reasoning level: ${reasoning}.`;
  elements.statusElement.setAttribute(
    'aria-label',
    `Current mode: ${mode}, model: ${model}, reasoning level: ${reasoning}`
  );
}

function refreshStatus(elements) {
  chrome.storage.local.get(['profiles', 'lastSelectedProfileId'], (result) => {
    if (chrome.runtime.lastError) return;

    const profiles = Array.isArray(result.profiles) ? result.profiles : [];
    renderProfile(
      elements,
      effectiveProfileOverride || resolveDisplayedProfile(profiles, result.lastSelectedProfileId)
    );
  });
}

/**
 * Show the profile an in-flight run actually uses (for example after a vision
 * reroute) without changing the stored selection. Pass null to restore the
 * displayed selection.
 * @param {Object|null} profile
 */
export function setEffectiveProfile(profile) {
  const next = profile || null;
  if (next === effectiveProfileOverride) return;
  effectiveProfileOverride = next;
  if (!boundElements) return;
  if (next) renderProfile(boundElements, next);
  else refreshStatus(boundElements);
}

/**
 * Bind the sidebar model status to the selected profile in Chrome storage.
 * @param {Object} elements - Status DOM elements.
 * @param {HTMLElement} elements.statusElement - Status wrapper.
 * @param {HTMLElement} elements.modeElement - Mode value element.
 * @param {HTMLElement} elements.reasoningElement - Reasoning value element.
 * @param {HTMLElement} elements.modelElement - Model value element.
 */
export function initChatModelStatus({
  statusElement,
  modeElement,
  reasoningElement,
  modelElement,
}) {
  if (!statusElement || !modeElement || !reasoningElement || !modelElement) return;

  boundElements = { statusElement, modeElement, reasoningElement, modelElement };
  const refresh = () => refreshStatus(boundElements);
  refresh();
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && (changes.profiles || changes.lastSelectedProfileId)) {
      effectiveProfileOverride = null;
      refresh();
    }
  });
}
