/**
 * @fileoverview Profile writes stay within the persisted record cap.
 * @module optionsProfiles.test
 */

import { describe, expect, it } from 'vitest';
import { prepareProfileWrite } from '../src/options/OptionsProfiles.js';

describe('prepareProfileWrite', () => {
  it('adds a profile while under the cap', () => {
    const result = prepareProfileWrite([{ id: 'default' }], { id: 'codex' }, 2);

    expect(result.ok).toBe(true);
    expect(result.profiles.map((profile) => profile.id)).toEqual(['default', 'codex']);
  });

  it('reports a new profile that the cap would drop instead of selecting it', () => {
    const existing = [{ id: 'default' }, { id: 'other' }];
    const result = prepareProfileWrite(existing, { id: 'codex' }, 2);

    expect(result.ok).toBe(false);
    expect(result.profiles.map((profile) => profile.id)).toEqual(['default', 'other']);
  });

  it('updates an existing profile within the cap', () => {
    const existing = [{ id: 'default' }, { id: 'codex', modelName: '' }];
    const result = prepareProfileWrite(existing, { id: 'codex', modelName: 'gpt-5' }, 2);

    expect(result.ok).toBe(true);
    expect(result.profiles.find((profile) => profile.id === 'codex').modelName).toBe('gpt-5');
  });

  it('reports an existing profile that already sits beyond the cap', () => {
    const existing = [{ id: 'a' }, { id: 'b' }, { id: 'codex' }];
    const result = prepareProfileWrite(existing, { id: 'codex' }, 2);

    expect(result.ok).toBe(false);
    expect(result.profiles.map((profile) => profile.id)).toEqual(['a', 'b']);
  });
});
