/** @fileoverview Voice input button wiring, hands-free voice loop UI, and the */
/** @module ChatVoiceUi */
import { loadingManager } from '../../loadingManager.js';
import { getChatVoice } from './ChatLazy.js';
import { createVoiceLoop, describeVoiceLoopState, getHandsFreeEnabled } from './ChatVoiceLoop.js';
import { speakText, stopSpeaking } from './ChatSpeech.js';
const VOICE_TOGGLE_DEBOUNCE_MS = 500;
const HANDS_FREE_DISABLED_TITLES = {
  disabled: 'Voice input is disabled in Options',
  denied: 'Microphone permission is denied',
};
export function createVoiceUiController(chat) {
  const { refs, streamState } = chat;
  let errandArmed = false;
  let refreshHandsFreeAvailability = () => {};
  function setErrandArmed(next) {
    errandArmed = Boolean(next);
    const button = document.getElementById('errand-toggle-button');
    if (!button) return;
    button.setAttribute('aria-pressed', String(errandArmed));
    button.classList.toggle('active', errandArmed);
    button.title = errandArmed
      ? 'Next task runs as a background errand in a separate tab. Click to cancel.'
      : 'Run the next task as a background errand in a separate tab';
  }
  function setupErrandToggle() {
    const button = document.getElementById('errand-toggle-button');
    if (!button) return;
    setErrandArmed(false);
    button.addEventListener('click', () => {
      const next = !errandArmed;
      setErrandArmed(next);
      loadingManager.showToast(
        next
          ? 'Errand armed: the next task runs in a background tab while you keep working.'
          : 'Errand cancelled.',
        'info'
      );
      if (next) refs.userInput.focus();
    });
  }
  function setupHandsFreeVoice(voice) {
    const handsFreeButton = document.getElementById('hands-free-toggle-button');
    const updateUi = (snapshot) => {
      if (!handsFreeButton) return;
      const view = describeVoiceLoopState(snapshot);
      handsFreeButton.setAttribute('aria-pressed', view.ariaPressed);
      handsFreeButton.setAttribute('aria-label', view.label);
      if (!handsFreeButton.disabled) handsFreeButton.title = view.statusText || view.label;
      handsFreeButton.classList.toggle('active', snapshot.enabled === true);
    };
    const enableIfPreferred = () =>
      getHandsFreeEnabled().then((enabled) => {
        if (enabled && !handsFreeButton?.disabled && !chat.voiceLoopManager.getSnapshot().enabled)
          void chat.voiceLoopManager.toggleHandsFree(true);
      });
    refreshHandsFreeAvailability = () => {
      if (!handsFreeButton) return;
      let reason = null;
      try {
        reason =
          typeof voice.getVoiceToggleDisabledReason === 'function'
            ? voice.getVoiceToggleDisabledReason()
            : null;
      } catch (_) {
        /* ignore */
      }
      handsFreeButton.disabled = Boolean(reason);
      if (!reason) {
        if (chat.voiceLoopManager) updateUi(chat.voiceLoopManager.getSnapshot());
        return;
      }
      handsFreeButton.title =
        HANDS_FREE_DISABLED_TITLES[reason] || 'Voice input is not supported in this browser';
      if (chat.voiceLoopManager?.getSnapshot().enabled) chat.voiceLoopManager.stop();
    };
    refreshHandsFreeAvailability();
    chat.voiceLoopManager = createVoiceLoop({
      listenOnce: voice.listenOnce,
      speakText,
      stopSpeaking,
      sendInstruction: async (transcript) => {
        if (chat.isResponseBusy()) throw new Error('A response is already running');
        if (!refs.userInput || refs.userInput.disabled)
          throw new Error('Chat input is unavailable');
        refs.userInput.value = transcript;
        refs.userInput.dispatchEvent(new Event('input', { bubbles: true }));
        await chat.sendMessage();
        if (!streamState.getRunId() && !chat.hasLiveStreamingRun())
          throw new Error('Voice instruction was not sent');
      },
      onStopCommand: () => {
        stopSpeaking();
        if (chat.isResponseBusy?.()) void Promise.resolve(chat.stopApiRequest?.()).catch(() => {});
      },
      onStateChange: updateUi,
    });
    updateUi(chat.voiceLoopManager.getSnapshot());
    refreshHandsFreeAvailability();
    handsFreeButton?.addEventListener('click', () => {
      void chat.voiceLoopManager?.toggleHandsFree();
    });
    if (!handsFreeButton?.disabled) void enableIfPreferred();
  }
  const voiceToggleButton = document.getElementById('voice-toggle-button');
  if (voiceToggleButton) {
    let lastVoiceToggleTime = 0;
    voiceToggleButton.addEventListener('click', async () => {
      const now = Date.now();
      if (now - lastVoiceToggleTime < VOICE_TOGGLE_DEBOUNCE_MS) return;
      lastVoiceToggleTime = now;
      const voice = await getChatVoice();
      voice.toggleVoiceInput(voiceToggleButton, refs.userInput);
    });
  }
  getChatVoice().then(async (voice) => {
    try {
      await voice.syncVoiceInputSettings();
    } catch (_) {
      /* ignore */
    }
    voice.updateVoiceToggleButtonState(voiceToggleButton);
    setupHandsFreeVoice(voice);
    window.addEventListener('beforeunload', () => {
      if (voice.getIsListening()) voice.stopVoiceInput(voiceToggleButton, refs.userInput);
      chat.voiceLoopManager?.dispose?.();
    });
    chrome.storage.onChanged.addListener(async (changes, area) => {
      if (area !== 'local') return;
      const voiceChanged = Boolean(changes.voiceInputEnabled || changes.voiceInputPermissionState);
      const handsFreeChanged = Boolean(changes.handsFreeVoiceEnabled && chat.voiceLoopManager);
      if (voiceChanged) {
        await voice.syncVoiceInputSettings().catch(() => {});
        voice.updateVoiceToggleButtonState(voiceToggleButton);
        refreshHandsFreeAvailability();
      }
      const button = document.getElementById('hands-free-toggle-button');
      if (handsFreeChanged) {
        const enabled = changes.handsFreeVoiceEnabled.newValue === true;
        if (enabled === chat.voiceLoopManager.getSnapshot().enabled) return;
        if (enabled && button?.disabled) return;
        void chat.voiceLoopManager.toggleHandsFree(enabled);
        return;
      }
      if (
        voiceChanged &&
        button &&
        !button.disabled &&
        chat.voiceLoopManager &&
        !chat.voiceLoopManager.getSnapshot().enabled
      )
        getHandsFreeEnabled().then((enabled) => {
          if (enabled && !button.disabled && !chat.voiceLoopManager.getSnapshot().enabled)
            void chat.voiceLoopManager.toggleHandsFree(true);
        });
    });
  });
  setupErrandToggle();
  return { isErrandArmed: () => errandArmed, setErrandArmed };
}
