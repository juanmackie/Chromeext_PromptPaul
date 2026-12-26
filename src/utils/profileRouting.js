/** @fileoverview Shared helpers for resolving and validating API profiles.
 * @module profileRouting */
import { isValidHttpUrl } from './validation.js';
const VISION_MODEL_PATTERN =
  /(?:vision|gpt-4o|gpt-4\.\d+-turbo|claude-3|claude-4|claude-(?:opus|sonnet|haiku)-\d|gemini-pro-vision|gemini-2\.\d+-flash|gemini-2\.\d+-pro|llava|cogvlm|qwen[\d.]*-vl|internlm-xcomposer)/i;
const REASONING_MODEL_PATTERN =
  /(?:claude-3-7|claude-(?:opus|sonnet)-4|claude-.*-4-|o[1-4](?:-|$)|gpt-5|deepseek-reasoner|deepseek-r1|grok-.*reason|gemini-2\.5)/i;
export function getProfileToolSupport(profile) {
  if (profile?.provider === 'codex' || profile?.provider === 'hermes') return true;
  const metadata = profile?.modelToolSupport;
  return metadata?.modelName === profile?.modelName &&
    metadata?.endpoint === profile?.llmEndpoint &&
    typeof metadata?.supportsTools === 'boolean'
    ? metadata.supportsTools
    : null;
}
function getProfileVisionSupport(profile, modelName = profile?.modelName) {
  const metadata = profile?.modelToolSupport;
  if (!metadata) return null;
  if (metadata.modelName !== modelName) return null;
  if (metadata.endpoint !== profile?.llmEndpoint) return null;
  return typeof metadata.supportsVision === 'boolean' ? metadata.supportsVision : null;
}
export function modelSupportsVision(modelName, profile = null) {
  if (!modelName) return false;
  const advertised = getProfileVisionSupport(profile, modelName);
  if (typeof advertised === 'boolean') return advertised;
  return VISION_MODEL_PATTERN.test(modelName);
}
export function modelSupportsReasoning(modelName) {
  if (!modelName) return false;
  const normalized = String(modelName).replace(/^anthropic:/, '');
  return REASONING_MODEL_PATTERN.test(normalized);
}
export function getHermesEndpoint(profile) {
  if (!profile || profile.provider !== 'hermes') return '';
  return String(profile.hermesEndpoint || profile.llmEndpoint || '').trim();
}
export function isProfileUsable(profile) {
  if (profile?.provider === 'codex') {
    return Boolean(profile.id && typeof profile.modelName === 'string' && profile.modelName.trim());
  }
  if (profile?.provider === 'hermes') {
    const endpoint = getHermesEndpoint(profile);
    return Boolean(profile.id && endpoint && isValidHttpUrl(endpoint));
  }
  return Boolean(
    profile?.llmEndpoint &&
    isValidHttpUrl(profile.llmEndpoint) &&
    typeof profile.apiKey === 'string' &&
    profile.apiKey &&
    typeof profile.modelName === 'string' &&
    profile.modelName
  );
}
export function findProfile(profiles, id = 'default') {
  const list = Array.isArray(profiles) ? profiles : [];
  return list.find((profile) => profile?.id === (id || 'default')) || null;
}
export function resolvePreferredProfile({ selectedProfile = null, defaultProfile = null } = {}) {
  if (isProfileUsable(selectedProfile)) return selectedProfile;
  if (isProfileUsable(defaultProfile)) return defaultProfile;
  return null;
}
