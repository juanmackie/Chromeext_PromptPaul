/** @fileoverview Side-panel guided provider setup: API/Codex/Hermes connection */
/** @module ChatSetupGuide */
import { isProfileUsable, resolvePreferredProfile } from '../utils/profileRouting.js';
import { el } from './ChatDom.js';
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
const PROVIDER_LABELS = Object.freeze({ api: 'API', codex: 'Codex', hermes: 'Hermes' });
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
export function buildPageSuggestions(tabSummary) {
  if (!tabSummary?.url) return [];
  const host = String(tabSummary.host || '').toLowerCase();
  const noun = pageNoun(host, tabSummary.title || '');
  return [
    {
      id: 'page-summarize',
      label: `Summarize this ${noun}`,
      title: 'Load this page and run its Summary action',
    },
    {
      id: 'ask-page',
      label: `Ask about this ${noun}`,
      title: 'Attach this page to the composer so you can ask about it',
    },
    {
      id: 'act-page',
      label: 'Act on this page',
      title: 'Enable bounded page actions for this browser session',
    },
  ];
}
// prettier-ignore
export function describeConnection(profile) {
  if (!profile || typeof profile !== 'object') return null;
  const provider = ['api', 'codex', 'hermes'].includes(profile.provider) ? profile.provider : 'api';
  const endpoint = provider === 'hermes' ? String(profile.hermesEndpoint || profile.llmEndpoint || '').trim() : String(profile.llmEndpoint || '').trim();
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
  const summary = usable ? `${label}${modelName ? ` · ${modelName}` : ''}${host ? ` via ${host}` : ''}` : `${label} profile is incomplete`;
  return { provider, providerLabel: label, modelName, host, usable, summary };
}
// prettier-ignore
export function formatVerificationResult(response = {}) {
  if (response?.success === true && response?.result?.connected === true) {
    const result = response.result;
    const provider = providerLabel(result.provider);
    const modelName = String(result.modelName || '').slice(0, 120);
    const host = String(result.endpointHost || '').slice(0, 120);
    let message = `Verified ${provider}${modelName ? ` · ${modelName}` : ''}${host ? ` via ${host}` : ''}. Ready to chat.`;
    if (result.healthWarning) message += ` Gateway note: ${String(result.healthWarning).slice(0, 160)}`;
    if (result.provider === 'hermes' && result.clientToolsAvailable === false) message += ' Act client tools are not advertised by this gateway.';
    return { ok: true, message };
  }
  const error = String(response?.error || 'The provider did not respond.').slice(0, 200);
  return { ok: false, message: `Connection check failed: ${error}` };
}
const readProfiles = (storage) =>
  new Promise((resolve) => {
    const fallback = { profiles: [], lastSelectedProfileId: 'default' };
    if (!storage?.get) {
      resolve(fallback);
      return;
    }
    try {
      storage.get(['profiles', 'lastSelectedProfileId'], (result) => {
        const error = typeof chrome !== 'undefined' ? chrome.runtime?.lastError : null;
        resolve(error ? fallback : result || {});
      });
    } catch (_) {
      resolve(fallback);
    }
  });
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
const queryActiveTab = (tabs) =>
  new Promise((resolve) => {
    if (!tabs?.query) {
      resolve(null);
      return;
    }
    try {
      tabs.query({ active: true, currentWindow: true }, (results) => {
        const error = typeof chrome !== 'undefined' ? chrome.runtime?.lastError : null;
        resolve(error ? null : Array.isArray(results) ? results[0] || null : null);
      });
    } catch (_) {
      resolve(null);
    }
  });
