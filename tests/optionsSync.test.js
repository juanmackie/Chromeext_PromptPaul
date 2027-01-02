import { afterEach, describe, expect, it, vi } from 'vitest';
import { setupSyncHandlers } from '../src/options/OptionsSync.js';

const settle = async (rounds = 5) => {
  for (let index = 0; index < rounds; index += 1) await Promise.resolve();
};

function makeElement(id) {
  return {
    id,
    textContent: '',
    value: '',
    disabled: false,
    listeners: {},
    addEventListener(type, listener) {
      (this.listeners[type] ||= []).push(listener);
    },
    async click() {
      for (const listener of this.listeners.click || []) await listener({ type: 'click' });
    },
  };
}

function setupDocument() {
  const elements = {
    syncStatusText: makeElement('syncStatusText'),
    syncPassphrase: makeElement('syncPassphrase'),
    syncEnableBtn: makeElement('syncEnableBtn'),
    syncNowBtn: makeElement('syncNowBtn'),
    syncDisableBtn: makeElement('syncDisableBtn'),
    syncResetBtn: makeElement('syncResetBtn'),
  };
  const document = {
    getElementById: vi.fn((id) => elements[id] ?? null),
  };
  vi.stubGlobal('document', document);
  return elements;
}

const OFF_STATUS = {
  enabled: false,
  lastSyncAt: 0,
  lastError: '',
  bytesUsed: null,
  conflictCount: 0,
};
const ON_STATUS = {
  enabled: true,
  lastSyncAt: 1700000000000,
  lastError: '',
  bytesUsed: 2048,
  conflictCount: 0,
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('setupSyncHandlers', () => {
  it('returns without wiring when the status element is missing', () => {
    vi.stubGlobal('document', { getElementById: vi.fn(() => null) });
    expect(setupSyncHandlers({ sendMessage: vi.fn() })).toBeUndefined();
  });

  it('renders off status and button enabled states', async () => {
    const els = setupDocument();
    const sendMessage = vi.fn(async () => ({ success: true, status: OFF_STATUS }));
    setupSyncHandlers({ sendMessage });
    await settle();
    expect(sendMessage).toHaveBeenCalledWith({ action: 'syncStatus' });
    expect(els.syncStatusText.textContent).toBe('Sync is off. Data stays on this device.');
    expect(els.syncEnableBtn.disabled).toBe(false);
    expect(els.syncNowBtn.disabled).toBe(true);
    expect(els.syncDisableBtn.disabled).toBe(true);
  });

  it('renders enabled status with last sync time, KB used, and bounded error', async () => {
    const els = setupDocument();
    const status = {
      ...ON_STATUS,
      lastError: 'Sync storage request failed.',
    };
    setupSyncHandlers({ sendMessage: vi.fn(async () => ({ success: true, status })) });
    await settle();
    expect(els.syncStatusText.textContent).toContain('Sync is on. Last sync: ');
    expect(els.syncStatusText.textContent).toContain('2.0 KB used.');
    expect(els.syncStatusText.textContent).toContain('Last error: Sync storage request failed.');
    expect(els.syncEnableBtn.disabled).toBe(true);
    expect(els.syncNowBtn.disabled).toBe(false);
    expect(els.syncDisableBtn.disabled).toBe(false);
  });

  it('renders the waiting message when enabled without a first sync', async () => {
    const els = setupDocument();
    const status = { ...ON_STATUS, lastSyncAt: 0, bytesUsed: null };
    setupSyncHandlers({ sendMessage: vi.fn(async () => ({ success: true, status })) });
    await settle();
    expect(els.syncStatusText.textContent).toBe('Sync is on and waiting for the first sync.');
  });

  it('validates passphrase length client-side without sending a message', async () => {
    const els = setupDocument();
    const sendMessage = vi.fn(async () => ({ success: true, status: OFF_STATUS }));
    setupSyncHandlers({ sendMessage });
    await settle();
    els.syncPassphrase.value = 'short';
    await els.syncEnableBtn.click();
    await settle();
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(els.syncStatusText.textContent).toBe('Passphrase must be 8 to 256 characters.');
    expect(els.syncPassphrase.value).toBe('short');

    els.syncPassphrase.value = 'a'.repeat(257);
    await els.syncEnableBtn.click();
    await settle();
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });

  it('enables sync, clears the passphrase input, and renders the returned status', async () => {
    const els = setupDocument();
    const sendMessage = vi.fn(async (message) => {
      if (message.action === 'syncStatus') return { success: true, status: OFF_STATUS };
      if (message.action === 'syncEnable')
        return { success: true, result: { ok: true }, status: { ...ON_STATUS, lastSyncAt: 0 } };
      return { success: false, error: 'unexpected' };
    });
    setupSyncHandlers({ sendMessage });
    await settle();
    els.syncPassphrase.value = 'correct horse battery staple';
    await els.syncEnableBtn.click();
    await settle();
    expect(sendMessage).toHaveBeenCalledWith({
      action: 'syncEnable',
      passphrase: 'correct horse battery staple',
    });
    expect(els.syncPassphrase.value).toBe('');
    expect(els.syncStatusText.textContent).toBe('Sync is on and waiting for the first sync.');
    expect(els.syncEnableBtn.disabled).toBe(true);
    expect(els.syncNowBtn.disabled).toBe(false);
  });

  it('keeps the passphrase input and shows the error when enabling fails', async () => {
    const els = setupDocument();
    const sendMessage = vi.fn(async (message) => {
      if (message.action === 'syncStatus') return { success: true, status: OFF_STATUS };
      if (message.action === 'syncEnable')
        return { success: false, error: 'Incorrect sync passphrase.' };
      return { success: false, error: 'unexpected' };
    });
    setupSyncHandlers({ sendMessage });
    await settle();
    els.syncPassphrase.value = 'wrong-passphrase-123';
    await els.syncEnableBtn.click();
    await settle();
    expect(els.syncPassphrase.value).toBe('wrong-passphrase-123');
    expect(els.syncStatusText.textContent).toBe('Incorrect sync passphrase.');
    expect(els.syncEnableBtn.disabled).toBe(false);
  });

  it('keeps the passphrase and shows the error when enable returns a failed result', async () => {
    const els = setupDocument();
    const sendMessage = vi.fn(async (message) => {
      if (message.action === 'syncStatus') return { success: true, status: OFF_STATUS };
      if (message.action === 'syncEnable')
        return {
          success: true,
          result: { ok: false, error: 'Sync storage request failed.' },
          status: OFF_STATUS,
        };
      return { success: false, error: 'unexpected' };
    });
    setupSyncHandlers({ sendMessage });
    await settle();
    els.syncPassphrase.value = 'correct horse battery staple';
    await els.syncEnableBtn.click();
    await settle();
    expect(els.syncPassphrase.value).toBe('correct horse battery staple');
    expect(els.syncStatusText.textContent).toBe('Sync storage request failed.');
    expect(els.syncEnableBtn.disabled).toBe(false);
  });

  it('disables the enable button and blocks double submits while in flight', async () => {
    const els = setupDocument();
    let releaseEnable;
    const sendMessage = vi.fn((message) => {
      if (message.action === 'syncStatus')
        return Promise.resolve({ success: true, status: OFF_STATUS });
      if (message.action === 'syncEnable') {
        return new Promise((resolve) => {
          releaseEnable = () => resolve({ success: true, result: { ok: true }, status: ON_STATUS });
        });
      }
      return Promise.resolve({ success: false, error: 'unexpected' });
    });
    setupSyncHandlers({ sendMessage });
    await settle();
    els.syncPassphrase.value = 'correct horse battery staple';
    const first = els.syncEnableBtn.click();
    await settle();
    expect(els.syncEnableBtn.disabled).toBe(true);
    await els.syncEnableBtn.click();
    expect(
      sendMessage.mock.calls.filter(([message]) => message.action === 'syncEnable')
    ).toHaveLength(1);
    releaseEnable();
    await first;
    await settle();
    expect(els.syncEnableBtn.disabled).toBe(true);
    expect(els.syncNowBtn.disabled).toBe(false);
  });

  it('shows syncNow result errors after refreshing status', async () => {
    const els = setupDocument();
    const status = {
      ...ON_STATUS,
      lastError: 'Sync data is too large for browser sync.',
    };
    const sendMessage = vi.fn(async (message) => {
      if (message.action === 'syncStatus') return { success: true, status };
      if (message.action === 'syncSyncNow') {
        return {
          success: true,
          result: { ok: false, error: 'Sync data is too large for browser sync.' },
          status,
        };
      }
      return { success: false, error: 'unexpected' };
    });
    setupSyncHandlers({ sendMessage });
    await settle();
    await els.syncNowBtn.click();
    await settle();
    expect(els.syncStatusText.textContent).toBe('Sync data is too large for browser sync.');
  });

  it('confirms before disabling and resetting sync', async () => {
    const els = setupDocument();
    const sendMessage = vi.fn(async (message) => {
      if (message.action === 'syncStatus') return { success: true, status: ON_STATUS };
      return { success: true, status: OFF_STATUS };
    });
    const confirm = vi.fn(() => false);
    vi.stubGlobal('confirm', confirm);
    setupSyncHandlers({ sendMessage });
    await settle();

    await els.syncDisableBtn.click();
    expect(confirm).toHaveBeenCalledWith(
      'Disable sync on this device? Existing browser sync data is kept.'
    );
    expect(sendMessage.mock.calls.some(([m]) => m.action === 'syncDisable')).toBe(false);

    confirm.mockReturnValue(true);
    await els.syncDisableBtn.click();
    await settle();
    expect(sendMessage).toHaveBeenCalledWith({ action: 'syncDisable' });
    expect(els.syncStatusText.textContent).toBe('Sync is off. Data stays on this device.');

    confirm.mockClear();
    await els.syncResetBtn.click();
    expect(confirm).toHaveBeenCalledWith(
      'Delete synced Prompt Paul data from browser sync and reset sync on this device? Other enabled devices can upload their data again.'
    );
    await settle();
    expect(sendMessage).toHaveBeenCalledWith({ action: 'syncReset' });
  });
});
