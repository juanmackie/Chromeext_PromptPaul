/** @fileoverview Skill detection and command parsing for chat: slash commands, */
/** @module ChatSkills */
import { normalizeSkillName } from '../utils/skillParser.js';
function levenshtein(a, b) {
  const an = a.length;
  const bn = b.length;
  const matrix = [];
  for (let i = 0; i <= bn; i++) matrix[i] = [i];
  for (let j = 0; j <= an; j++) matrix[0][j] = j;
  for (let i = 1; i <= bn; i++) {
    for (let j = 1; j <= an; j++)
      matrix[i][j] =
        a[j - 1] === b[i - 1]
          ? matrix[i - 1][j - 1]
          : 1 + Math.min(matrix[i - 1][j], matrix[i][j - 1], matrix[i - 1][j - 1]);
  }
  return matrix[bn][an];
}
const flattenSkillName = (name) => name.replace(/-/g, '');
function findExactSkillMatches(query, availableSkills) {
  const q = normalizeSkillName(query);
  const qFlat = flattenSkillName(q);
  return availableSkills.filter((s) => {
    const sn = normalizeSkillName(s.name);
    return sn === q || flattenSkillName(sn) === qFlat;
  });
}
export function resolveSkillName(query, availableSkills) {
  if (!query || !availableSkills || availableSkills.length === 0) return null;
  const q = normalizeSkillName(query);
  const qFlat = flattenSkillName(q);
  const exactMatches = findExactSkillMatches(query, availableSkills);
  if (exactMatches.length > 1) return null;
  if (exactMatches.length === 1) return exactMatches[0];
  const threshold = q.length >= 6 ? 2 : 1;
  let best = null;
  let bestDist = Infinity;
  let tied = false;
  for (const s of availableSkills) {
    const sn = normalizeSkillName(s.name);
    const snFlat = flattenSkillName(sn);
    let dist = levenshtein(q, sn);
    if (snFlat !== sn) dist = Math.min(dist, levenshtein(qFlat, snFlat));
    if (dist > threshold) continue;
    if (dist < bestDist) {
      bestDist = dist;
      best = s;
      tied = false;
    } else if (dist === bestDist && s !== best) tied = true;
  }
  return tied ? null : best;
}
export function parseCommand(message, availableSkills) {
  const trimmed = message.trim();
  if (!trimmed.startsWith('/')) return { type: null, skillName: null, body: message };
  if (trimmed === '/skills') return { type: 'skills', skillName: null, body: '' };
  const rest = trimmed.slice(1);
  const spaceIdx = rest.indexOf(' ');
  const cmd = spaceIdx === -1 ? rest : rest.slice(0, spaceIdx);
  const body = spaceIdx === -1 ? '' : rest.slice(spaceIdx + 1);
  if (cmd === 'skill' && body) {
    const bodyParts = body.split(/\s+/);
    const foundSkill = resolveSkillName(bodyParts[0], availableSkills);
    if (foundSkill)
      return {
        type: 'skill',
        skillName: foundSkill.name,
        body: bodyParts.slice(1).join(' ').trim(),
      };
    return { type: null, skillName: null, body: message };
  }
  const foundSkill = resolveSkillName(cmd, availableSkills);
  if (foundSkill && foundSkill.userInvocable !== false)
    return { type: 'skill', skillName: foundSkill.name, body: body.trim() };
  return { type: null, skillName: null, body: message };
}
const trimSkillBody = (body) =>
  String(body || '')
    .trim()
    .replace(/^[,:;-]+\s*/, '')
    .replace(/^(?:and|to|for|on|then|in)\b[\s,:;-]*/i, '')
    .trim();
export function detectSkillIntent(message, availableSkills) {
  if (!availableSkills || availableSkills.length === 0) return null;
  const skillPatterns = [
    /(?:use|apply|with|invoke|using|applying)\s+\/?(\w[\w-]*)\s+skill/i,
    /(?:use|apply|with|invoke|using|applying)\s+\/(\w[\w-]*)/i,
  ];
  for (const pattern of skillPatterns) {
    const match = message.match(pattern);
    if (!match) continue;
    const foundSkill = resolveSkillName(match[1].toLowerCase(), availableSkills);
    if (foundSkill)
      return {
        skillName: foundSkill.name,
        body: trimSkillBody(message.slice((match.index || 0) + match[0].length)),
      };
  }
  const loose = message.match(
    /(?:use|apply|with|invoke)\s+(?:the\s+)?(\w[\w-]*)\s+(?:to|for|on|and|then|in)\s+(.*)$/i
  );
  if (loose) {
    const matches = findExactSkillMatches(loose[1].toLowerCase(), availableSkills);
    if (matches.length === 1)
      return { skillName: matches[0].name, body: trimSkillBody(loose[2] || '') };
  }
  return null;
}
export function buildSlashCandidates(availableSkills, slashCommands) {
  const candidates = [
    { name: 'skills', label: '/skills', description: 'List available skills', kind: 'builtin' },
  ];
  const cmds =
    slashCommands && slashCommands.length > 0
      ? slashCommands
      : (availableSkills || []).filter((s) => s.userInvocable !== false);
  for (const cmd of cmds) {
    if (cmd.name === 'skills') continue;
    candidates.push({
      name: cmd.name,
      label: `/${cmd.name}`,
      description: cmd.description || '',
      kind: 'skill',
    });
  }
  return candidates;
}
export function filterSlashCandidates(query, candidates) {
  if (!query) return candidates;
  const q = flattenSkillName(query.toLowerCase());
  const prefixMatches = [];
  const substringMatches = [];
  for (const c of candidates) {
    const name = flattenSkillName(c.name.toLowerCase());
    if (name.startsWith(q)) prefixMatches.push(c);
    else if (name.includes(q)) substringMatches.push(c);
  }
  return [...prefixMatches, ...substringMatches];
}
export function formatSkillsList(availableSkills, slashCommands = []) {
  const eligibleSkills = availableSkills.filter((s) => !s.disableModelInvocation);
  if (eligibleSkills.length === 0) return 'No skills installed.';
  const list = eligibleSkills.map((s) => `- **${s.name}**: ${s.description}`).join('\n');
  let cmdList = '';
  if (slashCommands.length > 0) {
    cmdList =
      '\n\n**Commands:**\n' +
      slashCommands.map((c) => `- \`/${c.name}\`: ${c.description}`).join('\n');
    cmdList += '\n- `/skill <name> [input]`: invoke any skill by name';
  }
  return `📚 Available skills:\n${list}${cmdList}`;
}
