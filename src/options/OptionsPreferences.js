/** @fileoverview Notch and page-action preference settings for Options. @module OptionsPreferences */
import { runErrorAwareSave } from './OptionsUI.js';
import * as dom from './OptionsDom.js';
import { setupPageActionSitePolicies } from './OptionsPageActions.js';
const NOTCH_PLACEMENTS = ['top', 'right', 'bottom', 'left'];
export function setupNotchHandlers({ markNotchTrackerClean } = {}) {
  const toggle = dom.byId('notchEnabledToggle');
  const placementSelect = dom.byId('notchPlacementSelect');
  const saveButton = dom.byId('saveNotch');
  const status = dom.byId('notchSaveStatus');
  dom.getLocal(['notchEnabled', 'notchPlacement']).then((result) => {
    toggle.checked = result.notchEnabled === true;
    placementSelect.value = NOTCH_PLACEMENTS.includes(result.notchPlacement)
      ? result.notchPlacement
      : 'top';
    status.textContent = toggle.checked ? 'Notch is on.' : 'Notch is off.';
    markNotchTrackerClean?.();
  });
  const markChanged = () => {
    status.textContent = 'Unsaved changes. Click Save Notch Settings.';
  };
  toggle.addEventListener('change', markChanged);
  placementSelect.addEventListener('change', markChanged);
  saveButton.addEventListener(
    'click',
    runErrorAwareSave({
      button: saveButton,
      successMessage: 'Notch settings saved.',
      errorLabel: 'Failed to save notch settings',
      notify: dom.showStatus,
      onSuccess: () => {
        status.textContent = toggle.checked ? 'Notch is on.' : 'Notch is off.';
      },
      markClean: markNotchTrackerClean,
      write: () =>
        dom.setLocal({
          notchEnabled: toggle.checked,
          notchPlacement: placementSelect.value || 'top',
        }),
    })
  );
}
export function setupPageActionHandlers({ markPageActionsTrackerClean } = {}) {
  setupPageActionSitePolicies({
    list: dom.byId('pageActionSitePoliciesList'),
    form: dom.byId('pageActionSitePolicyForm'),
    originInput: dom.byId('pageActionSitePolicyOrigin'),
    ruleInput: dom.byId('pageActionSitePolicyRule'),
    notify: dom.showStatus,
  });
  const toggle = dom.byId('pageActionsStrictMode');
  const saveButton = dom.byId('savePageActions');
  const status = dom.byId('pageActionsSaveStatus');
  dom.getLocal(['pageActionsStrictMode']).then((result) => {
    toggle.checked = result.pageActionsStrictMode === true;
    status.textContent = toggle.checked ? 'Strict mode is on.' : 'Autonomous mode is on.';
    markPageActionsTrackerClean?.();
  });
  toggle.addEventListener('change', () => {
    status.textContent = 'Unsaved changes. Click Save Page Action Settings.';
  });
  saveButton.addEventListener(
    'click',
    runErrorAwareSave({
      button: saveButton,
      successMessage: 'Page-action settings saved.',
      errorLabel: 'Failed to save page-action settings',
      notify: dom.showStatus,
      onSuccess: () => {
        status.textContent = toggle.checked ? 'Strict mode is on.' : 'Autonomous mode is on.';
      },
      markClean: markPageActionsTrackerClean,
      write: () => dom.setLocal({ pageActionsStrictMode: toggle.checked }),
    })
  );
}
