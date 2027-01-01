/** @fileoverview Side-panel guided provider setup: API/Codex/Hermes connection */
/** @module ChatSetupGuide */
import { isProfileUsable } from '../utils/profileRouting.js';
import { profileStore as sharedProfileStore, resolveUsableProfile } from './ProfileStore.js';
import { actionBtn, btn, cardEl, divEl, pEl, strongEl } from './ChatDom.js';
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
const PROVIDER_LABELS = Object.freeze(
  Object.fromEntries(SETUP_PATHS.map((path) => [path.provider, path.label]))
);
export function providerLabel(provider) {
  return PROVIDER_LABELS[String(provider || '').toLowerCase()] || 'API';
}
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
const suggestion = (id, label, title) => ({ id, label, title });
export function buildPageSuggestions(tabSummary) {
  if (!tabSummary?.url) return [];
  const host = String(tabSummary.host || '').toLowerCase();
  const noun = pageNoun(host, tabSummary.title || '');
  return [
    suggestion(
      'page-summarize',
      `Summarize this ${noun}`,
      'Load this page and run its Summary action'
    ),
    suggestion(
      'ask-page',
      `Ask about this ${noun}`,
      'Attach this page to the composer so you can ask about it'
    ),
    suggestion(
      'act-page',
      'Act on this page',
      'Enable bounded page actions for this browser session'
    ),
  ];
}
export function describeConnection(profile) {
  if (!profile || typeof profile !== 'object') return null;
  const provider = Object.hasOwn(PROVIDER_LABELS, profile.provider) ? profile.provider : 'api';
  const endpoint =
    provider === 'hermes'
      ? String(profile.hermesEndpoint || profile.llmEndpoint || '').trim()
      : String(profile.llmEndpoint || '').trim();
  const host = (() => {
    try {
      return new URL(endpoint).hostname.slice(0, 120);
    } catch (_) {
      return '';
    }
  })();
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
export function formatVerificationResult(response = {}) {
  if (response?.success === true && response?.result?.connected === true) {
    const result = response.result;
    const provider = providerLabel(result.provider);
    const modelName = String(result.modelName || '').slice(0, 120);
    const host = String(result.endpointHost || '').slice(0, 120);
    let message = `Verified ${provider}${modelName ? ` · ${modelName}` : ''}${host ? ` via ${host}` : ''}. Ready to chat.`;
    if (result.healthWarning)
      message += ` Gateway note: ${String(result.healthWarning).slice(0, 160)}`;
    if (result.provider === 'hermes' && result.clientToolsAvailable === false)
      message += ' Act client tools are not advertised by this gateway.';
    return { ok: true, message };
  }
  const error = String(response?.error || 'The provider did not respond.').slice(0, 200);
  return { ok: false, message: `Connection check failed: ${error}` };
}
function chromeCall(call, fallback) {
  return new Promise((resolve) => {
    if (typeof call !== 'function') return resolve(fallback);
    try {
      call((value) => {
        try {
          const error = typeof chrome !== 'undefined' ? chrome.runtime?.lastError : null;
          resolve(error ? fallback : (value ?? fallback));
        } catch (_) {
          resolve(fallback);
        }
      });
    } catch (_) {
      resolve(fallback);
    }
  });
}
const readProfiles = (storage) =>
  chromeCall(
    storage?.get ? (done) => storage.get(['profiles', 'lastSelectedProfileId'], done) : null,
    { profiles: [], lastSelectedProfileId: 'default' }
  );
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
const queryActiveTab = async (tabs) => {
  const results = await chromeCall(
    tabs?.query ? (done) => tabs.query({ active: true, currentWindow: true }, done) : null,
    null
  );
  return Array.isArray(results) ? results[0] || null : null;
};
const runtimeMessage = (payload) =>
  new Promise((resolve) => {
    const fail = (error) => ({ success: false, error });
    if (typeof chrome === 'undefined' || !chrome.runtime?.sendMessage)
      return resolve(fail('The extension runtime is unavailable.'));
    try {
      chrome.runtime.sendMessage(payload, (response) => {
        const error = chrome.runtime.lastError;
        if (error) return resolve(fail(error.message || 'The background worker did not answer.'));
        resolve(response || fail('The background worker returned no answer.'));
      });
    } catch (error) {
      resolve(fail(error?.message || 'The runtime message failed.'));
    }
  });
const defaultStorage = () => (typeof chrome !== 'undefined' ? chrome.storage?.local : null);
export function initChatSetupGuide({
  container = document.getElementById('setup-guide'),
  onSuggestion = null,
  storage,
  tabs = typeof chrome !== 'undefined' ? chrome.tabs : null,
  sendMessage = runtimeMessage,
  profileStore: injectedProfileStore = null,
} = {}) {
  if (!container) return null;
  const usesDefaultStorage = storage === undefined;
  const storageTarget = usesDefaultStorage ? defaultStorage() : storage;
  const store = injectedProfileStore || (usesDefaultStorage ? sharedProfileStore : null);
  let guideOpen = false;
  let userRevealed = false;
  let usableProfile = null;
  let tabSummary = null;
  let verification = { profileId: '', state: 'idle', message: '' };
  let verificationKey = '';
  let verificationSequence = 0;
  let requestedNote = '';
  let refreshSequence = 0;
  function renderPaths() {
    const paths = divEl('setup-paths');
    for (const path of SETUP_PATHS) {
      const button = btn(
        path.actionLabel,
        'ext-btn ext-btn--sm ext-btn--outline setup-path-button',
        async () => {
          const response = await sendMessage({ action: 'openOptionsPage', setup: path.provider });
          if (
            !response?.success &&
            typeof chrome !== 'undefined' &&
            chrome.runtime?.openOptionsPage
          )
            chrome.runtime.openOptionsPage();
        },
        {
          dataset: { setupProvider: path.provider },
          title: `Open the existing ${path.label} connection flow in Options`,
        }
      );
      paths.appendChild(
        cardEl(
          'setup-path',
          { setupProvider: path.provider },
          strongEl(path.title),
          pEl(path.description),
          button
        )
      );
    }
    return paths;
  }
  function renderSuggestions() {
    const suggestions = divEl('setup-suggestions');
    if (!tabSummary) {
      suggestions.appendChild(
        pEl('Open a web page for page-aware suggestions.', 'setup-page-context')
      );
      return suggestions;
    }
    suggestions.appendChild(
      pEl(
        `On this page: ${tabSummary.title || tabSummary.host}${tabSummary.title ? ` · ${tabSummary.host}` : ''}`,
        'setup-page-context'
      )
    );
    for (const suggestion of buildPageSuggestions(tabSummary)) {
      const button = btn(
        suggestion.label,
        'ext-chip setup-suggestion',
        () => {
          if (typeof onSuggestion === 'function') void onSuggestion(suggestion);
        },
        {
          dataset: { suggestion: suggestion.id },
          title: usableProfile
            ? suggestion.title
            : 'Connect a provider first, then try this suggestion',
        }
      );
      button.disabled = !usableProfile || typeof onSuggestion !== 'function';
      suggestions.appendChild(button);
    }
    return suggestions;
  }
  function rerender() {
    container.hidden = !guideOpen;
    container.replaceChildren();
    container.appendChild(
      strongEl(usableProfile ? 'Connection' : 'Connect Prompt Paul', {
        className: 'setup-guide-heading',
      })
    );
    container.appendChild(
      pEl(
        usableProfile
          ? `Current profile: ${describeConnection(usableProfile)?.summary || 'configured'}.`
          : 'Choose how to connect. Your draft stays in the composer while you set up.',
        'setup-guide-intro'
      )
    );
    if (requestedNote)
      container.appendChild(pEl(requestedNote, 'setup-guide-note', { role: 'status' }));
    if (usableProfile) {
      const verifyButton = actionBtn(
        verification.state === 'checking' ? 'Checking…' : 'Verify connection',
        'primary',
        () => void verify(),
        {
          id: 'setup-verify-button',
          title: 'Run one safe connection check using the saved profile (no chat message is sent)',
        }
      );
      verifyButton.disabled = verification.state === 'checking';
      container.appendChild(divEl('setup-guide-actions', verifyButton));
      if (verification.message) {
        const stateClass =
          verification.state === 'ok' ? 'is-ok' : verification.state === 'error' ? 'is-error' : '';
        container.appendChild(
          pEl(verification.message, `setup-verification ${stateClass}`.trim(), {
            id: 'setup-verification',
            role: 'status',
          })
        );
      }
    }
    container.appendChild(renderPaths());
    container.appendChild(renderSuggestions());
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
  async function readProfileSnapshot() {
    if (!store) return readProfiles(storageTarget);
    try {
      return await store.getSnapshot();
    } catch (_) {
      return { profiles: [], lastSelectedProfileId: 'default' };
    }
  }
  async function refresh() {
    const sequence = ++refreshSequence;
    const profileResult = await readProfileSnapshot();
    const profile = resolveUsableProfile(profileResult);
    const activeTab = await queryActiveTab(tabs);
    if (sequence !== refreshSequence) return;
    const nextProfileId = String(profile?.id || '');
    if (usableProfile?.id !== nextProfileId || !profile) {
      verification = { profileId: '', state: 'idle', message: '' };
      verificationKey = '';
    } else if (verificationKey && verificationKey !== profileConnectionKey(profile)) {
      verification = { profileId: '', state: 'idle', message: '' };
      verificationKey = '';
      verificationSequence += 1;
    }
    usableProfile = profile;
    tabSummary = normalizeTabSummary(activeTab);
    if (!usableProfile && !userRevealed) guideOpen = true;
    if (usableProfile && !userRevealed && !requestedNote) guideOpen = false;
    rerender();
  }
  function reveal(note = '') {
    if (note) requestedNote = String(note).slice(0, 240);
    userRevealed = true;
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
  const onTabActivated = () => void refresh();
  const onTabUpdated = (_tabId, changeInfo) => {
    if (changeInfo.status === 'complete' || changeInfo.title) void refresh();
  };
  const onStorageChanged = (changes, area) => {
    if (area === 'local' && (changes.profiles || changes.lastSelectedProfileId)) void refresh();
  };
  const unsubscribeStore = store ? store.subscribe(() => void refresh()) : null;
  if (!store && typeof chrome !== 'undefined' && chrome.storage?.onChanged?.addListener)
    chrome.storage.onChanged.addListener(onStorageChanged);
  if (tabs?.onActivated?.addListener) tabs.onActivated.addListener(onTabActivated);
  if (tabs?.onUpdated?.addListener) tabs.onUpdated.addListener(onTabUpdated);
  function dispose() {
    refreshSequence += 1;
    unsubscribeStore?.();
    if (!store && typeof chrome !== 'undefined' && chrome.storage?.onChanged?.removeListener)
      chrome.storage.onChanged.removeListener(onStorageChanged);
    tabs?.onActivated?.removeListener?.(onTabActivated);
    tabs?.onUpdated?.removeListener?.(onTabUpdated);
  }
  void refresh();
  return { refresh, reveal, getState, verify, dispose };
}
