/** @fileoverview Development-only diagnostics bridge for page content scripts. @module contentScriptDiagnostics */
(function installPromptPaulDevDiagnostics() {
  if (window.__PROMPT_PAUL_DEV_DIAGNOSTICS__) return;
  window.__PROMPT_PAUL_DEV_DIAGNOSTICS__ = true;
  const CONFIG_KEY = 'promptPaulDevDiagnosticsConfigV1';
  const MAX_MESSAGE_CHARS = 96 * 1024;
  const CONSOLE_LEVELS = ['debug', 'info', 'log', 'warn', 'error'];
  let enabled = false;
  let expiresAt = 0;
  function boundEntry(entry) {
    const originalChars = JSON.stringify(entry).length;
    if (originalChars <= MAX_MESSAGE_CHARS) return entry;
    return {
      ...entry,
      data: {
        truncated: true,
        originalChars,
        summary: {
          type: typeof entry.data,
          keys:
            entry.data && typeof entry.data === 'object'
              ? Object.keys(entry.data).slice(0, 40)
              : [],
        },
      },
    };
  }
  function applyConfig(config) {
    expiresAt = Number(config?.expiresAt || 0);
    enabled = config?.enabled === true && expiresAt > Date.now();
    window.dispatchEvent(
      new CustomEvent('promptPaulDevDiagnosticsConfig', { detail: { enabled, expiresAt } })
    );
  }
  function refresh() {
    const fallback = () => {
      chrome.runtime.sendMessage({ action: 'devDiagnosticsStatus' }, (response) => {
        if (!chrome.runtime.lastError) applyConfig(response);
      });
    };
    try {
      chrome.storage.session.get(CONFIG_KEY, (result) => {
        if (!chrome.runtime.lastError && result?.[CONFIG_KEY]) applyConfig(result[CONFIG_KEY]);
        else fallback();
      });
    } catch (_) {
      fallback();
    }
  }
  function trace(event, data = {}) {
    if (!enabled || expiresAt <= Date.now()) {
      enabled = false;
      return;
    }
    try {
      const entry = boundEntry({
        schemaVersion: 1,
        timestamp: Date.now(),
        context: 'content-script',
        event,
        data,
      });
      chrome.runtime.sendMessage({ action: 'devDiagnostic', entry }).catch(() => {});
    } catch (_) {} // eslint-disable-line no-empty
  }
  const eventError = (event) => ({
    message: event.message,
    filename: event.filename,
    line: event.lineno,
    column: event.colno,
    error: event.error,
  });
  window.__PROMPT_PAUL_DEV_TRACE__ = trace;
  window.addEventListener('promptPaulDevPageConsole', (event) => {
    trace('page_console', event.detail || {});
  });
  refresh();
  chrome.storage.onChanged?.addListener((changes, areaName) => {
    if (areaName === 'session' && changes[CONFIG_KEY]) refresh();
  });
  window.addEventListener('error', (event) => {
    trace('uncaught_error', eventError(event));
  });
  window.addEventListener('unhandledrejection', (event) => {
    trace('unhandled_rejection', { reason: event.reason });
  });
  for (const level of CONSOLE_LEVELS) {
    const original = console[level];
    if (typeof original !== 'function') continue;
    console[level] = (...args) => {
      original.apply(console, args);
      trace('page_console', { level, args });
    };
  }
})();
