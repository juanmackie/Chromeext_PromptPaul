/** @fileoverview Skill detection and command parsing for chat: slash commands, */
/** @module ChatSkills */
import { normalizeSkillName } from '../utils/skillParser.js';
const MAX_BAND_DISTANCE = 2;
const BAND_SCRATCH_WIDTH = 2 * MAX_BAND_DISTANCE + 3;
const bandPrevScratch = new Int32Array(BAND_SCRATCH_WIDTH);
const bandCurScratch = new Int32Array(BAND_SCRATCH_WIDTH);
function levenshteinWithin(a, b, maxDist) {
  const an = a.length;
  const bn = b.length;
  if (Math.abs(an - bn) > maxDist) return maxDist + 1;
  const width = 2 * maxDist + 3;
  const offset = maxDist + 1;
  const inf = maxDist + 1;
  let prev;
  let cur;
  if (width <= BAND_SCRATCH_WIDTH) {
    prev = bandPrevScratch;
    cur = bandCurScratch;
  } else {
    prev = new Int32Array(width);
    cur = new Int32Array(width);
  }
  prev.fill(inf);
  cur.fill(inf);
  const firstEnd = Math.min(maxDist, bn);
  for (let d = 0; d <= firstEnd; d++) prev[offset + d] = d;
  for (let i = 1; i <= an; i++) {
    cur.fill(inf);
    const dStart = Math.max(-maxDist, -i);
    const dEnd = Math.min(maxDist, bn - i);
    let rowMin = inf;
    for (let d = dStart; d <= dEnd; d++) {
      const j = i + d;
      let value;
      if (j === 0) value = i;
      else {
        const cost = a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1;
        const del = prev[offset + d + 1] + 1;
        const ins = cur[offset + d - 1] + 1;
        const sub = prev[offset + d] + cost;
        value = del < ins ? (del < sub ? del : sub) : ins < sub ? ins : sub;
      }
      if (value > inf) value = inf;
      cur[offset + d] = value;
      if (value < rowMin) rowMin = value;
    }
    if (rowMin > maxDist) return inf;
    const swap = prev;
    prev = cur;
    cur = swap;
  }
  const result = prev[offset + (bn - an)];
  return result > maxDist ? inf : result;
}
const flattenSkillName = (name) => name.replace(/-/g, '');
const catalogCache = {
  rawNames: [],
  normalized: [],
  flattened: [],
};
// Cache only the current catalog's normalized names; names are validated on every call so a
// changed catalog (customSkills reload or a new skill list) cannot serve stale entries.
function getCatalogEntries(availableSkills) {
  const count = availableSkills.length;
  const cachedNames = catalogCache.rawNames;
  if (cachedNames.length === count) {
    let unchanged = true;
    for (let i = 0; i < count; i++) {
      if (availableSkills[i].name !== cachedNames[i]) {
        unchanged = false;
        break;
      }
    }
    if (unchanged) return catalogCache;
  }
  const nextRawNames = new Array(count);
  const nextNormalized = new Array(count);
  const nextFlattened = new Array(count);
  for (let i = 0; i < count; i++) {
    const rawName = availableSkills[i].name;
    nextRawNames[i] = rawName;
    const name = normalizeSkillName(rawName);
    nextNormalized[i] = name;
    nextFlattened[i] = flattenSkillName(name);
  }
  catalogCache.rawNames = nextRawNames;
  catalogCache.normalized = nextNormalized;
  catalogCache.flattened = nextFlattened;
  return catalogCache;
}
function scanExactSkillMatches(q, qFlat, availableSkills, catalog) {
  const matches = [];
  for (let i = 0; i < availableSkills.length; i++) {
    const sn = catalog.normalized[i];
    if (sn === q || catalog.flattened[i] === qFlat) matches.push(availableSkills[i]);
  }
  return matches;
}
function findExactSkillMatches(query, availableSkills) {
  const q = normalizeSkillName(query);
  return scanExactSkillMatches(
    q,
    flattenSkillName(q),
    availableSkills,
    getCatalogEntries(availableSkills)
  );
}
export function resolveSkillName(query, availableSkills) {
  if (!query || !availableSkills || availableSkills.length === 0) return null;
  const catalog = getCatalogEntries(availableSkills);
  const q = normalizeSkillName(query);
  const qFlat = flattenSkillName(q);
  const exactMatches = scanExactSkillMatches(q, qFlat, availableSkills, catalog);
  if (exactMatches.length > 1) return null;
  if (exactMatches.length === 1) return exactMatches[0];
  const threshold = q.length >= 6 ? 2 : 1;
  let best = null;
  let bestDist = Infinity;
  let tied = false;
  for (let i = 0; i < availableSkills.length; i++) {
    const sn = catalog.normalized[i];
    const snFlat = catalog.flattened[i];
    let dist = levenshteinWithin(q, sn, threshold);
    if (snFlat !== sn) {
      const flatDist = levenshteinWithin(qFlat, snFlat, threshold);
      if (flatDist < dist) dist = flatDist;
    }
    if (dist > threshold) continue;
    if (dist < bestDist) {
      bestDist = dist;
      best = availableSkills[i];
      tied = false;
    } else if (dist === bestDist && availableSkills[i] !== best) tied = true;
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
const SKILL_INTENT_PATTERNS = [
  /(?:use|apply|with|invoke|using|applying)\s+\/?(\w[\w-]*)\s+skill/i,
  /(?:use|apply|with|invoke|using|applying)\s+\/(\w[\w-]*)/i,
];
const LOOSE_SKILL_INTENT_PATTERN =
  /(?:use|apply|with|invoke)\s+(?:the\s+)?(\w[\w-]*)\s+(?:to|for|on|and|then|in)\s+(.*)$/i;
export function detectSkillIntent(message, availableSkills) {
  if (!availableSkills || availableSkills.length === 0) return null;
  for (const pattern of SKILL_INTENT_PATTERNS) {
    const match = message.match(pattern);
    if (!match) continue;
    const foundSkill = resolveSkillName(match[1].toLowerCase(), availableSkills);
    if (foundSkill)
      return {
        skillName: foundSkill.name,
        body: trimSkillBody(message.slice((match.index || 0) + match[0].length)),
      };
  }
  const loose = message.match(LOOSE_SKILL_INTENT_PATTERN);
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
