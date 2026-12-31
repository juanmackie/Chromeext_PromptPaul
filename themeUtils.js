/** @fileoverview Shared theme preference and system-theme utilities. @module themeUtils */
const THEME_PREFERENCES = Object.freeze(['light', 'dark', 'system']);
const SYSTEM_THEME_QUERY = '(prefers-color-scheme: dark)';
function normalizeThemePreference(preference, legacyDarkTheme = false) {
  if (THEME_PREFERENCES.includes(preference)) return preference;
  return legacyDarkTheme === true ? 'dark' : 'light';
}
function applyThemePreference(preference) {
  const normalizedPreference = normalizeThemePreference(preference);
  const isDark =
    normalizedPreference === 'system'
      ? window.matchMedia(SYSTEM_THEME_QUERY).matches
      : normalizedPreference === 'dark';
  const { documentElement: root, body } = document;
  root.setAttribute('data-theme-preference', normalizedPreference);
  root.setAttribute('data-theme', isDark ? 'dark' : 'light');
  root.setAttribute('data-bs-theme', isDark ? 'dark' : 'light');
  body.classList.toggle('dark-theme', isDark);
  const icon = document.getElementById('darkThemeIcon');
  if (icon) icon.textContent = isDark ? 'wb_sunny' : 'brightness_2';
  const highlightTheme = document.getElementById('highlight-theme');
  if (highlightTheme) {
    highlightTheme.href = isDark
      ? 'libs/highlight-github-dark.min.css'
      : 'libs/highlight-github.min.css';
  }
  window.dispatchEvent(
    new CustomEvent('themeChanged', {
      detail: { isDark, theme: isDark ? 'dark' : 'light', preference: normalizedPreference },
    })
  );
  return isDark;
}
export function setupThemeToggle(toggleElement) {
  if (!toggleElement) return Promise.resolve();
  const isSelect = toggleElement.tagName === 'SELECT';
  let currentPreference = 'light';
  const mediaQuery = window.matchMedia(SYSTEM_THEME_QUERY);
  function setPreference(preference, legacyDarkTheme = false) {
    currentPreference = normalizeThemePreference(preference, legacyDarkTheme);
    if (!isSelect) toggleElement.checked = applyThemePreference(currentPreference);
    else {
      toggleElement.value = currentPreference;
      applyThemePreference(currentPreference);
    }
  }
  const ready = new Promise((resolve) => {
    try {
      chrome.storage.sync.get({ darkTheme: false, themePreference: '' }, (result) => {
        try {
          setPreference(result.themePreference, result.darkTheme);
        } finally {
          resolve();
        }
      });
    } catch (_) {
      resolve();
    }
  });
  toggleElement.addEventListener('change', () => {
    const preference = isSelect
      ? normalizeThemePreference(toggleElement.value)
      : toggleElement.checked
        ? 'dark'
        : 'light';
    currentPreference = preference;
    chrome.storage.sync.set({ themePreference: preference, darkTheme: preference === 'dark' });
    applyThemePreference(preference);
  });
  mediaQuery.addEventListener('change', () => {
    if (currentPreference === 'system') applyThemePreference('system');
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'sync' || (!changes.themePreference && !changes.darkTheme)) return;
    const preference = changes.themePreference
      ? changes.themePreference.newValue
      : changes.darkTheme?.newValue;
    setPreference(preference, changes.darkTheme?.newValue);
  });
  return ready;
}
