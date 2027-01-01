/** @fileoverview Options Page entry for Prompt Paul Chrome Extension. @module options */
import {
  initializeDevDiagnostics,
  installDevErrorHandlers,
  recordDevDiagnostic,
} from './src/utils/devDiagnostics.js';
import { initializeOptionsPage } from './src/options/OptionsPage.js';
import { getLocal, setLocal } from './src/options/OptionsStorage.js';
import {
  getVoiceInputSettings,
  isMicrophonePermissionDenied,
  isMicrophonePermissionDismissed,
} from './src/chat/ChatVoice.js';
void initializeDevDiagnostics('options');
installDevErrorHandlers('options');
recordDevDiagnostic('options_loaded', {
  href: window.location.href,
  userAgent: navigator.userAgent,
});
document.addEventListener('DOMContentLoaded', () => {
  initializeOptionsPage({
    getVoiceInputSettings: (options = {}) =>
      getVoiceInputSettings({ ...options, readLocal: getLocal }),
    setVoiceInputSettings: setLocal,
    isMicrophonePermissionDenied,
    isMicrophonePermissionDismissed,
  });
});
