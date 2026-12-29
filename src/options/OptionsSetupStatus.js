/** @fileoverview Chat-led setup status banner controller for the Options page. @module OptionsSetupStatus */
import { endpointHost, renderSetupStatus } from './OptionsUI.js';
import {
  findProfile,
  getHermesEndpoint,
  resolvePreferredProfile,
} from '../utils/profileRouting.js';
import * as dom from './OptionsDom.js';
export function setupSetupStatus() {
  const statusText = document.getElementById('setup-status-text');
  const statusIcon = document.getElementById('setup-status-icon');
  const statusAction = document.getElementById('setup-status-action');
  let connectionStatusDirty = false;
  const render = (status) => renderSetupStatus(statusText, statusIcon, status, statusAction);
  const hermesStatus = (profile, extra) => ({
    provider: 'hermes',
    model: profile.modelName,
    endpointHost: endpointHost(getHermesEndpoint(profile)),
    ...extra,
  });
  const runHermesCheck = (profile) => {
    const retry = { onRetry: () => runHermesCheck(profile), retryLabel: 'Retry' };
    const fail = (error) => render(hermesStatus(profile, { configured: true, error, ...retry }));
    render(
      hermesStatus(profile, { configured: true, onRetry: retry.onRetry, retryLabel: 'Testing…' })
    );
    chrome.runtime
      .sendMessage({ action: 'testHermesConnection', profileId: profile.id })
      .then((response) => {
        if (response?.success) render(hermesStatus(profile, { connected: true }));
        else fail(response?.error || 'The Hermes gateway did not respond.');
      })
      .catch(() => fail('Could not reach the Hermes gateway.'));
  };
  const refresh = () => {
    dom.getLocal(['profiles', 'lastSelectedProfileId']).then((result) => {
      const profiles = result.profiles || [];
      const selectedId = result.lastSelectedProfileId || 'default';
      const profile =
        resolvePreferredProfile({
          selectedProfile: findProfile(profiles, selectedId),
          defaultProfile: findProfile(profiles, 'default'),
        }) || {};
      const provider = profile.provider;
      const endpoint = provider === 'hermes' ? getHermesEndpoint(profile) : profile.llmEndpoint;
      const configured =
        provider === 'hermes'
          ? Boolean(endpoint)
          : provider !== 'codex' &&
            Boolean(profile.llmEndpoint && profile.apiKey && profile.modelName);
      const base = {
        configured,
        provider,
        model: profile.modelName,
        endpointHost: endpointHost(endpoint),
      };
      if (provider === 'codex') {
        chrome.runtime
          .sendMessage({ action: 'codexAuthStatus', profileId: profile.id })
          .then((response) =>
            render({
              connected: response?.status?.connected === true,
              configured: false,
              provider: 'codex',
              model: profile.modelName,
              endpointHost: 'ChatGPT subscription',
            })
          )
          .catch(() => render(base));
        return;
      }
      if (provider === 'hermes' && configured && !connectionStatusDirty) {
        runHermesCheck(profile);
        return;
      }
      render(base);
    });
  };
  return {
    refresh,
    setConnectionDirty: (dirty) => {
      connectionStatusDirty = dirty;
    },
  };
}
