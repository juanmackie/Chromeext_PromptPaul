/** @fileoverview Renders the current chat mode, model, and reasoning level in the sidebar. */
/** @module ChatModelStatus */
import { resolvePreferredProfile } from '../utils/profileRouting.js';
let boundElements = null;
let effectiveProfileOverride = null;
const MODE_LABELS = { codex: 'Codex', hermes: 'Hermes', api: 'API' };
function formatMode(provider) {
  const key = String(provider || '')
    .trim()
    .toLowerCase();
  return key ? MODE_LABELS[key] || key.toUpperCase() : 'API';
}
const formatReasoning = (level) =>
  String(level || '')
    .trim()
    .toLowerCase() || 'Auto';
export const formatModel = (modelName) => String(modelName || '').trim() || 'Not set';
export function resolveDisplayedProfile(profiles, lastSelectedProfileId) {
  const list = Array.isArray(profiles) ? profiles : [];
  return resolvePreferredProfile({
    selectedProfile: list.find((profile) => profile.id === (lastSelectedProfileId || 'default')),
    defaultProfile: list.find((profile) => profile.id === 'default'),
  });
}
// prettier-ignore
function renderProfile(elements, profile) {
  const mode = profile ? formatMode(profile.provider) : ' - ';
  const model = formatModel(profile?.modelName);
  const reasoning = formatReasoning(profile?.reasoningLevel);
  elements.modeElement.textContent = mode;
  elements.modelElement.textContent = model;
  elements.reasoningElement.textContent = reasoning;
  elements.statusElement.title = `Current mode: ${mode}. Model: ${model}. Reasoning level: ${reasoning}.`;
  elements.statusElement.setAttribute('aria-label', `Current mode: ${mode}, model: ${model}, reasoning level: ${reasoning}`);
}
// prettier-ignore
function refreshStatus(elements) {
  chrome.storage.local.get(['profiles', 'lastSelectedProfileId'], (result) => {
    if (chrome.runtime.lastError) return;
    const profiles = Array.isArray(result.profiles) ? result.profiles : [];
    renderProfile(elements, effectiveProfileOverride || resolveDisplayedProfile(profiles, result.lastSelectedProfileId));
  });
}
export function setEffectiveProfile(profile) {
  const next = profile || null;
  if (next === effectiveProfileOverride) return;
  effectiveProfileOverride = next;
  if (!boundElements) return;
  if (next) renderProfile(boundElements, next);
  else refreshStatus(boundElements);
}
// prettier-ignore
export function initChatModelStatus({ statusElement, modeElement, reasoningElement, modelElement }) {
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
