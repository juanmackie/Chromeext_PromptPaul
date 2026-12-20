/**
 * @fileoverview Side-panel guided provider setup. Shows clear API, Codex, and
 * Hermes connection paths that open the existing Options connection flow, a
 * user-initiated safe connection check before chatting, and page-aware
 * suggestions driven only by the active tab's origin and title. Never reads or
 * displays provider credentials, and never verifies automatically.
 * @module ChatSetupGuide
 */

import { isProfileUsable, resolvePreferredProfile } from '../utils/profileRouting.js';

export const SETUP_PATHS = Object.freeze([
  {
    provider: 'api',
    label: 'API',
    title: 'API connection',
    description: 'Use an OpenRouter or compatible API endpoint with your own API key and model.',
    actionLabel: 'Set up API',
  },
  {
    provider: 'codex',
    label: 'Codex',
    title: 'ChatGPT subscription',
    description: 'Sign in with your ChatGPT subscription to use Codex models.',
    actionLabel: 'Set up Codex',
  },
  {
    provider: 'hermes',
    label: 'Hermes',
    title: 'Hermes gateway',
    description: 'Connect a Hermes Agent gateway URL, with an optional profile and key.',
    actionLabel: 'Set up Hermes',
  },
]);

const PROVIDER_LABELS = Object.freeze({
  api: 'API',
  codex: 'Codex',
  hermes: 'Hermes',
});

/**
 * Human label for a provider key.
 * @param {string} provider
 * @returns {string}
 */
export function providerLabel(provider) {
  return PROVIDER_LABELS[String(provider || '').toLowerCase()] || 'API';
}

/**
 * Normalize active-tab metadata into the small bounded shape the guide uses.
 * Only ordinary web tabs produce suggestions; internal, extension, store, and
 * unparseable pages are ignored.
 * @param {{url?: string, title?: string}} [tab]
 * @returns {{url: string, title: string, host: string}|null}
 */
export function normalizeTabSummary(tab) {
  const rawUrl = typeof tab?.url === 'string' ? tab.url.trim() : '';
  if (!rawUrl) return null;
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch (_) {
    return null;
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) return null;
  const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
  if (parsed.hostname === 'chromewebstore.google.com' || host === 'chrome.google.com') return null;
  const title = String(tab?.title || '')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, 160);
  return { url: parsed.href.slice(0, 2048), title, host: host.slice(0, 160) };
}

function pageNoun(host, title = '') {
  const lowerTitle = title.toLowerCase();
  if (host.endsWith('github.com')) return 'repository';
  if (host === 'mail.google.com' || host === 'gmail.com') return 'email';
  if (host.endsWith('youtube.com') || host === 'youtu.be') return 'video';
  if (host.startsWith('docs.google.com') || host.endsWith('notion.site')) return 'document';
  if (host.endsWith('reddit.com')) return 'thread';
  if (host.endsWith('linkedin.com')) return 'profile';
  if (host.endsWith('arxiv.org')) return 'paper';
  if (/\b(pull request|issue|repository)\b/.test(lowerTitle)) return 'repository';
  return 'page';
}

/**
 * Build bounded page-aware suggestions for the current tab. The list contains
 * no page content and runs no extraction or provider request.
 * @param {{url?: string, title?: string, host?: string}|null} tabSummary
 * @returns {Array<{id: string, label: string, title: string}>}
 */
export function buildPageSuggestions(tabSummary) {
  if (!tabSummary?.url) return [];
  const host = String(tabSummary.host || '').toLowerCase();
  const noun = pageNoun(host, tabSummary.title || '');
  return [
    {
      id: 'page-summarize',
      label: `Summarize this ${noun}`,
      title: `Load this page and run its Summary action`,
    },
    {
      id: 'ask-page',
      label: `Ask about this ${noun}`,
      title: `Attach this page to the composer so you can ask about it`,
    },
    {
      id: 'act-page',
      label: 'Act on this page',
      title: 'Enable bounded page actions for this browser session',
    },
  ];
}

/**
 * Safe, credential-free description of a profile for the side panel.
 * @param {object|null} profile
 * @returns {{provider: string, providerLabel: string, modelName: string, host: string, usable: boolean, summary: string}|null}
 */
