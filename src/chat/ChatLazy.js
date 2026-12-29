/** @fileoverview Lazy module loaders for non-critical chat modules (skills and voice). */
/** @module ChatLazy */
let skillsModule = null;
let voiceModule = null;
export async function getChatSkills() {
  if (!skillsModule) skillsModule = await import('./ChatSkills.js');
  return skillsModule;
}
export async function getChatVoice() {
  if (!voiceModule) voiceModule = await import('./ChatVoice.js');
  return voiceModule;
}
