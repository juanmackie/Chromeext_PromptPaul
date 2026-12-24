import { MAX_IMPORTED_RECORDS } from './OptionsLimits.js';
import { normalizeProfileRecord } from '../utils/validation.js';
import { getHermesEndpoint } from '../utils/profileRouting.js';
import { escapeHtml } from '../utils/domSanitizer.js';
import * as defaults from './OptionsDefaults.js';
import { providerLabel } from './OptionsProfiles.js';
import * as dom from './OptionsDom.js';
function requestNewProfile(defaultName = 'New connection', defaultProvider = 'api') {
  return new Promise((resolve) => {
    const overlay = document.createElement('div');
    overlay.className = 'profile-name-dialog-overlay';
    overlay.innerHTML = `<div class="profile-name-dialog"><h3>Create connection profile</h3><label for="newProfileNameInput">Profile name</label><input id="newProfileNameInput" class="form-control" value="${escapeHtml(defaultName)}" /><label for="newProfileProviderInput" class="mt-3">Connection type</label><select id="newProfileProviderInput" class="form-select"><option value="api">API key / compatible endpoint</option><option value="codex">ChatGPT subscription</option><option value="hermes">Hermes Agent gateway</option></select><div class="profile-name-dialog-actions"><button type="button" class="btn btn-outline-secondary profile-name-cancel">Cancel</button><button type="button" class="btn btn-primary profile-name-confirm">Create</button></div></div>`;
    const input = overlay.querySelector('#newProfileNameInput');
    const providerInput = overlay.querySelector('#newProfileProviderInput');
    if (['api', 'codex', 'hermes'].includes(defaultProvider)) providerInput.value = defaultProvider;
    const finish = (value) => (overlay.remove(), resolve(value));
    document.body.appendChild(overlay);
    input.focus();
    input.select();
    overlay.querySelector('.profile-name-confirm').onclick = () =>
      finish({ name: input.value, provider: providerInput.value });
    overlay.querySelector('.profile-name-cancel').onclick = () =>
      finish({ name: '', provider: '' });
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') finish({ name: input.value, provider: providerInput.value });
      else if (event.key === 'Escape') finish({ name: '', provider: '' });
    });
    overlay.addEventListener('click', (event) => {
      if (event.target === overlay) finish({ name: '', provider: '' });
    });
  });
}
function syncDeleteProfileButtonState(selectedProfileId = null) {
  const select = document.getElementById('profileSelect');
  const deleteButton = document.getElementById('deleteProfileButton');
  if (!select || !deleteButton) return;
  const selectedId = selectedProfileId || select.value;
  deleteButton.disabled = selectedId === 'default' || selectedId === 'add_new_profile';
}
export function setupProfileHandlers({ connection, refreshSetupStatus, hasUnsavedChanges } = {}) {
  const profileSelect = document.getElementById('profileSelect');
  const addProfileButton = document.getElementById('addProfileButton');
  const deleteProfileButton = document.getElementById('deleteProfileButton');
  let setupDeepLinkApplied = false;
  let requestedSetupProvider = '';
  function populateProfileDropdown(profiles, selectedProfileId) {
    const defaultProfile = profiles.find((profile) => profile.id === 'default');
    const others = profiles
      .filter((profile) => profile.id !== 'default')
      .map(
        (profile) =>
          `<option value="${escapeHtml(profile.id)}">${escapeHtml(profile.name)} · ${providerLabel(profile.provider)}</option>`
      )
      .join('');
    profileSelect.innerHTML = `<option value="add_new_profile">+ Add New Profile...</option><option value="default">Default · ${providerLabel(defaultProfile?.provider || 'api')}</option>${others}`;
    profileSelect.value = selectedProfileId || 'default';
    syncDeleteProfileButtonState(profileSelect.value);
  }
  async function applySetupDeepLink() {
    if (setupDeepLinkApplied) return;
    const provider = new URLSearchParams(window.location.search).get('setup');
    if (!['api', 'codex', 'hermes'].includes(provider)) return;
    setupDeepLinkApplied = true;
    document.getElementById('connection')?.scrollIntoView({ block: 'start' });
    const result = await dom.getLocal(['profiles', 'lastSelectedProfileId']);
    const profiles = result.profiles || [];
    const lastSelectedProfileId = result.lastSelectedProfileId || 'default';
    const existing =
      profiles.find((profile) => profile.provider === provider) ||
      (provider === 'api' ? profiles.find((profile) => profile.id === 'default') : null);
    if (existing) {
      await dom.setLocal({ lastSelectedProfileId: existing.id });
      profileSelect.value = existing.id;
      profileSelect.dispatchEvent(new Event('change'));
      dom.showStatus(
        `Opened ${providerLabel(provider)} connection. Complete the fields, then save.`,
        false,
        true
      );
      return;
    }
    requestedSetupProvider = provider;
    profileSelect.dataset.cloneFromProfileId = lastSelectedProfileId;
    profileSelect.value = 'add_new_profile';
    profileSelect.dispatchEvent(new Event('change'));
  }
  async function loadOptions() {
    const result = await dom.getLocal(['profiles', 'lastSelectedProfileId']);
    const profiles = result.profiles || [];
    const lastSelectedProfileId = result.lastSelectedProfileId || 'default';
    if (!profiles.find((p) => p.id === 'default')) {
      const defaultProfile = {
        id: 'default',
        name: 'Default',
        provider: 'api',
        llmEndpoint: defaults.STARTER_OPENROUTER_ENDPOINT,
        apiKey: defaults.STARTER_OPENROUTER_API_KEY,
        modelName: defaults.STARTER_OPENROUTER_MODEL,
        systemPrompt: defaults.STARTER_SYSTEM_PROMPT,
        lastUpdated: new Date().toLocaleString(),
      };
      const normalized = normalizeProfileRecord(defaultProfile);
      if (normalized.valid) profiles.push(normalized.value);
      chrome.storage.local.set({ profiles }, () => {
        if (chrome.runtime.lastError)
          console.error('Options: Error saving default profile:', chrome.runtime.lastError);
      });
    }
    populateProfileDropdown(profiles, lastSelectedProfileId);
    connection.loadProfileSettings(lastSelectedProfileId);
    if (!setupDeepLinkApplied && window.location.search) setTimeout(applySetupDeepLink, 0);
  }
  addProfileButton.addEventListener('click', () => {
    requestedSetupProvider = '';
    profileSelect.dataset.cloneFromProfileId = profileSelect.value;
    profileSelect.value = 'add_new_profile';
    profileSelect.dispatchEvent(new Event('change'));
  });
  if (profileSelect) {
    profileSelect.addEventListener('change', async (event) => {
      const selectedProfileId = event.target.value;
      syncDeleteProfileButtonState(selectedProfileId);
      if (selectedProfileId === 'add_new_profile') {
        const choice = await requestNewProfile('New connection', requestedSetupProvider || 'api');
        requestedSetupProvider = '';
        if (!choice?.name || choice.name.trim() === '') {
          const res = await dom.getLocal(['lastSelectedProfileId']);
          profileSelect.value = res.lastSelectedProfileId || 'default';
          syncDeleteProfileButtonState(profileSelect.value);
          return;
        }
        const result = await dom.getLocal(['profiles', 'lastSelectedProfileId']);
        let profiles = result.profiles || [];
        const currentProfileId =
          profileSelect.dataset.cloneFromProfileId || result.lastSelectedProfileId || 'default';
        const currentProfile =
          profiles.find((p) => p.id === currentProfileId) ||
          profiles.find((p) => p.id === 'default') ||
          {};
        delete profileSelect.dataset.cloneFromProfileId;
        const newProfileId = 'profile_' + Date.now();
        const provider = choice.provider || 'api';
        const same = currentProfile.provider === provider;
        const endpoint = document.getElementById('llmEndpoint')?.value.trim() || '';
        const newProfile = {
          id: newProfileId,
          name: choice.name.trim(),
          provider,
          llmEndpoint: provider === 'api' && same ? endpoint || currentProfile.llmEndpoint : '',
          apiKey: '',
          modelName:
            provider === 'hermes'
              ? ''
              : same
                ? connection.selectedModelValue() || currentProfile.modelName
                : '',
          reasoningLevel:
            provider === 'codex' && same
              ? document.getElementById('reasoningLevel')?.value ||
                currentProfile.reasoningLevel ||
                ''
              : '',
          systemPrompt:
            document.getElementById('systemPrompt').value.trim() || currentProfile.systemPrompt,
          lastUpdated: new Date().toLocaleString(),
        };
        if (provider === 'hermes') {
          newProfile.hermesEndpoint = same ? endpoint || getHermesEndpoint(currentProfile) : '';
          newProfile.hermesProfile = same
            ? document.getElementById('hermesProfile')?.value.trim() ||
              currentProfile.hermesProfile ||
              ''
            : '';
          newProfile.hermesRemoteConfirmed =
            same && document.getElementById('hermesRemoteConfirmed')?.checked === true;
        }
        const normalized = normalizeProfileRecord(newProfile);
        if (!normalized.valid) {
          dom.showError(`Unable to create profile: ${normalized.error}`);
          return;
        }
        profiles.push(normalized.value);
        profiles = profiles.slice(0, MAX_IMPORTED_RECORDS);
        try {
          await dom.setLocal({ profiles, lastSelectedProfileId: newProfileId });
          loadOptions();
          profileSelect.value = newProfileId;
          syncDeleteProfileButtonState(newProfileId);
          connection.loadProfileSettings(newProfileId);
          dom.showStatus(
            `Profile "${newProfile.name}" created. Add its credentials, then save settings.`,
            false,
            true
          );
        } catch (error) {
          dom.showStatus(
            `Profile could not be created: ${error.message}. Your new-profile inputs were not saved.`,
            true,
            true
          );
          loadOptions();
        }
        return;
      }
      if (hasUnsavedChanges?.()) {
        const confirmSwitch = window.confirm(
          'You have unsaved changes in this Options section. Switch profiles and discard them?'
        );
        if (!confirmSwitch) {
          const res = await dom.getLocal(['lastSelectedProfileId']);
          profileSelect.value = res.lastSelectedProfileId || 'default';
          syncDeleteProfileButtonState(profileSelect.value);
          return;
        }
      }
      chrome.storage.local.set({ lastSelectedProfileId: selectedProfileId });
      connection.loadProfileSettings(selectedProfileId);
      refreshSetupStatus?.();
    });
  }
  deleteProfileButton?.addEventListener('click', async () => {
    const select = document.getElementById('profileSelect');
    if (!select) return dom.showError('Profile select dropdown not found.');
    const selectedProfileId = select.value;
    if (selectedProfileId === 'default')
      return dom.showError('The "Default" profile cannot be deleted.');
    if (selectedProfileId === 'add_new_profile')
      return dom.showError('Please select a profile to delete.');
    const result = await dom.getLocal(['profiles']);
    const profiles = result.profiles || [];
    const profileToDelete = profiles.find((p) => p.id === selectedProfileId);
    const profileName = profileToDelete ? profileToDelete.name : 'the selected profile';
    const confirmed = await dom.showConfirmModal(
      `Delete profile "${profileName}"? This cannot be undone.`,
      'Delete Profile',
      'Delete'
    );
    if (!confirmed) return;
    const updatedProfiles = profiles.filter((p) => p.id !== selectedProfileId);
    chrome.runtime.sendMessage(
      { action: 'hermesProfileDeleted', profileId: selectedProfileId },
      () => {
        chrome.storage.local.set(
          { profiles: updatedProfiles, lastSelectedProfileId: 'default' },
          () => {
            if (chrome.runtime.lastError) {
              console.error('Error deleting profile:', chrome.runtime.lastError);
              return dom.showError('Error deleting profile: ' + chrome.runtime.lastError.message);
            }
            dom.showStatus(
              `Profile "${profileName}" deleted successfully. Switched to Default profile.`,
              false,
              true
            );
            loadOptions();
          }
        );
      }
    );
  });
  return { loadOptions };
}
