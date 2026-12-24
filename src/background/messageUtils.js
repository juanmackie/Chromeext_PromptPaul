/** @fileoverview Shared background runtime utilities: constants, authorization, dispatch, storage maps, messaging, and response formatting. @module messageUtils */
export const NOTCH_MAX_SELECTION_CHARS = 20_000;
export const NOTCH_MAX_PAGE_CHARS = 200_000;
export const NOTCH_MAX_INSTRUCTION_CHARS = 20_000;
export const PENDING_PANEL_ACTION_KEY = 'pendingPanelAction';
export const INSTRUCTION_SOURCES = new Set(
  'custom_menu predefined_menu side_panel notch'.split(' ')
);
export const codedError = (message, code) => Object.assign(new Error(message), { code });
export const rejectUnauthorizedMessage = (send, error = 'Prompt Paul authorization is required.') =>
  reply(send, { success: false, error });
export const actionDispatcher = (handlers) => (request, sender, dependencies) => {
  const action = typeof request?.action === 'string' ? request.action : '';
  return Object.hasOwn(handlers, action) ? handlers[action](request, sender, dependencies) : null;
};
export function extensionOnly(handler, error) {
  return (request, sender, dependencies) =>
    dependencies.extensionPageSender
      ? handler(request, sender, dependencies)
      : dependencies.rejectUnauthorizedMessage(dependencies.sendResponse, error);
}
export function respondAsync(
  sendResponse,
  promiseOrValue,
  onSuccess = (value) => value,
  onError = (error) => failureResponse(error)
) {
  Promise.resolve(promiseOrValue)
    .then((value) => sendResponse(onSuccess(value)))
    .catch((error) => sendResponse(onError(error)));
  return true;
}
export function failureResponse(error, extra = {}) {
  const message = typeof error === 'string' ? error : error?.message || String(error);
  return { success: false, error: message, ...extra };
}
export const reply = (sendResponse, payload) => (sendResponse(payload), true);
export const replyFalse = (sendResponse, payload) => (sendResponse(payload), false);
export const replyFailure = (sendResponse, error, extra = {}) =>
  reply(sendResponse, failureResponse(error, extra));
export async function readStorageMap(area, key) {
  const value = (await area.get(key))?.[key];
  return value && typeof value === 'object' ? { ...value } : {};
}
export const writeStorageMap = (area, key, map) => area.set({ [key]: map });
export async function updateStorageMap(area, key, mutate) {
  const map = await readStorageMap(area, key);
  await mutate(map);
  await writeStorageMap(area, key, map);
}
function requestMessage(send) {
  return new Promise((resolve) => {
    const callback = (response) =>
      resolve({ response: response ?? null, error: chrome.runtime.lastError?.message || null });
    try {
      send(callback);
    } catch (error) {
      resolve({ response: null, error: error.message });
    }
  });
}
export const sendTabMessage = (tabId, message, { frameId } = {}) =>
  requestMessage((callback) =>
    Number.isInteger(frameId)
      ? chrome.tabs.sendMessage(tabId, message, { frameId }, callback)
      : chrome.tabs.sendMessage(tabId, message, callback)
  );
export const sendRuntimeMessage = (message) =>
  requestMessage((callback) => chrome.runtime.sendMessage(message, callback));
export function executeScript(options) {
  return new Promise((resolve) => {
    try {
      chrome.scripting.executeScript(options, (results) => {
        const lastError = chrome.runtime.lastError;
        resolve({
          error: lastError ? { message: lastError.message || '' } : null,
          results: results || [],
        });
      });
    } catch (error) {
      resolve({ error: { message: error?.message || '', name: error?.name }, results: null });
    }
  });
}
export function withTimeout(promise, timeoutMs, fallback) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(fallback), timeoutMs);
  });
  return Promise.race([Promise.resolve(promise).catch(() => fallback), timeout]).finally(() => {
    clearTimeout(timer);
  });
}