export function describeConnection(profile) {
  if (!profile || typeof profile !== 'object') return null;
  const provider = ['api', 'codex', 'hermes'].includes(profile.provider) ? profile.provider : 'api';
  const endpoint =
    provider === 'hermes'
      ? String(profile.hermesEndpoint || profile.llmEndpoint || '').trim()
      : String(profile.llmEndpoint || '').trim();
  let host;
  try {
    host = new URL(endpoint).hostname.slice(0, 120);
  } catch (_) {
    host = '';
  }
  const modelName = String(profile.modelName || '')
    .trim()
    .slice(0, 120);
  const usable = isProfileUsable(profile);
  const label = providerLabel(provider);
  const summary = usable
    ? `${label}${modelName ? ` · ${modelName}` : ''}${host ? ` via ${host}` : ''}`
    : `${label} profile is incomplete`;
  return { provider, providerLabel: label, modelName, host, usable, summary };
}

/**
 * Format the background connection-check response without exposing secrets or
 * full endpoint paths.
 * @param {object} [response]
 * @returns {{ok: boolean, message: string}}
 */
export function formatVerificationResult(response = {}) {
  if (response?.success === true && response?.result?.connected === true) {
    const provider = providerLabel(response.result.provider);
    const modelName = String(response.result.modelName || '').slice(0, 120);
    const host = String(response.result.endpointHost || '').slice(0, 120);
    let message = `Verified ${provider}${modelName ? ` · ${modelName}` : ''}${host ? ` via ${host}` : ''}. Ready to chat.`;
    if (response.result.healthWarning) {
      message += ` Gateway note: ${String(response.result.healthWarning).slice(0, 160)}`;
    }
    if (response.result.provider === 'hermes' && response.result.clientToolsAvailable === false) {
      message += ' Act client tools are not advertised by this gateway.';
    }
    return { ok: true, message };
  }
  const error = String(response?.error || 'The provider did not respond.').slice(0, 200);
  return { ok: false, message: `Connection check failed: ${error}` };
}

function readProfiles(storage) {
  return new Promise((resolve) => {
    if (!storage?.get) {
      resolve({ profiles: [], lastSelectedProfileId: 'default' });
      return;
    }
    try {
      storage.get(['profiles', 'lastSelectedProfileId'], (result) => {
        const error = typeof chrome !== 'undefined' ? chrome.runtime?.lastError : null;
        if (error) resolve({ profiles: [], lastSelectedProfileId: 'default' });
        else resolve(result || {});
      });
    } catch (_) {
      resolve({ profiles: [], lastSelectedProfileId: 'default' });
    }
  });
}

/**
 * Stable, non-reversible identity for the connection a verification checked.
 * Includes the credential so a same-id edit invalidates an old result, but
 * returns only a digest: the key itself is never rendered or exposed.
 * @param {object|null} profile
 * @returns {string}
 */
function profileConnectionKey(profile) {
  if (!profile || typeof profile !== 'object') return '';
  const fields = [
    profile.provider,
    profile.llmEndpoint,
    profile.hermesEndpoint,
    profile.hermesProfile,
    profile.modelName,
    profile.apiKey,
    profile.reasoningLevel,
    profile.systemPrompt,
  ];
  let hash = 2166136261;
  for (const field of fields) {
    const text = String(field ?? '');
    for (let index = 0; index < text.length; index += 1) {
      hash ^= text.charCodeAt(index);
      hash = Math.imul(hash, 16777619);
    }
    hash ^= 0x1f;
    hash = Math.imul(hash, 16777619);
  }
  return `${String(profile.id || '')}:${(hash >>> 0).toString(16)}`;
}

function queryActiveTab(tabs) {
  return new Promise((resolve) => {
    if (!tabs?.query) {
      resolve(null);
      return;
    }
    try {
      tabs.query({ active: true, currentWindow: true }, (results) => {
        const error = typeof chrome !== 'undefined' ? chrome.runtime?.lastError : null;
        if (error) resolve(null);
        else resolve(Array.isArray(results) ? results[0] || null : null);
      });
    } catch (_) {
      resolve(null);
    }
  });
}

function runtimeMessage(payload) {
  return new Promise((resolve) => {
    if (typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) {
      resolve({ success: false, error: 'The extension runtime is unavailable.' });
      return;
    }
    try {
      chrome.runtime.sendMessage(payload, (response) => {
        if (chrome.runtime.lastError) {
          resolve({
            success: false,
            error: chrome.runtime.lastError.message || 'The background worker did not answer.',
          });
          return;
        }
        resolve(response || { success: false, error: 'The background worker returned no answer.' });
      });
    } catch (error) {
      resolve({ success: false, error: error?.message || 'The runtime message failed.' });
    }
  });
}

