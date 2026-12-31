import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('../loadingManager.js', () => ({ loadingManager: { showToast: vi.fn() } }));
import { resolveSkillInput } from '../src/chat/ChatMessaging.js';
function stubSkillCatalog(getResponse) {
  const sendMessage = vi.fn((message, callback) => {
    if (message.action === 'getSkills') {
      const response = getResponse();
      callback({
        skills: response.skills.map((skill) => ({ ...skill })),
        slashCommands: (response.slashCommands || []).map((command) => ({ ...command })),
      });
      return;
    }
    callback({});
  });
  vi.stubGlobal('chrome', { runtime: { sendMessage } });
  return sendMessage;
}
afterEach(() => {
  vi.unstubAllGlobals();
});
describe('resolveSkillInput', () => {
  it('resolves command and detected skill inputs from cloned catalog responses', async () => {
    const sendMessage = stubSkillCatalog(() => ({
      skills: [
        { name: 'humanizer', description: 'Natural text', userInvocable: true },
        { name: 'weather-guide', description: 'Weather', userInvocable: false },
      ],
    }));
    await expect(resolveSkillInput('/humanizr rewrite this')).resolves.toMatchObject({
      type: 'skill',
      skillName: 'humanizer',
      body: 'rewrite this',
    });
    await expect(resolveSkillInput('use humanizr skill to rewrite')).resolves.toMatchObject({
      type: 'detected',
      skillName: 'humanizer',
      body: 'rewrite',
    });
    await expect(resolveSkillInput('/weather-guide forecast')).resolves.toMatchObject({
      type: 'none',
      skillName: null,
    });
    expect(sendMessage).toHaveBeenCalledTimes(3);
    expect(sendMessage).toHaveBeenCalledWith({ action: 'getSkills' }, expect.any(Function));
  });
  it('uses the latest catalog after a custom skill change without stale resolution', async () => {
    let skills = [{ name: 'humanizer', description: 'Natural text', userInvocable: true }];
    stubSkillCatalog(() => ({
      skills,
      slashCommands: skills.map(({ name, description }) => ({ name, description })),
    }));
    await expect(resolveSkillInput('/humanizer rewrite')).resolves.toMatchObject({
      type: 'skill',
      skillName: 'humanizer',
    });
    skills = [{ name: 'weather-guide', description: 'Weather', userInvocable: true }];
    await expect(resolveSkillInput('/humanizer rewrite')).resolves.toMatchObject({
      type: 'none',
      skillName: null,
    });
    await expect(resolveSkillInput('/weather-guide forecast')).resolves.toMatchObject({
      type: 'skill',
      skillName: 'weather-guide',
      body: 'forecast',
    });
    await expect(resolveSkillInput('/skills')).resolves.toMatchObject({
      type: 'skills',
      skillName: null,
      availableSkills: skills,
      slashCommands: [{ name: 'weather-guide', description: 'Weather' }],
    });
  });
});
