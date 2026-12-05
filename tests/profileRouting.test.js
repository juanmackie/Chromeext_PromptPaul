import { describe, expect, it } from 'vitest';
import {
  getHermesEndpoint,
  isProfileUsable,
  resolvePreferredProfile,
} from '../src/utils/profileRouting.js';

const validProfile = (overrides = {}) => ({
  id: 'profile',
  llmEndpoint: 'https://api.example.com/v1/chat/completions',
  apiKey: 'stored-key',
  modelName: 'new-model',
  ...overrides,
});

describe('profile routing', () => {
  it('accepts a complete HTTP(S) profile', () => {
    expect(isProfileUsable(validProfile())).toBe(true);
  });

  it('falls back to a valid Default profile when the selected profile is incomplete', () => {
    const selectedProfile = validProfile({ apiKey: '', modelName: 'broken-profile-model' });
    const defaultProfile = validProfile({ id: 'default', modelName: 'default-model' });

    expect(resolvePreferredProfile({ selectedProfile, defaultProfile })).toBe(defaultProfile);
  });

  it('prefers the selected profile when both profiles are valid', () => {
    const selectedProfile = validProfile({ modelName: 'selected-model' });
    const defaultProfile = validProfile({ id: 'default', modelName: 'default-model' });

    expect(resolvePreferredProfile({ selectedProfile, defaultProfile })).toBe(selectedProfile);
  });

  it('accepts a connected-by-auth Codex profile without an API endpoint or key', () => {
    expect(isProfileUsable({ id: 'codex', provider: 'codex', modelName: 'gpt-5.4' })).toBe(true);
  });

  it('uses the legacy endpoint field for existing Hermes profiles', () => {
    const profile = {
      id: 'hermes',
      provider: 'hermes',
      llmEndpoint: 'https://100.126.237.111:30433',
      hermesEndpoint: '',
    };

    expect(getHermesEndpoint(profile)).toBe('https://100.126.237.111:30433');
    expect(isProfileUsable(profile)).toBe(true);
  });
});

describe('model vision support', () => {
  it('prefers endpoint-advertised image input over the name heuristic', async () => {
    const { modelSupportsVision } = await import('../src/utils/profileRouting.js');
    const profile = {
      provider: 'api',
      llmEndpoint: 'https://api.example.com/v1/chat/completions',
      modelName: 'acme-private-model',
      modelToolSupport: {
        modelName: 'acme-private-model',
        endpoint: 'https://api.example.com/v1/chat/completions',
        supportsVision: true,
      },
    };
    expect(modelSupportsVision('acme-private-model', profile)).toBe(true);
  });

  it('honors an endpoint that declares the model is text-only', async () => {
    const { modelSupportsVision } = await import('../src/utils/profileRouting.js');
    const profile = {
      provider: 'api',
      llmEndpoint: 'https://api.example.com/v1/chat/completions',
      modelName: 'gpt-4o',
      modelToolSupport: {
        modelName: 'gpt-4o',
        endpoint: 'https://api.example.com/v1/chat/completions',
        supportsVision: false,
      },
    };
    // Name would match, but the endpoint says no.
    expect(modelSupportsVision('gpt-4o', profile)).toBe(false);
  });

  it('falls back to the name heuristic when the endpoint declares nothing', async () => {
    const { modelSupportsVision } = await import('../src/utils/profileRouting.js');
    expect(modelSupportsVision('gpt-4o', { provider: 'api', modelToolSupport: null })).toBe(true);
    expect(modelSupportsVision('totally-custom-text-model', { provider: 'api' })).toBe(false);
  });

  it('falls back to the name heuristic for Codex when the catalog declares no modality', async () => {
    const { modelSupportsVision } = await import('../src/utils/profileRouting.js');
    // No declared modality + name does not match the vision heuristic.
    expect(modelSupportsVision('gpt-5.4-codex', { provider: 'codex' })).toBe(false);
    // A name-matched model still matches by heuristic fallback.
    expect(modelSupportsVision('gpt-4o', { provider: 'codex' })).toBe(true);
  });

  it('ignores stale metadata from a different model or endpoint', async () => {
    const { modelSupportsVision } = await import('../src/utils/profileRouting.js');
    const profile = {
      provider: 'api',
      llmEndpoint: 'https://api.example.com/v1/chat/completions',
      modelName: 'other-model',
      modelToolSupport: {
        modelName: 'old-model',
        endpoint: 'https://api.example.com/v1/chat/completions',
        supportsVision: true,
      },
    };
    expect(modelSupportsVision('other-model', profile)).toBe(false);
  });
});
