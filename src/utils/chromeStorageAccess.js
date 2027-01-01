/** @fileoverview Callback-to-promise wrappers around chrome.storage areas.
 * @module chromeStorageAccess */
const runtimeError = () => (typeof chrome !== 'undefined' ? chrome.runtime?.lastError : null);
export function storageGet(storage, keys) {
  return new Promise((resolve, reject) => {
    try {
      storage.get(keys, (result) => {
        const error = runtimeError();
        if (error) reject(new Error(error.message));
        else resolve(result || {});
      });
    } catch (error) {
      reject(error);
    }
  });
}
export function storageSet(storage, value) {
  return new Promise((resolve, reject) => {
    try {
      storage.set(value, () => {
        const error = runtimeError();
        if (error) reject(new Error(error.message));
        else resolve();
      });
    } catch (error) {
      reject(error);
    }
  });
}
export function storageRemove(storage, keys) {
  return new Promise((resolve, reject) => {
    try {
      if (typeof storage.remove !== 'function') {
        resolve();
        return;
      }
      storage.remove(keys, () => {
        const error = runtimeError();
        if (error) reject(new Error(error.message));
        else resolve();
      });
    } catch (error) {
      reject(error);
    }
  });
}
