/** @fileoverview Extension-page-only runtime message handlers for encrypted sync controls. @module syncMessages */
import { extensionOnly, respondAsync } from './messageUtils.js';

const EXTENSION_ONLY_ERROR = 'Sync controls must come from Prompt Paul.';
const PASSPHRASE_LENGTH_ERROR = 'Passphrase must be 8 to 256 characters.';

const statusHandler = (request, sender, d) =>
  respondAsync(d.sendResponse, d.syncRuntime.getStatus(), (status) => ({ success: true, status }));

const trackSyncEnabled = (d, status) => {
  if (status?.enabled !== true) return;
  try {
    Promise.resolve(d.trackFeatureUsed?.('sync')).catch(() => {});
  } catch (_) {
    /* best effort */
  }
};

const enableHandler = (request, sender, d) =>
  respondAsync(
    d.sendResponse,
    Promise.resolve().then(() => {
      if (typeof request?.passphrase !== 'string') throw new Error(PASSPHRASE_LENGTH_ERROR);
      return d.syncRuntime.enable(request.passphrase);
    }),
    ({ result, status }) => {
      trackSyncEnabled(d, status);
      return { success: true, result, status };
    }
  );

const disableHandler = (request, sender, d) =>
  respondAsync(d.sendResponse, d.syncRuntime.disable(), (status) => ({ success: true, status }));

const syncNowHandler = (request, sender, d) =>
  respondAsync(d.sendResponse, d.syncRuntime.syncNow(), ({ result, status }) => ({
    success: true,
    result,
    status,
  }));

const resetHandler = (request, sender, d) =>
  respondAsync(d.sendResponse, d.syncRuntime.reset(), (status) => ({ success: true, status }));

export const syncActionHandlers = {
  syncStatus: extensionOnly(statusHandler, EXTENSION_ONLY_ERROR),
  syncEnable: extensionOnly(enableHandler, EXTENSION_ONLY_ERROR),
  syncDisable: extensionOnly(disableHandler, EXTENSION_ONLY_ERROR),
  syncSyncNow: extensionOnly(syncNowHandler, EXTENSION_ONLY_ERROR),
  syncReset: extensionOnly(resetHandler, EXTENSION_ONLY_ERROR),
};
