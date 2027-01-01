/** @fileoverview Profile record helpers: bounded writes and Codex profile persistence shared by the Options connection and profile UI modules. @module OptionsProfiles */
import { MAX_IMPORTED_RECORDS } from './OptionsLimits.js';
import { DEFAULT_CODEX_REASONING_LEVEL, STARTER_SYSTEM_PROMPT } from './OptionsDefaults.js';
import * as dom from './OptionsDom.js';
export function prepareProfileWrite(profiles, profile, maxRecords = MAX_IMPORTED_RECORDS) {
  const list = Array.isArray(profiles) ? profiles : [];
  const index = list.findIndex((entry) => entry.id === profile?.id);
  const next =
    index === -1 ? [...list, profile] : list.map((entry, i) => (i === index ? profile : entry));
  const capped = next.slice(0, maxRecords);
  return { ok: capped.some((entry) => entry.id === profile?.id), profiles: capped };
}
export function providerLabel(provider) {
  return (
    { api: 'API connection', codex: 'ChatGPT subscription', hermes: 'Hermes gateway' }[provider] ||
    'Connection'
  );
}
export const getStoredProfiles = async () => (await dom.getLocal(['profiles'])).profiles || [];
export async function resolveCodexProfileId() {
  const profiles = await getStoredProfiles();
  const existing = profiles.find((profile) => profile.provider === 'codex');
  if (existing) return existing.id;
  let profileId = 'codex';
  while (profiles.some((profile) => profile.id === profileId)) {
    profileId = `codex_${Date.now()}`;
  }
  return profileId;
}
export async function ensureCodexProfile(profileId) {
  const profiles = [...(await getStoredProfiles())];
  let profile = profiles.find((entry) => entry.id === profileId);
  if (!profile) {
    profile = {
      id: profileId,
      name: 'Codex',
      provider: 'codex',
      llmEndpoint: '',
      apiKey: '',
      modelName: '',
      reasoningLevel: DEFAULT_CODEX_REASONING_LEVEL,
      systemPrompt: STARTER_SYSTEM_PROMPT,
      lastUpdated: new Date().toLocaleString(),
    };
    profiles.push(profile);
  } else {
    profile = { ...profile };
    Object.assign(profile, {
      provider: 'codex',
      name: 'Codex',
      llmEndpoint: '',
      apiKey: '',
      reasoningLevel: profile.reasoningLevel || DEFAULT_CODEX_REASONING_LEVEL,
      lastUpdated: new Date().toLocaleString(),
    });
    profiles[profiles.findIndex((entry) => entry.id === profileId)] = profile;
  }
  const prepared = prepareProfileWrite(profiles, profile);
  if (!prepared.ok) {
    throw new Error(
      `Profile limit (${MAX_IMPORTED_RECORDS}) reached. Delete an unused profile before connecting Codex.`
    );
  }
  await dom.setLocal({ profiles: prepared.profiles, lastSelectedProfileId: profileId });
  return profile;
}
export async function persistProfileModelSettings(profileId, modelName, reasoningLevel) {
  const stored = await getStoredProfiles();
  const index = stored.findIndex((entry) => entry.id === profileId);
  if (index < 0) return;
  const profiles = [...stored];
  const profile = {
    ...profiles[index],
    modelName,
    ...(reasoningLevel ? { reasoningLevel } : {}),
    lastUpdated: new Date().toLocaleString(),
  };
  profiles[index] = profile;
  await dom
    .setLocal({ profiles })
    .catch((error) => console.warn('Options: Failed to persist model settings:', error));
}
