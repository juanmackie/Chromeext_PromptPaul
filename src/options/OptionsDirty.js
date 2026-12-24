/** @fileoverview Declarative dirty-tracking setup for the Options page. @module OptionsDirty */
import { createDirtyTracker, initUnsavedGuard } from './OptionsUI.js';
const checkbox = (id) => ({
  element: document.getElementById(id),
  getValue: (el) => String(Boolean(el && el.checked)),
});
const value = (id) => ({ element: document.getElementById(id) });
export function setupDirtyTracking({ onConnectionChange } = {}) {
  const unsavedBanner = document.getElementById('unsaved-banner');
  const trackers = {};
  const allTrackers = [];
  function syncDirtyBanner() {
    if (unsavedBanner) unsavedBanner.hidden = !allTrackers.some((t) => t.isDirty());
  }
  const add = (name, fields, onChange) => {
    const tracker = createDirtyTracker(fields, { onChange: onChange || syncDirtyBanner });
    trackers[name] = tracker;
    allTrackers.push(tracker);
    return tracker;
  };
  const connectionTracker = add(
    'connection',
    [
      value('providerSelect'),
      value('llmEndpoint'),
      value('apiKey'),
      value('hermesProfile'),
      checkbox('hermesRemoteConfirmed'),
      value('modelName'),
      value('customModelName'),
      value('reasoningLevel'),
      value('systemPrompt'),
      checkbox('enableStreamingToggle'),
      value('themePreference'),
    ],
    () => {
      onConnectionChange?.(connectionTracker.isDirty());
      syncDirtyBanner();
    }
  );
  add('privacy', [
    checkbox('analyticsConsentToggle'),
    checkbox('actAnalyticsConsentToggle'),
    checkbox('voiceInputEnabledToggle'),
  ]);
  add('grounding', [
    value('braveSearchApiKey'),
    value('exaSearchApiKey'),
    {
      element: document.getElementById('searchProviderGroup'),
      getValue: (el) => {
        const checked = el && el.querySelector('input[name="searchProviderRadio"]:checked');
        return checked ? checked.value : '';
      },
    },
  ]);
  add('pageActions', [checkbox('pageActionsStrictMode')]);
  add('notch', [
    checkbox('notchEnabledToggle'),
    {
      element: document.getElementById('notchPlacementSelect'),
      getValue: (el) => el?.value || 'top',
    },
  ]);
  add('editorDrafts', [
    value('instructionName'),
    value('instructionContent'),
    value('instructionTags'),
    value('toolName'),
    value('toolDescription'),
    value('toolParameters'),
    value('toolEndpointUrl'),
    value('toolHttpMethod'),
    value('skillName'),
    value('skillDescription'),
    value('skillContent'),
    value('skillLicense'),
    value('skillCompatibility'),
    value('skillMetadata'),
  ]);
  const hasUnsavedChanges = () => allTrackers.some((tracker) => tracker.isDirty());
  allTrackers.forEach((tracker) => tracker.attachEvents(document));
  initUnsavedGuard({ isDirty: hasUnsavedChanges }, { confirmBeforeUnload: true });
  return {
    hasUnsavedChanges,
    markConnectionTrackerClean: () => connectionTracker.markClean(),
    markPrivacyTrackerClean: () => trackers.privacy.markClean(),
    markGroundingTrackerClean: () => trackers.grounding.markClean(),
    markPageActionsTrackerClean: () => trackers.pageActions.markClean(),
    markNotchTrackerClean: () => trackers.notch.markClean(),
  };
}
