/** @fileoverview Renders the current chat mode, model, and reasoning level in the sidebar. */
/** @module ChatModelStatus */
import { profileStore, resolveUsableProfile } from './ProfileStore.js';

let boundElements = null;
let boundStore = profileStore;
let unsubscribeStatus = null;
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
const formatModel = (modelName) => String(modelName || '').trim() || 'Not set';
export function resolveDisplayedProfile(profiles, lastSelectedProfileId) {
  return resolveUsableProfile({ profiles, lastSelectedProfileId });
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
function renderSnapshot(elements, snapshot) {
  renderProfile(
    elements,
    effectiveProfileOverride ||
      resolveDisplayedProfile(snapshot.profiles, snapshot.lastSelectedProfileId)
  );
}
function refreshStatus(elements) {
  if (!elements) return;
  void boundStore
    .getSnapshot()
    .then((snapshot) => {
      if (boundElements !== elements) return;
      renderSnapshot(elements, snapshot);
    })
    .catch(() => {});
}
export function setEffectiveProfile(profile) {
  const next = profile || null;
  if (next === effectiveProfileOverride) return;
  effectiveProfileOverride = next;
  if (!boundElements) return;
  if (next) renderProfile(boundElements, next);
  else refreshStatus(boundElements);
}
export function initChatModelStatus({
  statusElement,
  modeElement,
  reasoningElement,
  modelElement,
  store = profileStore,
} = {}) {
  if (!statusElement || !modeElement || !reasoningElement || !modelElement) return;
  if (unsubscribeStatus) {
    unsubscribeStatus();
    unsubscribeStatus = null;
  }
  const elements = { statusElement, modeElement, reasoningElement, modelElement };
  boundElements = elements;
  boundStore = store;
  const unsubscribe = store.subscribe((snapshot) => {
    effectiveProfileOverride = null;
    if (boundElements !== elements) return;
    renderSnapshot(elements, snapshot);
  });
  unsubscribeStatus = unsubscribe;
  refreshStatus(elements);
  return {
    dispose() {
      unsubscribe();
      if (unsubscribeStatus === unsubscribe) unsubscribeStatus = null;
      if (boundElements === elements) {
        boundElements = null;
        boundStore = profileStore;
      }
    },
  };
}
