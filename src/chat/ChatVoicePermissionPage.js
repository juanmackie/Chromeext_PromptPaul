/** @fileoverview Microphone permission request tab: grants voice input access from a full extension page. @module ChatVoicePermissionPage */
import {
  getVoiceInputSettings,
  isMicrophonePermissionDenied,
  isMicrophonePermissionDismissed,
  persistGrantedVoiceInputState,
} from './ChatVoice.js';
const DEFAULT_CLOSE_DELAY_MS = 1200;
function closePageTab() {
  try {
    if (typeof chrome !== 'undefined' && typeof chrome.tabs?.getCurrent === 'function') {
      chrome.tabs.getCurrent((tab) => {
        if (chrome.runtime?.lastError || tab?.id == null) {
          window.close();
          return;
        }
        chrome.tabs.remove(tab.id, () => {
          if (chrome.runtime?.lastError) window.close();
        });
      });
      return;
    }
  } catch (_) {
    /* fall through to window.close */
  }
  window.close();
}
export function initializeMicrophonePermissionPage({
  doc = document,
  nav = navigator,
  getSettings = () => getVoiceInputSettings({ propagateErrors: true }),
  persistGranted = persistGrantedVoiceInputState,
  closeTab = closePageTab,
  scheduleClose = (callback) => setTimeout(callback, DEFAULT_CLOSE_DELAY_MS),
} = {}) {
  const allowButton = doc.getElementById('allowMicButton');
  const closeButton = doc.getElementById('closeMicButton');
  const status = doc.getElementById('micPermissionStatus');
  const setStatus = (message, kind = 'info') => {
    if (!status) return;
    status.textContent = message;
    status.style.color =
      kind === 'error'
        ? 'var(--ext-destructive)'
        : kind === 'success'
          ? 'var(--ext-primary)'
          : 'var(--ext-muted-foreground)';
  };
  if (!nav.mediaDevices?.getUserMedia) {
    if (allowButton) allowButton.disabled = true;
    setStatus('Microphone access is not supported in this browser.', 'error');
  }
  let requesting = false;
  let granted = false;
  const requestMicrophoneAccess = async () => {
    if (requesting || granted) return;
    if (!nav.mediaDevices?.getUserMedia) {
      if (allowButton) allowButton.disabled = true;
      setStatus('Microphone access is not supported in this browser.', 'error');
      return;
    }
    requesting = true;
    if (allowButton) allowButton.disabled = true;
    try {
      let settings;
      try {
        settings = await getSettings();
      } catch (_) {
        setStatus(
          'Could not read Prompt Paul Settings. Close this tab and try voice input again.',
          'error'
        );
        return;
      }
      if (settings?.voiceInputEnabled === false) {
        setStatus(
          'Voice input is disabled in Prompt Paul Settings. Re-enable voice input there before allowing microphone access.',
          'error'
        );
        return;
      }
      setStatus('Waiting for microphone permission...', 'info');
      let stream;
      try {
        stream = await nav.mediaDevices.getUserMedia({ audio: true });
      } catch (error) {
        if (isMicrophonePermissionDismissed(error)) {
          setStatus(
            'Microphone permission prompt dismissed. Click Allow microphone to try again.',
            'info'
          );
        } else if (isMicrophonePermissionDenied(error)) {
          setStatus(
            'Microphone access is blocked. In Chrome extension settings, allow Microphone for Prompt Paul, then click Allow microphone again.',
            'error'
          );
        } else {
          setStatus(
            'Could not access the microphone: ' + (error?.message || String(error)),
            'error'
          );
        }
        return;
      }
      stream.getTracks().forEach((track) => track.stop());
      try {
        await persistGranted();
      } catch (_) {
        setStatus(
          'Microphone access was granted, but Prompt Paul could not save the setting. Click Allow microphone to retry.',
          'error'
        );
        return;
      }
      granted = true;
      if (allowButton) {
        allowButton.textContent = 'Microphone allowed';
        allowButton.disabled = true;
      }
      setStatus('Microphone access granted. Returning to Prompt Paul...', 'success');
      scheduleClose(closeTab);
    } finally {
      requesting = false;
      if (allowButton && !granted) allowButton.disabled = false;
    }
  };
  allowButton?.addEventListener('click', () => {
    void requestMicrophoneAccess();
  });
  closeButton?.addEventListener('click', () => closeTab());
  return { requestMicrophoneAccess, close: closeTab };
}