const runtimeMessage = (payload) =>
  new Promise((resolve) => {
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
// prettier-ignore
export function initChatSetupGuide({
  container = document.getElementById('setup-guide'),
  onSuggestion = null,
  storage = typeof chrome !== 'undefined' ? chrome.storage?.local : null,
  tabs = typeof chrome !== 'undefined' ? chrome.tabs : null,
  sendMessage = runtimeMessage,
} = {}) {
  if (!container)
    return {
      refresh: async () => {},
      reveal: () => {},
      getState: () => ({}),
      verify: async () => {},
    };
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
    const paths = el('div', { className: 'setup-paths' });
    for (const path of SETUP_PATHS) {
      const button = el('button', {
        type: 'button',
        className: 'ext-btn ext-btn--sm ext-btn--outline setup-path-button',
        dataset: { setupProvider: path.provider },
        text: path.actionLabel,
        title: `Open the existing ${path.label} connection flow in Options`,
        on: {
          click: async () => {
            const response = await sendMessage({ action: 'openOptionsPage', setup: path.provider });
            if (!response?.success && typeof chrome !== 'undefined' && chrome.runtime?.openOptionsPage) chrome.runtime.openOptionsPage();
          },
        },
      });
      paths.appendChild(
        el(
          'div',
          { className: 'setup-path', dataset: { setupProvider: path.provider } },
          el('strong', { text: path.title }),
          el('p', { text: path.description }),
          button
        )
      );
    }
    return paths;
  }
  function renderSuggestions() {
    const suggestions = el('div', { className: 'setup-suggestions' });
    if (!tabSummary) {
      suggestions.appendChild(
        el('p', {
          className: 'setup-page-context',
          text: 'Open a web page for page-aware suggestions.',
        })
      );
      return suggestions;
    }
    suggestions.appendChild(
      el('p', {
        className: 'setup-page-context',
        text: `On this page: ${tabSummary.title || tabSummary.host}${tabSummary.title ? ` · ${tabSummary.host}` : ''}`,
      })
    );
    for (const suggestion of buildPageSuggestions(tabSummary)) {
      const button = el('button', {
        type: 'button',
        className: 'ext-chip setup-suggestion',
        dataset: { suggestion: suggestion.id },
        text: suggestion.label,
        title: usableProfile ? suggestion.title : 'Connect a provider first, then try this suggestion',
        on: {
          click: () => {
            if (typeof onSuggestion === 'function') void onSuggestion(suggestion);
          },
        },
      });
      button.disabled = !usableProfile || typeof onSuggestion !== 'function';
      suggestions.appendChild(button);
    }
    return suggestions;
  }
  function rerender() {
    container.hidden = !guideOpen;
    container.replaceChildren();
    container.appendChild(
      el('strong', {
        className: 'setup-guide-heading',
        text: usableProfile ? 'Connection' : 'Connect Prompt Paul',
      })
    );
    container.appendChild(
      el('p', {
        className: 'setup-guide-intro',
        text: usableProfile
          ? `Current profile: ${describeConnection(usableProfile)?.summary || 'configured'}.`
          : 'Choose how to connect. Your draft stays in the composer while you set up.',
      })
    );
    if (requestedNote) container.appendChild(el('p', { className: 'setup-guide-note', role: 'status', text: requestedNote }));
    if (usableProfile) {
      const verifyButton = el('button', {
        type: 'button',
        id: 'setup-verify-button',
        className: 'ext-btn ext-btn--sm ext-btn--primary',
        text: verification.state === 'checking' ? 'Checking…' : 'Verify connection',
        title: 'Run one safe connection check using the saved profile (no chat message is sent)',
        on: { click: () => void verify() },
      });
      verifyButton.disabled = verification.state === 'checking';
      container.appendChild(el('div', { className: 'setup-guide-actions' }, verifyButton));
      if (verification.message) {
        const stateClass = verification.state === 'ok' ? 'is-ok' : verification.state === 'error' ? 'is-error' : '';
        container.appendChild(
          el('p', {
            id: 'setup-verification',
            className: `setup-verification ${stateClass}`.trim(),
            role: 'status',
            text: verification.message,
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
  if (typeof chrome !== 'undefined' && chrome.storage?.onChanged?.addListener)
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && (changes.profiles || changes.lastSelectedProfileId)) void refresh();
    });
  if (tabs?.onActivated?.addListener) tabs.onActivated.addListener(() => void refresh());
  if (tabs?.onUpdated?.addListener)
    tabs.onUpdated.addListener((_tabId, changeInfo) => {
      if (changeInfo.status === 'complete' || changeInfo.title) void refresh();
    });
  void refresh();
  return { refresh, reveal, getState, verify };
}
