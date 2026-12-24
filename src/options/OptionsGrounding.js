/** @fileoverview Web Search Grounding provider and key settings for Options. @module OptionsGrounding */
import * as ui from './OptionsUI.js';
import * as dom from './OptionsDom.js';
const MAX_EXA_KEY_LENGTH = 256;
const EXA_KEY_TOO_LONG = 'Exa API key must be 256 characters or fewer.';
const maskKey = (key) =>
  key.length > 8
    ? key.substring(0, 4) + '•'.repeat(key.length - 8) + key.substring(key.length - 4)
    : '•'.repeat(key.length);
export function setupGroundingHandlers({ markGroundingTrackerClean } = {}) {
  const $ = (id) => document.getElementById(id);
  const keyInput = $('braveSearchApiKey');
  const keyToggle = $('braveSearchKeyToggle');
  const keyRemove = $('braveSearchKeyRemove');
  const keyStatus = $('braveSearchKeyStatus');
  const exaKeyInput = $('exaSearchApiKey');
  const exaKeyToggle = $('exaSearchKeyToggle');
  const exaKeyRemove = $('exaSearchKeyRemove');
  const exaKeyStatus = $('exaSearchKeyStatus');
  const exaKeyError = $('exaSearchApiKeyError');
  const providerExa = $('searchProviderExa');
  const providerBrave = $('searchProviderBrave');
  const braveKeyGroup = $('braveKeyGroup');
  const exaKeyGroup = $('exaKeyGroup');
  const saveButton = $('saveGrounding');
  const renderProviderUI = (provider) => {
    braveKeyGroup.style.display = provider === 'brave' ? '' : 'none';
    exaKeyGroup.style.display = provider === 'exa' ? '' : 'none';
  };
  const readActiveProvider = () =>
    dom.getLocal(['searchProvider']).then((result) => {
      const provider = result.searchProvider === 'brave' ? 'brave' : 'exa';
      providerExa.checked = provider !== 'brave';
      providerBrave.checked = provider === 'brave';
      renderProviderUI(provider);
    });
  for (const radio of [providerExa, providerBrave]) {
    radio.addEventListener('change', () => {
      if (!radio.checked) return;
      dom.setLocal({ searchProvider: radio.value }).then(() => renderProviderUI(radio.value));
    });
  }
  const updateCredentialStatus = ({ key, input, statusEl, empty, placeholder }) =>
    dom.getLocal([key]).then((result) => {
      if (result[key]) {
        statusEl.textContent = '✓ Saved: ' + maskKey(result[key]);
        ui.applyCredentialMask(input, true);
      } else {
        statusEl.textContent = empty;
        ui.applyCredentialMask(input, false, placeholder);
      }
    });
  const updateKeyStatus = () =>
    updateCredentialStatus({
      key: 'braveSearchApiKey',
      input: keyInput,
      statusEl: keyStatus,
      empty: 'No key configured.',
      placeholder: 'Paste your Brave Search API key',
    });
  const updateExaKeyStatus = () =>
    updateCredentialStatus({
      key: 'exaSearchApiKey',
      input: exaKeyInput,
      statusEl: exaKeyStatus,
      empty: 'No key configured (keyless is fine).',
      placeholder: 'Optional: paste your Exa API key',
    });
  const setExaKeyTooLong = (error) => {
    exaKeyInput.classList.toggle('is-invalid', error);
    exaKeyError.textContent = error ? EXA_KEY_TOO_LONG : '';
  };
  const wireVisibilityToggle = (toggle, input) => {
    toggle.addEventListener('click', () => {
      const isPassword = input.type === 'password';
      input.type = isPassword ? 'text' : 'password';
      toggle.querySelector('.material-symbols-outlined').textContent = isPassword
        ? 'visibility_off'
        : 'visibility';
    });
  };
  wireVisibilityToggle(keyToggle, keyInput);
  wireVisibilityToggle(exaKeyToggle, exaKeyInput);
  exaKeyRemove.addEventListener('click', () => {
    dom
      .removeLocal('exaSearchApiKey')
      .then(() => {
        updateExaKeyStatus();
        dom.showStatus('Exa API key removed; keyless Exa is still available.');
      })
      .catch((error) => dom.showError('Failed to remove key: ' + error.message));
  });
  keyRemove.addEventListener('click', () => {
    dom
      .removeLocal('braveSearchApiKey')
      .then(
        () =>
          new Promise((resolve) => chrome.storage.local.set({ webSearchEnabled: false }, resolve))
      )
      .then(() => {
        updateKeyStatus();
        dom.showStatus('Brave Search API key removed and web grounding disabled.');
      })
      .catch((error) => dom.showError('Failed to remove key: ' + error.message));
  });
  saveButton.addEventListener('click', () => {
    const isBrave = providerBrave.checked || (!providerExa && !providerBrave);
    if (!isBrave) {
      if (exaKeyInput.value.trim().length > MAX_EXA_KEY_LENGTH) {
        setExaKeyTooLong(true);
        dom.showError('Exa API key is too long (max 256 characters).');
        ui.flashSaveFeedback(saveButton, true);
        return;
      }
      ui.runErrorAwareSave({
        button: saveButton,
        successMessage: 'Web search settings saved.',
        errorLabel: 'Failed to save search settings',
        notify: dom.showStatus,
        onSuccess: updateExaKeyStatus,
        markClean: markGroundingTrackerClean,
        write: () => {
          const typed = exaKeyInput.value.trim();
          if (typed) return dom.setLocal({ exaSearchApiKey: typed });
          if (exaKeyInput.dataset.configured === 'true') return Promise.resolve();
          return dom.removeLocal('exaSearchApiKey');
        },
      })();
      return;
    }
    const value = keyInput.value.trim();
    if (!value && keyInput.dataset.configured !== 'true') {
      dom.showError('Enter a Brave Search API key or remove the existing one.');
      ui.flashSaveFeedback(saveButton, true);
      return;
    }
    ui.runErrorAwareSave({
      button: saveButton,
      successMessage: 'Brave Search API key saved.',
      errorLabel: 'Failed to save Brave key',
      notify: dom.showStatus,
      onSuccess: updateKeyStatus,
      markClean: markGroundingTrackerClean,
      write: () => {
        const typed = keyInput.value.trim();
        return typed ? dom.setLocal({ braveSearchApiKey: typed }) : Promise.resolve();
      },
    })();
  });
  keyInput.addEventListener('input', () => {
    if (keyInput.dataset.configured === 'true') delete keyInput.dataset.configured;
    keyStatus.textContent = 'Unsaved changes. Click Save Web Search Settings.';
  });
  exaKeyInput.addEventListener('input', () => {
    if (exaKeyInput.dataset.configured === 'true') delete exaKeyInput.dataset.configured;
    setExaKeyTooLong(exaKeyInput.value.trim().length > MAX_EXA_KEY_LENGTH);
    exaKeyStatus.textContent = 'Unsaved changes. Click Save Web Search Settings.';
  });
  readActiveProvider()
    .then(updateKeyStatus)
    .then(updateExaKeyStatus)
    .then(() => markGroundingTrackerClean?.());
}
