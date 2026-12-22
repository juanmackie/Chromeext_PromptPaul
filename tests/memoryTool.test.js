/**
 * @fileoverview The `remember` tool schema and executor success/error paths.
 * @module memoryTool.test
 */

import { describe, expect, it } from 'vitest';
import {
  MEMORY_CAPS,
  MEMORY_ENTRIES_KEY,
  createMemoryStore,
  executeRemember,
  getRememberTool,
} from '../src/memory/index.js';

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function createMemoryStorage(initial = {}) {
  let data = clone(initial);
  return {
    async get(keys) {
      const result = {};
      for (const key of keys) {
        if (Object.prototype.hasOwnProperty.call(data, key)) result[key] = clone(data[key]);
      }
      return result;
    },
    async set(values) {
      data = { ...data, ...clone(values) };
    },
    peek() {
      return clone(data);
    },
  };
}

describe('getRememberTool', () => {
  it('exposes the strict remember schema and bounded text parameter', () => {
    const tool = getRememberTool();
    expect(tool.function.name).toBe('remember');
    expect(tool.function.description).toContain('ONLY when the user explicitly asks');
    expect(tool.function.description).toContain('Never call it proactively');
    expect(tool.function.description).toContain('Never store page text');
    expect(tool.function.description).toContain('One concise fact per call');
    expect(tool.function.parameters.required).toEqual(['text']);
    expect(tool.function.parameters.additionalProperties).toBe(false);
    expect(tool.function.parameters.properties.text.maxLength).toBe(MEMORY_CAPS.maxToolTextChars);
  });
});

describe('executeRemember', () => {
  it('saves one fact and updates duplicates instead of adding a second entry', async () => {
    const storage = createMemoryStorage();
    const store = createMemoryStore({ storage });

    const first = await executeRemember({ text: '  Prefers concise answers ' }, { store });
    expect(first).toMatchObject({
      success: true,
      result: {
        saved: true,
        updated: false,
        text: 'Prefers concise answers',
        count: 1,
        max: MEMORY_CAPS.maxEntries,
      },
    });
    expect(first.result.id).toBeTruthy();

    const second = await executeRemember({ text: 'prefers   CONCISE answers' }, { store });
    expect(second.result).toMatchObject({
      saved: true,
      updated: true,
      id: first.result.id,
      count: 1,
    });
    expect(storage.peek()[MEMORY_ENTRIES_KEY]).toHaveLength(1);
  });

  it('returns bounded errors for missing, long, or sensitive text', async () => {
    const storage = createMemoryStorage();
    const store = createMemoryStore({ storage });

    expect(await executeRemember({}, { store })).toMatchObject({
      success: true,
      result: { error: 'MEMORY_INVALID' },
    });
    expect(await executeRemember({ text: '   ' }, { store })).toMatchObject({
      success: true,
      result: { error: 'MEMORY_EMPTY' },
    });
    expect(
      await executeRemember({ text: 'a'.repeat(MEMORY_CAPS.maxToolTextChars + 1) }, { store })
    ).toMatchObject({ success: true, result: { error: 'MEMORY_TOO_LONG' } });
    expect(await executeRemember({ text: 'My password is hunter2' }, { store })).toMatchObject({
      success: true,
      result: { error: 'MEMORY_SENSITIVE' },
    });
    expect(storage.peek()[MEMORY_ENTRIES_KEY]).toBeUndefined();
  });

  it('refuses at the cap without evicting existing entries', async () => {
    const existing = Array.from({ length: MEMORY_CAPS.maxEntries }, (_, index) => ({
      id: `mem_${index}`,
      text: `Existing fact ${index}`,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }));
    const storage = createMemoryStorage({ [MEMORY_ENTRIES_KEY]: existing });
    const store = createMemoryStore({ storage });

    expect(await executeRemember({ text: 'Overflow fact' }, { store })).toMatchObject({
      success: true,
      result: { error: 'MEMORY_LIMIT_REACHED' },
    });
    expect(storage.peek()[MEMORY_ENTRIES_KEY]).toHaveLength(MEMORY_CAPS.maxEntries);
  });

  it('refuses while saved memory is disabled', async () => {
    const storage = createMemoryStorage({ memoryEnabled: false });
    const store = createMemoryStore({ storage });
    const result = await executeRemember({ text: 'Prefers tabs' }, { store });
    expect(result).toMatchObject({
      success: true,
      result: { error: 'MEMORY_DISABLED' },
    });
    expect(storage.peek()[MEMORY_ENTRIES_KEY]).toBeUndefined();
  });

  it('never throws on storage failure or malformed arguments', async () => {
    const failing = {
      async get() {
        throw new Error('broken');
      },
      async set() {
        throw new Error('broken');
      },
    };
    const store = createMemoryStore({ storage: failing });
    expect(await executeRemember({ text: 'A fact' }, { store })).toMatchObject({
      success: true,
      result: { error: 'MEMORY_STORAGE_ERROR' },
    });
    expect(await executeRemember(null, { store })).toMatchObject({
      success: true,
      result: { error: 'MEMORY_STORAGE_ERROR' },
    });
  });
});
