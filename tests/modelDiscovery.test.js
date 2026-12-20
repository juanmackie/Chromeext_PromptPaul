import { describe, expect, it, vi } from 'vitest';
import {
  CODEX_MODELS_ENDPOINT,
  deriveModelsEndpoint,
  fetchAvailableModels,
  normalizeAvailableModels,
} from '../src/utils/modelDiscovery.js';

describe('model discovery', () => {
  it('derives the OpenAI models endpoint from the chat endpoint', () => {
    expect(deriveModelsEndpoint('https://api.openai.com/v1/chat/completions')).toBe(
      'https://api.openai.com/v1/models'
    );
    expect(deriveModelsEndpoint('https://api.mistral.ai/v1/chat/completions')).toBe(
      'https://api.mistral.ai/v1/models'
    );
  });

  it('normalizes API models and removes non-chat model families', () => {
    const models = normalizeAvailableModels(
      {
        data: [
          { id: 'gpt-5.4', owned_by: 'openai' },
          { id: 'text-embedding-3-small', owned_by: 'openai' },
        ],
      },
      'api'
    );

    expect(models).toEqual([
      {
        id: 'gpt-5.4',
        displayName: 'gpt-5.4',
        description: '',
        reasoningLevels: [],
        defaultReasoningLevel: '',
        priority: 0,
        supportsTools: null,
        supportsVision: null,
      },
    ]);
  });

  it('records advertised tools support and leaves absent metadata unknown', () => {
    const models = normalizeAvailableModels({
      data: [
        { id: 'supports-tools', supported_parameters: ['tools', 'temperature'] },
        { id: 'text-only', supported_parameters: ['temperature'] },
        { id: 'unknown' },
      ],
    });
    expect(Object.fromEntries(models.map((model) => [model.id, model.supportsTools]))).toEqual({
      'supports-tools': true,
      'text-only': false,
      unknown: null,
    });
  });

  it('keeps visible Codex model metadata for the thinking-level selector', () => {
    const models = normalizeAvailableModels(
      {
        models: [
          {
            slug: 'gpt-5.4-codex',
            display_name: 'GPT-5.4-Codex',
            visibility: 'list',
            priority: 1,
            default_reasoning_level: 'medium',
            supported_reasoning_levels: [
              { effort: 'low', display_name: 'Low' },
              { effort: 'medium', display_name: 'Medium' },
              { effort: 'high', display_name: 'High' },
            ],
          },
          { slug: 'hidden-model', visibility: 'hide' },
        ],
      },
      'codex'
    );

    expect(CODEX_MODELS_ENDPOINT).toBe('https://chatgpt.com/backend-api/codex/models');
    expect(models[0]).toMatchObject({
      id: 'gpt-5.4-codex',
      defaultReasoningLevel: 'medium',
      supportsVision: null,
      reasoningLevels: [
        { value: 'low', label: 'Low' },
        { value: 'medium', label: 'Medium' },
        { value: 'high', label: 'High' },
      ],
    });
    expect(models).toHaveLength(1);
  });

  it('uses background auth for Codex model discovery without returning credentials', async () => {
    let request;
    const models = await fetchAvailableModels({
      profile: { provider: 'codex', llmEndpoint: '', apiKey: '' },
      auth: { accessToken: 'access-secret', accountId: 'account-1' },
      fetchImpl: async (url, options) => {
        request = { url, options };
        return {
          ok: true,
          async json() {
            return { models: [{ slug: 'gpt-5.4-codex', visibility: 'list' }] };
          },
        };
      },
    });

    expect(request.url).toBe(`${CODEX_MODELS_ENDPOINT}?client_version=0.0.0`);
    expect(request.options.headers.version).toBe('0.0.0');
    expect(request.options.headers.Authorization).toBe('Bearer access-secret');
    expect(request.options.headers['ChatGPT-Account-Id']).toBe('account-1');
    expect(models[0]).not.toHaveProperty('accessToken');
    expect(models[0].id).toBe('gpt-5.4-codex');
  });

  it('aborts a slow model discovery request with an explicit timeout error', async () => {
    await expect(
      fetchAvailableModels({
        profile: {
          provider: 'api',
          llmEndpoint: 'https://slow.example/v1/chat/completions',
          apiKey: 'fixture-placeholder',
        },
        timeoutMs: 20,
        fetchImpl: (_url, options) =>
          new Promise((_resolve, reject) => {
            options.signal?.addEventListener('abort', () => {
              const error = new Error('aborted');
              error.name = 'AbortError';
              reject(error);
            });
          }),
      })
    ).rejects.toThrow('Model discovery timed out.');
  });

  it('keeps the timeout through a stalled response body and cancels it', async () => {
    vi.useFakeTimers();
    try {
      const promise = fetchAvailableModels({
        profile: {
          provider: 'api',
          llmEndpoint: 'https://slow.example/v1/chat/completions',
          apiKey: 'fixture-placeholder',
        },
        timeoutMs: 20,
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          body: {
            getReader: () => ({
              // A body that ignores the abort must not outlive the timeout.
              read: () => new Promise(() => {}),
            }),
          },
        }),
      });
      const assertion = expect(promise).rejects.toThrow('Model discovery timed out.');
      await vi.advanceTimersByTimeAsync(25);
      await assertion;
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('sends the Codex client version on the discovery request', async () => {
    let request;
    await fetchAvailableModels({
      profile: { provider: 'codex' },
      auth: { accessToken: 'access-secret' },
      clientVersion: '6.1.0',
      fetchImpl: async (url, options) => {
        request = { url, options };
        return {
          ok: true,
          async json() {
            return { models: [{ slug: 'gpt-5.4-codex', visibility: 'list' }] };
          },
        };
      },
    });

    expect(request.url).toBe(`${CODEX_MODELS_ENDPOINT}?client_version=6.1.0`);
    expect(request.options.headers.version).toBe('6.1.0');
  });
});

describe('vision modality discovery', () => {
  it('reads OpenRouter-style input modalities', () => {
    const models = normalizeAvailableModels({
      data: [
        {
          id: 'vendor/vision-model',
          architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] },
        },
        {
          id: 'vendor/text-model',
          architecture: { input_modalities: ['text'], output_modalities: ['text'] },
        },
      ],
    });
    expect(Object.fromEntries(models.map((m) => [m.id, m.supportsVision]))).toEqual({
      'vendor/text-model': false,
      'vendor/vision-model': true,
    });
  });

  it('reads architecture.modality strings and capabilities flags', () => {
    const models = normalizeAvailableModels({
      data: [
        { id: 'm1', architecture: { modality: 'text+image->text' } },
        { id: 'm2', capabilities: { vision: true } },
        { id: 'm3', capabilities: { vision: false } },
        { id: 'm4' },
      ],
    });
    expect(Object.fromEntries(models.map((m) => [m.id, m.supportsVision]))).toEqual({
      m1: true,
      m2: true,
      m3: false,
      m4: null,
    });
  });

  it('reads a top-level modalities array', () => {
    const models = normalizeAvailableModels({
      data: [{ id: 'modal', modalities: ['text', 'image'] }],
    });
    expect(models[0].supportsVision).toBe(true);
  });
});