/**
 * Initialize the side-panel setup guide. The guide stays hidden once a usable
 * profile exists unless the user opens it or a setup failure reveals it.
 * @param {object} options
 * @param {HTMLElement} [options.container] - Guide element (#setup-guide).
 * @param {HTMLElement} [options.toggleButton] - Show/hide control.
 * @param {Function} [options.onSuggestion] - Called with a suggestion descriptor.
 * @param {object} [options.storage] - chrome.storage.local (injectable for tests).
 * @param {object} [options.tabs] - chrome.tabs (injectable for tests).
 * @param {Function} [options.sendMessage] - Runtime message sender override.
 * @returns {{refresh: Function, reveal: Function, getState: Function, verify: Function}}
 */
export function initChatSetupGuide({
  container = document.getElementById('setup-guide'),
  toggleButton = document.getElementById('setup-guide-toggle'),
  onSuggestion = null,
  storage = typeof chrome !== 'undefined' ? chrome.storage?.local : null,
  tabs = typeof chrome !== 'undefined' ? chrome.tabs : null,
  sendMessage = runtimeMessage,
} = {}) {
  if (!container) {
    return {
      refresh: async () => {},
      reveal: () => {},
      getState: () => ({}),
      verify: async () => {},
    };
  }
  let guideOpen = false;
  let userToggled = false;
  let usableProfile = null;
  let tabSummary = null;
  let verification = { profileId: '', state: 'idle', message: '' };
  // Connection identity behind the displayed verification. Kept outside the
  // public state so a credential edit can invalidate a result without the
  // credential (or a reversible encoding of it) ever reaching the UI.
  let verificationKey = '';
  let verificationSequence = 0;
  let requestedNote = '';
  let refreshSequence = 0;

  function rerender() {
    container.hidden = !guideOpen;
    if (toggleButton) {
      toggleButton.textContent = guideOpen ? 'Hide setup' : 'Setup & verify';
      toggleButton.setAttribute('aria-expanded', String(guideOpen));
    }
    container.replaceChildren();

    const heading = document.createElement('strong');
    heading.className = 'setup-guide-heading';
    heading.textContent = usableProfile ? 'Connection' : 'Connect Prompt Paul';
    container.appendChild(heading);

    const intro = document.createElement('p');
    intro.className = 'setup-guide-intro';
    intro.textContent = usableProfile
      ? `Current profile: ${describeConnection(usableProfile)?.summary || 'configured'}.`
      : 'Choose how to connect. Your draft stays in the composer while you set up.';
    container.appendChild(intro);

    if (requestedNote) {
      const note = document.createElement('p');
      note.className = 'setup-guide-note';
      note.setAttribute('role', 'status');
      note.textContent = requestedNote;
      container.appendChild(note);
    }

    if (usableProfile) {
      const actions = document.createElement('div');
      actions.className = 'setup-guide-actions';
      const verifyButton = document.createElement('button');
      verifyButton.type = 'button';
      verifyButton.id = 'setup-verify-button';
      verifyButton.className = 'ext-btn ext-btn--sm ext-btn--primary';
      verifyButton.textContent =
        verification.state === 'checking' ? 'Checking…' : 'Verify connection';
      verifyButton.disabled = verification.state === 'checking';
      verifyButton.title =
        'Run one safe connection check using the saved profile (no chat message is sent)';
      verifyButton.addEventListener('click', () => void verify());
      actions.appendChild(verifyButton);
      container.appendChild(actions);
      if (verification.message) {
        const status = document.createElement('p');
        status.id = 'setup-verification';
        status.className =
          `setup-verification ${verification.state === 'ok' ? 'is-ok' : verification.state === 'error' ? 'is-error' : ''}`.trim();
        status.setAttribute('role', 'status');
        status.textContent = verification.message;
        container.appendChild(status);
      }
    }

    const paths = document.createElement('div');
    paths.className = 'setup-paths';
    for (const path of SETUP_PATHS) {
      const card = document.createElement('div');
      card.className = 'setup-path';
      card.dataset.setupProvider = path.provider;
      const title = document.createElement('strong');
      title.textContent = path.title;
      const description = document.createElement('p');
      description.textContent = path.description;
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'ext-btn ext-btn--sm ext-btn--outline setup-path-button';
      button.dataset.setupProvider = path.provider;
      button.textContent = path.actionLabel;
      button.title = `Open the existing ${path.label} connection flow in Options`;
      button.addEventListener('click', async () => {
        const response = await sendMessage({ action: 'openOptionsPage', setup: path.provider });
        if (
          !response?.success &&
          typeof chrome !== 'undefined' &&
          chrome.runtime?.openOptionsPage
        ) {
          chrome.runtime.openOptionsPage();
        }
      });
      card.append(title, description, button);
      paths.appendChild(card);
    }
    container.appendChild(paths);

    const suggestions = document.createElement('div');
    suggestions.className = 'setup-suggestions';
    if (tabSummary) {
      const pageLine = document.createElement('p');
      pageLine.className = 'setup-page-context';
      pageLine.textContent = `On this page: ${tabSummary.title || tabSummary.host}${tabSummary.title ? ` · ${tabSummary.host}` : ''}`;
      suggestions.appendChild(pageLine);
      const suggestionList = buildPageSuggestions(tabSummary);
      for (const suggestion of suggestionList) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'ext-chip setup-suggestion';
        button.dataset.suggestion = suggestion.id;
        button.textContent = suggestion.label;
        button.title = usableProfile
          ? suggestion.title
          : 'Connect a provider first, then try this suggestion';
        button.disabled = !usableProfile || typeof onSuggestion !== 'function';
        button.addEventListener('click', () => {
          if (typeof onSuggestion === 'function') void onSuggestion(suggestion);
        });
        suggestions.appendChild(button);
      }
    } else {
      const pageLine = document.createElement('p');
      pageLine.className = 'setup-page-context';
      pageLine.textContent = 'Open a web page for page-aware suggestions.';
      suggestions.appendChild(pageLine);
    }
    container.appendChild(suggestions);
  }

  async function verify() {
    if (!usableProfile || verification.state === 'checking') return;
    const profileId = String(usableProfile.id || '');
    const profileKey = profileConnectionKey(usableProfile);
    const sequence = ++verificationSequence;
    verification = { profileId, state: 'checking', message: '' };
    verificationKey = profileKey;
    rerender();
    const response = await sendMessage({ action: 'verifyProfileConnection', profileId });
    // A newer check, a profile switch, or an edit to the same profile's model,
    // endpoint, or credential supersedes this answer.
    if (sequence !== verificationSequence) return;
    if (!usableProfile || String(usableProfile.id || '') !== profileId) return;
    if (profileConnectionKey(usableProfile) !== profileKey) return;
    const formatted = formatVerificationResult(response);
    verification = {
      profileId,
      state: formatted.ok ? 'ok' : 'error',
      message: formatted.message,
    };
    if (formatted.ok) requestedNote = '';
    rerender();
  }

  async function refresh() {
    const sequence = ++refreshSequence;
    const profileResult = await readProfiles(storage);
    const profiles = Array.isArray(profileResult.profiles) ? profileResult.profiles : [];
    const selectedProfileId = profileResult.lastSelectedProfileId || 'default';
    const profile =
      resolvePreferredProfile({
        selectedProfile: profiles.find((entry) => entry.id === selectedProfileId),
        defaultProfile: profiles.find((entry) => entry.id === 'default'),
      }) || null;
    const activeTab = await queryActiveTab(tabs);
    if (sequence !== refreshSequence) return;
    const nextProfileId = String(profile?.id || '');
    if (usableProfile?.id !== nextProfileId || !usableProfile || !profile) {
      verification = { profileId: '', state: 'idle', message: '' };
      verificationKey = '';
    } else if (verificationKey && verificationKey !== profileConnectionKey(profile)) {
      // Same profile id, edited connection: discard the old result and any
      // in-flight check rather than showing it for the new settings.
      verification = { profileId: '', state: 'idle', message: '' };
      verificationKey = '';
      verificationSequence += 1;
    }
    usableProfile = profile;
    tabSummary = normalizeTabSummary(activeTab);
    if (!usableProfile && !userToggled) guideOpen = true;
    if (usableProfile && !userToggled && !requestedNote) guideOpen = false;
    rerender();
  }

  function reveal(note = '') {
    if (note) requestedNote = String(note).slice(0, 240);
    userToggled = true;
    guideOpen = true;
    rerender();
  }

  function getState() {
    return {
      guideOpen,
      usable: Boolean(usableProfile),
      profile: describeConnection(usableProfile),
      verification: { ...verification },
      tabSummary: tabSummary ? { ...tabSummary } : null,
    };
  }

  if (toggleButton) {
    toggleButton.addEventListener('click', () => {
      userToggled = true;
      guideOpen = !guideOpen;
      rerender();
    });
  }
  if (typeof chrome !== 'undefined' && chrome.storage?.onChanged?.addListener) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && (changes.profiles || changes.lastSelectedProfileId)) {
        void refresh();
      }
    });
  }
  if (tabs?.onActivated?.addListener) tabs.onActivated.addListener(() => void refresh());
  if (tabs?.onUpdated?.addListener) {
    tabs.onUpdated.addListener((_tabId, changeInfo) => {
      if (changeInfo.status === 'complete' || changeInfo.title) void refresh();
    });
  }
  void refresh();
  return { refresh, reveal, getState, verify };
}
