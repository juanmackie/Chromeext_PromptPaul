/** @fileoverview Options page composition root: wires dirty tracking, profile and connection controllers, and all section handlers in one place. @module OptionsPage */
import { loadingManager } from '../../loadingManager.js';
import { setupThemeToggle } from '../../themeUtils.js';
import { initOptionsTabs } from './OptionsUI.js';
import { setupDirtyTracking } from './OptionsDirty.js';
import { setupSetupStatus } from './OptionsSetupStatus.js';
import { setupConnectionHandlers } from './OptionsConnection.js';
import { setupProfileHandlers } from './OptionsProfileUI.js';
import { setupPrivacyHandlers } from './OptionsPrivacy.js';
import { setupGroundingHandlers } from './OptionsGrounding.js';
import { setupNotchHandlers, setupPageActionHandlers } from './OptionsPreferences.js';
import { setupBackupHandlers } from './OptionsBackup.js';
import { setupSyncHandlers } from './OptionsSync.js';
import { setupInstructionHandlers } from './OptionsInstructions.js';
import { setupToolHandlers } from './OptionsTools.js';
import { setupSkillHandlers } from './OptionsSkills.js';
import { setupMemoryHandlers } from './OptionsMemory.js';
import { setupRecentWorkHandlers } from './OptionsRecentWork.js';
import { showStatus } from './OptionsDom.js';
import {
  OPTIONS_STARTUP_LOCAL_KEYS,
  preloadLocal,
  installOptionsFlushListeners,
  createLocalStorageAdapter,
} from './OptionsStorage.js';
export function initializeOptionsPage({
  getVoiceInputSettings,
  setVoiceInputSettings,
  isMicrophonePermissionDenied,
  isMicrophonePermissionDismissed,
}) {
  void preloadLocal(OPTIONS_STARTUP_LOCAL_KEYS);
  installOptionsFlushListeners();
  const storage = createLocalStorageAdapter();
  initOptionsTabs();
  const themeReady = setupThemeToggle(document.getElementById('themePreference'));
  const startSections = () => {
    const setupStatus = setupSetupStatus();
    const dirty = setupDirtyTracking({
      onConnectionChange: (isDirty) => {
        setupStatus.setConnectionDirty(isDirty);
        if (isDirty) setupStatus.refresh();
      },
    });
    let profilesController;
    const connection = setupConnectionHandlers({
      reloadOptions: () => profilesController?.loadOptions?.(),
      refreshSetupStatus: setupStatus.refresh,
      markConnectionTrackerClean: dirty.markConnectionTrackerClean,
    });
    profilesController = setupProfileHandlers({
      connection,
      refreshSetupStatus: setupStatus.refresh,
      hasUnsavedChanges: dirty.hasUnsavedChanges,
    });
    profilesController.loadOptions();
    setupStatus.refresh();
    document.getElementById('openChatButton').addEventListener('click', () => {
      try {
        chrome.sidePanel
          .open({ windowId: chrome.windows.WINDOW_ID_CURRENT })
          .catch((error) => showStatus('Could not open chat: ' + error.message, true));
      } catch (err) {
        showStatus('Could not open chat: ' + err.message, true);
      }
    });
    document.querySelectorAll('.help-tooltip[data-tooltip]').forEach((el) => {
      el.setAttribute('aria-label', el.getAttribute('data-tooltip'));
    });
    setupPrivacyHandlers({
      getVoiceInputSettings,
      setVoiceInputSettings,
      isMicrophonePermissionDenied,
      isMicrophonePermissionDismissed,
      markPrivacyTrackerClean: dirty.markPrivacyTrackerClean,
    });
    setupInstructionHandlers();
    setupToolHandlers({ setButtonLoading: loadingManager.setButtonLoading });
    setupSkillHandlers();
    setupBackupHandlers();
    setupSyncHandlers();
    setupGroundingHandlers({ markGroundingTrackerClean: dirty.markGroundingTrackerClean });
    setupPageActionHandlers({ markPageActionsTrackerClean: dirty.markPageActionsTrackerClean });
    setupNotchHandlers({ markNotchTrackerClean: dirty.markNotchTrackerClean });
    setupMemoryHandlers({
      container: document.getElementById('memoryManager'),
      loadingManager,
      storage,
    });
    setupRecentWorkHandlers({
      container: document.getElementById('recentWorkManager'),
      loadingManager,
      storage,
    });
  };
  if (themeReady && typeof themeReady.then === 'function') void themeReady.then(startSections);
  else startSections();
}
