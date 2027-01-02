import { describe, expect, it, vi } from 'vitest';
import { persistPrivacySettings } from '../src/options/OptionsPrivacy.js';

describe('OptionsPrivacy consent persistence', () => {
  it('saves consent and voice settings without touching the analytics identity when opted in', async () => {
    const setLocal = vi.fn(async () => {});
    const removeLocal = vi.fn(async () => {});
    const setVoiceInputSettings = vi.fn(async () => {});
    await persistPrivacySettings({
      analyticsConsent: true,
      analyticsActConsent: false,
      voiceInputEnabled: true,
      setLocal,
      removeLocal,
      setVoiceInputSettings,
    });
    expect(setLocal).toHaveBeenCalledWith({
      analyticsConsent: true,
      analyticsActConsent: false,
    });
    expect(removeLocal).not.toHaveBeenCalled();
    expect(setVoiceInputSettings).toHaveBeenCalledWith({ voiceInputEnabled: true });
  });

  it('clears the pseudonymous analytics identity when analytics is turned off', async () => {
    const setLocal = vi.fn(async () => {});
    const removeLocal = vi.fn(async () => {});
    const setVoiceInputSettings = vi.fn(async () => {});
    await persistPrivacySettings({
      analyticsConsent: false,
      analyticsActConsent: true,
      voiceInputEnabled: false,
      setLocal,
      removeLocal,
      setVoiceInputSettings,
    });
    expect(setLocal).toHaveBeenCalledWith({
      analyticsConsent: false,
      analyticsActConsent: true,
    });
    expect(removeLocal).toHaveBeenCalledWith('analyticsInstance');
    expect(removeLocal).toHaveBeenCalledWith('analyticsRotateAt');
    expect(setVoiceInputSettings).toHaveBeenCalledWith({ voiceInputEnabled: false });
  });
});
