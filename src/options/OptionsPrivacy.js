/** @fileoverview Privacy consent, voice-input permission controls, and privacy settings save wiring for the Options page. @module OptionsPrivacy */
import * as ui from './OptionsUI.js';
import * as dom from './OptionsDom.js';
import {
  VOICE_INPUT_ENABLED_KEY,
  VOICE_INPUT_PERMISSION_STATE_KEY,
  VOICE_INPUT_PERMISSION_LAST_CHECKED_KEY,
} from '../utils/validation.js';
export async function persistPrivacySettings({
  analyticsConsent,
  analyticsActConsent,
  voiceInputEnabled,
  setLocal = dom.setLocal,
  removeLocal = dom.removeLocal,
  setVoiceInputSettings,
}) {
  const consent = analyticsConsent === true;
  await setLocal({
    analyticsConsent: consent,
    analyticsActConsent: analyticsActConsent === true,
  });
  if (!consent) {
    await removeLocal('analyticsInstance');
    await removeLocal('analyticsRotateAt');
  }
  await setVoiceInputSettings({ [VOICE_INPUT_ENABLED_KEY]: voiceInputEnabled === true });
}
const MIC_STATUS = {
  unsupported: ['Not supported in this browser', 'var(--ext-destructive)'],
  denied: ['Permission denied', 'var(--ext-destructive)'],
  off: ['Off', 'var(--ext-muted-foreground)'],
  granted: ['Permission granted', 'var(--ext-primary)'],
  pending: ['Not yet requested', 'var(--ext-muted-foreground)'],
};
export function setupPrivacyHandlers({
  getVoiceInputSettings,
  setVoiceInputSettings,
  isMicrophonePermissionDenied,
  isMicrophonePermissionDismissed,
  markPrivacyTrackerClean,
}) {
  const analyticsToggle = dom.byId('analyticsConsentToggle');
  const actToggle = dom.byId('actAnalyticsConsentToggle');
  const voiceToggle = dom.byId('voiceInputEnabledToggle');
  const testMicBtn = dom.byId('testMicPermissionBtn');
  const micStatus = dom.byId('micPermissionStatus');
  let baselinePending = 0;
  const settleBaseline = () => {
    baselinePending -= 1;
    if (baselinePending <= 0) markPrivacyTrackerClean();
  };
  const wireConsent = (toggle, storageKey) => {
    baselinePending += 1;
    dom.getLocal([storageKey]).then((res) => {
      toggle.checked =
        res && Object.prototype.hasOwnProperty.call(res, storageKey) ? !!res[storageKey] : false;
      settleBaseline();
    });
    toggle.addEventListener('change', () => {
      dom.showStatus('Privacy changes are pending. Click Save Privacy Settings.');
    });
  };
  wireConsent(analyticsToggle, 'analyticsConsent');
  wireConsent(actToggle, 'analyticsActConsent');
  const isSupported =
    !!(window.SpeechRecognition || window.webkitSpeechRecognition) &&
    !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
  const statusFor = (settings) => {
    let key = 'pending';
    if (!isSupported) key = 'unsupported';
    else if (settings.voiceInputPermissionState === 'denied') key = 'denied';
    else if (!settings.voiceInputEnabled) key = 'off';
    else if (settings.voiceInputPermissionState === 'granted') key = 'granted';
    const [text, color] = MIC_STATUS[key];
    return { text, color };
  };
  const renderControls = (settings, overrides = {}) => {
    const status = overrides.status || statusFor(settings);
    const isTesting = !!overrides.isTesting;
    voiceToggle.checked = !!settings.voiceInputEnabled;
    micStatus.textContent = status.text;
    micStatus.style.color = status.color;
    testMicBtn.disabled = isTesting || !isSupported || !settings.voiceInputEnabled;
    if (isTesting) testMicBtn.title = 'Requesting microphone access...';
    else if (!isSupported) testMicBtn.title = 'Voice input is not supported in this browser';
    else if (!settings.voiceInputEnabled)
      testMicBtn.title = 'Enable voice input to test microphone access';
    else testMicBtn.title = 'Request or verify microphone access';
  };
  const persist = (enabled, state) =>
    setVoiceInputSettings({
      [VOICE_INPUT_ENABLED_KEY]: enabled,
      [VOICE_INPUT_PERMISSION_STATE_KEY]: state,
      [VOICE_INPUT_PERMISSION_LAST_CHECKED_KEY]: Date.now(),
    });
  const refreshControls = async () => {
    const settings = await getVoiceInputSettings();
    renderControls(settings);
    return settings;
  };
  const testMicrophonePermission = async () => {
    const settings = await getVoiceInputSettings();
    if (!isSupported) return renderControls(settings);
    if (!settings.voiceInputEnabled) {
      renderControls(settings);
      return dom.showError('Enable voice input before testing microphone access.');
    }
    renderControls(settings, {
      status: { text: 'Testing...', color: 'var(--ext-muted-foreground)' },
      isTesting: true,
    });
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      stream.getTracks().forEach((track) => track.stop());
      await persist(true, 'granted');
      await refreshControls();
      dom.showStatus('Microphone permission granted.');
    } catch (error) {
      if (isMicrophonePermissionDismissed(error)) {
        await refreshControls();
        return dom.showInfo(
          'Microphone permission prompt dismissed. Click Test Microphone again to allow access.'
        );
      }
      if (isMicrophonePermissionDenied(error)) {
        await persist(false, 'denied');
        await refreshControls();
        return dom.showStatus(
          'Microphone access denied. Re-enable voice input here after updating the browser mic permission to try again.',
          true
        );
      }
      await refreshControls();
      micStatus.textContent = 'Test failed';
      micStatus.style.color = 'var(--ext-destructive)';
      dom.showError('Failed to test microphone: ' + error.message);
    }
  };
  baselinePending += 1;
  refreshControls().then(settleBaseline);
  voiceToggle.addEventListener('change', () => {
    dom.showStatus('Voice input changes are pending. Click Save Privacy Settings.');
  });
  const savePrivacyButton = dom.byId('savePrivacy');
  savePrivacyButton.addEventListener(
    'click',
    ui.runErrorAwareSave({
      button: savePrivacyButton,
      successMessage: 'Privacy settings saved.',
      errorLabel: 'Failed to save privacy settings',
      notify: dom.showStatus,
      onSuccess: () => {
        const status = dom.byId('privacySaveStatus');
        status.textContent = 'Privacy settings saved.';
      },
      markClean: markPrivacyTrackerClean,
      write: async () => {
        await persistPrivacySettings({
          analyticsConsent: analyticsToggle.checked,
          analyticsActConsent: actToggle.checked,
          voiceInputEnabled: voiceToggle.checked,
          setVoiceInputSettings,
        });
      },
    })
  );
  testMicBtn.addEventListener('click', testMicrophonePermission);
}
