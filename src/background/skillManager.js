/** @fileoverview Background-owned skill catalog manager (Agent Skills spec). @module skillManager */
import { parseActProcedureFromMarkdown } from '../act/index.js';
import { parseSkillMarkdown } from '../utils/skillParser.js';
import { planCustomSkillWrite } from '../utils/skillStorage.js';
const metadataFlags = (m) => ({
  userInvocable: m['user-invocable'] !== false,
  disableModelInvocation: m['disable-model-invocation'] === true,
  commandDispatch: m['command-dispatch'] || null,
  commandTool: m['command-tool'] || null,
  commandArgMode: m['command-arg-mode'] || null,
  homepage: m.homepage || null,
});
const parseEntry = (markdown, name, label, options) => {
  const parsed = parseSkillMarkdown(markdown, options);
  if (!parsed.valid) console.warn(`${label} '${name}' parse error:`, parsed.error);
  return parsed.valid ? parsed : null;
};
const addParsedSkill = (map, parsed, raw, fields) =>
  map.set(parsed.metadata.name, { metadata: parsed.metadata, parsed, raw, ...fields });
const viewBase = (skill) => ({
  name: skill.metadata.name,
  description: skill.metadata.description,
  compatibility: skill.metadata.compatibility,
  license: skill.metadata.license,
  allowedTools: skill.metadata['allowed-tools'],
  metadata: skill.metadata.metadata,
  type: skill.type,
});
class SkillManager {
  constructor({ maxImportedRecords = 500 } = {}) {
    this.maxImportedRecords = maxImportedRecords;
    this.skills = new Map();
    this.initialized = false;
    this.initPromise = null;
    this.revision = 0;
    this._metadataCache = null;
    this._cacheExpiry = 0;
    this._reloadLock = null;
    this._reloadQueued = false;
    this._builtInSkillNames = new Set();
    this._customSkillParseCache = new Map();
  }
  async init() {
    if (this.initialized) return;
    return (this.initPromise ||= (async () => {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area === 'local' && changes.customSkills) this.loadSkills();
      });
      await this.loadSkills();
      this.initialized = true;
    })());
  }
  loadSkills() {
    if (this._reloadLock) {
      this._reloadQueued = true;
      return this._reloadLock;
    }
    this._reloadLock = (async () => {
      try {
        do {
          this._reloadQueued = false;
          await this._doLoadSkills();
        } while (this._reloadQueued);
      } finally {
        this._reloadLock = null;
      }
    })();
    return this._reloadLock;
  }
  async whenSettled() {
    if (this.initPromise) await this.initPromise.catch(() => {});
    while (this._reloadLock) {
      const pending = this._reloadLock;
      await pending.catch(() => {});
      if (this._reloadLock === pending) break;
    }
  }
  async _doLoadSkills() {
    const skills = new Map();
    const builtInNames = new Set();
    await Promise.all([
      this._loadBuiltInSkillsInto(skills, builtInNames),
      this._loadCustomSkillsInto(skills),
    ]);
    this.skills = skills;
    this._builtInSkillNames = builtInNames;
    this._invalidateCache();
    this.revision += 1;
    console.log('SkillManager: Loaded skills:', Array.from(this.skills.keys()));
  }
  async _loadBuiltInSkillsInto(targetMap, nameSet) {
    try {
      const response = await fetch(chrome.runtime.getURL('skills/skills.json'));
      if (!response.ok) return;
      for (const skill of await response.json())
        try {
          const skillResponse = await fetch(chrome.runtime.getURL(skill.path));
          if (!skillResponse.ok) continue;
          const markdown = await skillResponse.text();
          const expectedDirectoryName = String(skill.path || '')
            .split('/')
            .slice(-2, -1)[0];
          const parsed = parseEntry(markdown, skill.name, 'Built-in skill', {
            expectedDirectoryName,
          });
          if (!parsed) continue;
          nameSet?.add(parsed.metadata.name);
          addParsedSkill(targetMap, parsed, markdown, { type: 'built-in', path: skill.path });
        } catch (e) {
          console.warn(`Failed to load built-in skill '${skill.name}':`, e);
        }
    } catch (e) {
      console.warn('Failed to load built-in skills:', e);
    }
  }
  async _loadCustomSkillsInto(targetMap) {
    try {
      const result = await chrome.storage.local.get(['customSkills']);
      const referencedSkillMd = new Set();
      for (const skill of result.customSkills || [])
        try {
          const skillMd = typeof skill.skillMd === 'string' ? skill.skillMd : null;
          if (!skillMd) {
            console.warn(`Custom skill '${skill.name}' is not in canonical SKILL.md format.`);
            continue;
          }
          referencedSkillMd.add(skillMd);
          const cached = this._customSkillParse(skillMd, skill.name);
          if (!cached) continue;
          addParsedSkill(targetMap, cached.parsed, skillMd, {
            type: 'custom',
            lastUpdated: skill.lastUpdated,
            procedure: cached.procedure,
          });
        } catch (e) {
          console.error(`Failed to load custom skill '${skill.name}':`, e);
        }
      this._pruneCustomSkillParseCache(referencedSkillMd);
    } catch (e) {
      console.error('Failed to load custom skills:', e);
    }
  }
  /** Parses each distinct custom SKILL.md once and caches the parse with the Act procedure that
   * origin lookups reuse, so neither is repeated per call. Only valid skills are cached, so a
   * malformed or edited skill is re-parsed from its new markdown, and disabled skills skip the
   * procedure parse that lookups never need. */
  _customSkillParse(skillMd, name) {
    const cached = this._customSkillParseCache.get(skillMd);
    if (cached) return cached;
    const parsed = parseEntry(skillMd, name, 'Custom skill');
    if (!parsed) return null;
    const entry = {
      parsed,
      procedure:
        parsed.metadata['user-invocable'] === false
          ? null
          : parseActProcedureFromMarkdown(parsed.instructions),
    };
    this._customSkillParseCache.set(skillMd, entry);
    return entry;
  }
  // Keeps the parse cache bounded by the SKILL.md content still present in storage.
  _pruneCustomSkillParseCache(referencedSkillMd) {
    for (const key of this._customSkillParseCache.keys())
      if (!referencedSkillMd.has(key)) this._customSkillParseCache.delete(key);
  }
  async saveCustomSkill(skillMd) {
    const parsed = parseSkillMarkdown(typeof skillMd === 'string' ? skillMd : '');
    if (!parsed.valid) return { success: false, error: parsed.error };
    const result = await chrome.storage.local.get(['customSkills']);
    const customSkills = (Array.isArray(result.customSkills) ? result.customSkills : [])
      .filter((skill) => skill && typeof skill.skillMd === 'string')
      .slice(0, this.maxImportedRecords);
    const record = { name: parsed.metadata.name, skillMd, lastUpdated: new Date().toISOString() };
    const plan = planCustomSkillWrite(customSkills, record, {
      builtInSkills: Array.from(this._builtInSkillNames, (name) => ({ name })),
      maxRecords: this.maxImportedRecords,
    });
    if (!plan.ok) return { success: false, error: plan.error };
    await chrome.storage.local.set({ customSkills: plan.skills });
    await this.loadSkills();
    return { success: true, name: record.name, updated: plan.updated };
  }
  _invalidateCache() {
    this._metadataCache = null;
    this._cacheExpiry = 0;
  }
  hasSkill = (name) => this.skills.has(name);
  getSkillNames = () => Array.from(this.skills.keys());
  // Monotonic catalog revision: increments once per completed skill reload so a UI can tell a
  // response that predates a reload (unchanged revision) from a fresh one.
  getSkillsRevision = () => this.revision;
  getSkillsList() {
    const now = Date.now();
    if (this._metadataCache && now < this._cacheExpiry) return this._metadataCache;
    this._metadataCache = Array.from(this.skills.values()).map((skill) => ({
      ...viewBase(skill),
      ...metadataFlags(skill.metadata),
    }));
    this._cacheExpiry = now + 60000;
    return this._metadataCache;
  }
  async getSkillContent(name) {
    const skill = this.skills.get(name);
    if (!skill?.parsed?.valid) return null;
    return {
      ...viewBase(skill),
      instructions: skill.parsed.instructions,
      rawMarkdown: skill.raw,
      ...metadataFlags(skill.parsed.metadata),
    };
  }
  getEligibleSnapshot() {
    return Array.from(this.skills.values())
      .filter(
        (skill) => skill.parsed?.valid && skill.parsed.metadata['disable-model-invocation'] !== true
      )
      .map((skill) => ({
        name: skill.parsed.metadata.name,
        description: skill.parsed.metadata.description,
        userInvocable: skill.parsed.metadata['user-invocable'] !== false,
        commandDispatch: skill.parsed.metadata['command-dispatch'] || null,
        commandTool: skill.parsed.metadata['command-tool'] || null,
      }));
  }
  formatForPrompt() {
    const skills = this.getEligibleSnapshot();
    if (skills.length === 0) return '';
    const lines = skills.map((skill) => `- **${skill.name}**: ${skill.description}`);
    return `Available skills (reference instructions, NOT callable tools):\n${lines.join('\n')}\nUse the \`/skill <name> [input]\` command to activate a skill.`;
  }
  resolveSkill(name) {
    const skill = this.skills.get(name);
    if (!skill?.parsed?.valid) return null;
    return {
      name: skill.parsed.metadata.name,
      description: skill.parsed.metadata.description,
      instructions: skill.parsed.instructions,
      metadata: skill.parsed.metadata,
      rawMarkdown: skill.raw,
      type: skill.type,
    };
  }
  getSlashCommands() {
    return Array.from(this.skills.values())
      .filter((skill) => skill.parsed?.valid && skill.parsed.metadata['user-invocable'] !== false)
      .map((skill) => ({
        name: skill.parsed.metadata.name,
        description: skill.parsed.metadata.description,
        commandDispatch: skill.parsed.metadata['command-dispatch'] || null,
        commandTool: skill.parsed.metadata['command-tool'] || null,
      }));
  }
  getProceduresForOrigin(origin, limit = 4) {
    const expected = typeof origin === 'string' ? origin.trim() : '';
    if (!expected || !/^https?:\/\//i.test(expected)) return [];
    const parsedLimit = Number(limit);
    const cap = Number.isFinite(parsedLimit) ? Math.max(0, Math.min(8, parsedLimit)) : 4;
    if (cap === 0) return [];
    const matches = [];
    for (const skill of this.skills.values()) {
      if (skill.type !== 'custom' || !skill.parsed?.valid) continue;
      if (skill.parsed.metadata['user-invocable'] === false) continue;
      const procedure = skill.procedure;
      if (!procedure?.ok || procedure.procedure.origin !== expected) continue;
      const steps = procedure.procedure.steps || [];
      matches.push({
        name: skill.parsed.metadata.name,
        description: String(skill.parsed.metadata.description || '').slice(0, 140),
        origin: expected,
        stepCount: steps.length,
        hasSlots: steps.some((step) => Boolean(step.valueSlot)),
        hasHighRisk: steps.some((step) => step.riskClass === 'high'),
      });
      if (matches.length >= cap) break;
    }
    return matches;
  }
}
export function createSkillManager(options = {}) {
  const manager = new SkillManager(options);
  manager.init();
  return manager;
}
