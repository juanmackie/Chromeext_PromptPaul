/** @fileoverview Encrypted sync controls and status rendering for the Options page. @module OptionsSync */
const PASSPHRASE_MIN = 8;
const PASSPHRASE_MAX = 256;
const DEFAULT_SEND_ERROR = 'Could not contact the background service.';

function defaultSendMessage(message) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(message, (response) => {
        const lastError = chrome.runtime.lastError;
        if (lastError) {
          resolve({ success: false, error: lastError.message || DEFAULT_SEND_ERROR });
          return;
        }
        if (!response || typeof response !== 'object') {
          resolve({ success: false, error: DEFAULT_SEND_ERROR });
          return;
        }
        resolve(response);
      });
    } catch (error) {
      resolve({ success: false, error: error?.message || DEFAULT_SEND_ERROR });
    }
  });
}

function formatLastSync(timestamp) {
  if (typeof timestamp !== 'number' || !Number.isFinite(timestamp) || timestamp <= 0) {
    return 'not yet';
  }
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return 'not yet';
  return date.toLocaleString();
}

function formatBytesKb(bytesUsed) {
  const bytes =
    typeof bytesUsed === 'number' && Number.isFinite(bytesUsed) ? Math.max(0, bytesUsed) : 0;
  return (bytes / 1024).toFixed(1);
}

export function setupSyncHandlers({ sendMessage } = {}) {
  const statusEl = document.getElementById('syncStatusText');
  if (!statusEl) return;
  const passphraseEl = document.getElementById('syncPassphrase');
  const enableBtn = document.getElementById('syncEnableBtn');
  const nowBtn = document.getElementById('syncNowBtn');
  const disableBtn = document.getElementById('syncDisableBtn');
  const resetBtn = document.getElementById('syncResetBtn');
  const send = typeof sendMessage === 'function' ? sendMessage : defaultSendMessage;
  const busy = new Set();
  let enabled = false;

  function updateButtons() {
    if (enableBtn) enableBtn.disabled = enabled || busy.has('enable');
    if (nowBtn) nowBtn.disabled = !enabled || busy.has('now');
    if (disableBtn) disableBtn.disabled = !enabled || busy.has('disable');
    if (resetBtn) resetBtn.disabled = busy.has('reset');
  }

  function renderMessage(message) {
    statusEl.textContent = message;
  }

  function renderStatus(status) {
    enabled = status?.enabled === true;
    if (!enabled) {
      statusEl.textContent = 'Sync is off. Data stays on this device.';
      updateButtons();
      return;
    }
    const lastError = typeof status?.lastError === 'string' ? status.lastError : '';
    const errorSuffix = lastError ? ` Last error: ${lastError}` : '';
    if (!(typeof status.lastSyncAt === 'number' && status.lastSyncAt > 0)) {
      statusEl.textContent = `Sync is on and waiting for the first sync.${errorSuffix}`;
      updateButtons();
      return;
    }
    statusEl.textContent =
      `Sync is on. Last sync: ${formatLastSync(status.lastSyncAt)}. ` +
      `${formatBytesKb(status.bytesUsed)} KB used.${errorSuffix}`;
    updateButtons();
  }

  async function refreshStatus() {
    try {
      const response = await send({ action: 'syncStatus' });
      if (response?.success) renderStatus(response.status);
      else renderMessage(response?.error || DEFAULT_SEND_ERROR);
    } catch (_) {
      renderMessage(DEFAULT_SEND_ERROR);
    }
  }

  async function runAction(key, work) {
    if (busy.has(key)) return;
    busy.add(key);
    updateButtons();
    try {
      await work();
    } finally {
      busy.delete(key);
      updateButtons();
    }
  }

  async function handleEnable() {
    const passphrase = passphraseEl?.value ?? '';
    if (passphrase.length < PASSPHRASE_MIN || passphrase.length > PASSPHRASE_MAX) {
      renderMessage(`Passphrase must be ${PASSPHRASE_MIN} to ${PASSPHRASE_MAX} characters.`);
      return;
    }
    await runAction('enable', async () => {
      let response;
      try {
        response = await send({ action: 'syncEnable', passphrase });
      } catch (_) {
        renderMessage(DEFAULT_SEND_ERROR);
        return;
      }
      if (response?.success) {
        if (response.status?.enabled === true) {
          if (passphraseEl) passphraseEl.value = '';
          renderStatus(response.status);
          if (response.result?.error) renderMessage(response.result.error);
        } else {
          enabled = false;
          updateButtons();
          renderMessage(response.result?.error || response.error || 'Sync could not be enabled.');
        }
      } else {
        renderMessage(response?.error || 'Sync could not be enabled.');
      }
    });
  }

  async function handleSyncNow() {
    await runAction('now', async () => {
      let response;
      try {
        response = await send({ action: 'syncSyncNow' });
      } catch (_) {
        renderMessage(DEFAULT_SEND_ERROR);
        return;
      }
      if (!response?.success) {
        renderMessage(response?.error || DEFAULT_SEND_ERROR);
        return;
      }
      if (response.status) renderStatus(response.status);
      else await refreshStatus();
      if (response.result?.error) renderMessage(response.result.error);
    });
  }

  async function handleDisable() {
    if (!globalThis.confirm?.('Disable sync on this device? Existing browser sync data is kept.')) {
      return;
    }
    await runAction('disable', async () => {
      let response;
      try {
        response = await send({ action: 'syncDisable' });
      } catch (_) {
        renderMessage(DEFAULT_SEND_ERROR);
        return;
      }
      if (response?.success) {
        if (response.status) renderStatus(response.status);
        else await refreshStatus();
      } else {
        renderMessage(response?.error || DEFAULT_SEND_ERROR);
      }
    });
  }

  async function handleReset() {
    if (
      !globalThis.confirm?.(
        'Delete synced Prompt Paul data from browser sync and reset sync on this device? Other enabled devices can upload their data again.'
      )
    ) {
      return;
    }
    await runAction('reset', async () => {
      let response;
      try {
        response = await send({ action: 'syncReset' });
      } catch (_) {
        renderMessage(DEFAULT_SEND_ERROR);
        return;
      }
      if (response?.success) {
        if (response.status) renderStatus(response.status);
        else await refreshStatus();
      } else {
        renderMessage(response?.error || DEFAULT_SEND_ERROR);
      }
    });
  }

  enableBtn?.addEventListener('click', () => void handleEnable());
  nowBtn?.addEventListener('click', () => void handleSyncNow());
  disableBtn?.addEventListener('click', () => void handleDisable());
  resetBtn?.addEventListener('click', () => void handleReset());

  const onChanged = globalThis.chrome?.storage?.onChanged;
  if (typeof onChanged?.addListener === 'function') {
    onChanged.addListener((changes, area) => {
      if (area && area !== 'local') return;
      if (changes && Object.hasOwn(changes, 'ppSyncDevice')) void refreshStatus();
    });
  }

  void refreshStatus();
}
