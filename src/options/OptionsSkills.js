/** @fileoverview Custom skill editing, GitHub/skills.sh import, and skill storage handlers for Options. @module OptionsSkills */
import * as parser from '../utils/skillParser.js';
export const findNormalizedSkillNameConflict = parser.findNormalizedSkillNameConflict;
import { escapeHtml } from '../utils/domSanitizer.js';
import { planCustomSkillWrite } from '../utils/skillStorage.js';
import { readBoundedResponseText } from '../utils/streamSafety.js';
import * as limits from './OptionsLimits.js';
import * as dom from './OptionsDom.js';
const FIELDS = {
  name: { id: 'skillName' },
  description: { id: 'skillDescription' },
  content: { id: 'skillContent' },
  license: { id: 'skillLicense' },
  compatibility: { id: 'skillCompatibility' },
  allowedTools: { id: 'skillAllowedTools' },
  metadata: { id: 'skillMetadata', trim: false },
  userInvocable: { id: 'skillUserInvocable', checkbox: true, fallback: true },
  disableModelInvocation: { id: 'skillDisableModelInvocation', checkbox: true },
};
const isValidJson = (value) => {
  try {
    JSON.parse(value);
    return true;
  } catch {
    return false;
  }
};
const clippedDate = (value) =>
  typeof value === 'string' ? value.trim().slice(0, 128) : new Date().toISOString();
const normalizeStoredSkill = (skill) => {
  if (!skill || typeof skill !== 'object' || typeof skill.skillMd !== 'string') return null;
  const parsed = parser.parseSkillMarkdown(skill.skillMd);
  return parsed.valid
    ? {
        name: parsed.metadata.name,
        skillMd: skill.skillMd,
        lastUpdated: clippedDate(skill.lastUpdated),
      }
    : null;
};
async function readSkillMarkdown(response) {
  const length = Number(response.headers.get('content-length'));
  if (Number.isFinite(length) && length > parser.MAX_SKILL_MARKDOWN_CHARS) return null;
  const skillMd = await readBoundedResponseText(response, parser.MAX_SKILL_MARKDOWN_CHARS);
  return skillMd.endsWith(' [truncated]') ? null : skillMd;
}
async function findSkillInTree(owner, repo, tree, skillName, branch) {
  for (const file of (tree.tree || []).filter((item) => item.path?.endsWith('SKILL.md'))) {
    try {
      const url = `https://raw.githubusercontent.com/${owner}/${repo}/${branch}/${file.path}`;
      const response = await fetch(url);
      if (!response.ok) continue;
      const content = await readSkillMarkdown(response);
      const match = content?.match(/^---\s*\n[\s\S]*?name:\s*(.+?)\s*\n/);
      if (!match) continue;
      const found = match[1].trim().replace(/^["']|["']$/g, '');
      if (found === skillName || found.toLowerCase() === skillName.toLowerCase()) {
        return { skillMd: content, url };
      }
    } catch {
      /* continue */
    }
  }
  return null;
}
async function searchSkillViaGitHubAPI(owner, repo, skillName) {
  try {
    for (const branch of ['main', 'master']) {
      const response = await fetch(
        `https://api.github.com/repos/${owner}/${repo}/git/trees/${branch}?recursive=1`
      );
      if (!response.ok) continue;
      const tree = JSON.parse(
        await readBoundedResponseText(response, limits.MAX_IMPORT_FILE_BYTES)
      );
      return await findSkillInTree(owner, repo, tree, skillName, branch);
    }
    return null;
  } catch (e) {
    console.error('[Skills Import] API search failed:', e);
    return null;
  }
}
async function fetchSkillFromGitHub(owner, repo, skillName) {
  for (const branch of ['main', 'master']) {
    for (const path of [`skills/${skillName}/SKILL.md`, `${skillName}/SKILL.md`]) {
      const url = `https://raw.githubusercontent.com/${owner}/${repo}/${branch}/${path}`;
      try {
        const response = await fetch(url);
        if (!response.ok) continue;
        const skillMd = await readSkillMarkdown(response);
        if (skillMd?.trim()) {
          return { skillMd, url };
        }
      } catch {
        /* continue */
      }
    }
  }
  return searchSkillViaGitHubAPI(owner, repo, skillName);
}
function setupSkillsShImport(onImported) {
  const urlInput = dom.byId('skillsShUrl');
  const importBtn = dom.byId('importSkillsShBtn');
  const findBtn = dom.byId('findSkillsShBtn');
  const statusEl = dom.byId('skillsShStatus');
  const resetButton = () => {
    importBtn.disabled = false;
    importBtn.innerHTML = '<span class="material-symbols-outlined">add</span> Import';
  };
  findBtn.addEventListener('click', () => window.open('https://skills.sh', '_blank'));
  importBtn.addEventListener('click', async () => {
    const url = urlInput.value.trim();
    if (!url) return (statusEl.textContent = 'Please enter a skills.sh URL');
    const match = url.match(/^https?:\/\/skills\.sh\/([^/]+)\/([^/]+)\/([^/]+)\/?$/);
    if (!match)
      return (statusEl.textContent =
        'Invalid URL format. Use: https://skills.sh/owner/repo/skill-name');
    const [, owner, repo, skillName] = match;
    importBtn.disabled = true;
    importBtn.innerHTML =
      '<span class="material-symbols-outlined sync-spin">sync</span> Importing...';
    statusEl.textContent = 'Fetching skill from GitHub...';
    try {
      const fetched = await fetchSkillFromGitHub(owner, repo, skillName);
      if (!fetched)
        throw new Error(
          `Skill "${skillName}" not found in ${owner}/${repo}. The skill may be in a different location or use a different name.`
        );
      statusEl.textContent = 'Found skill, saving...';
      const parsed = parser.parseSkillMarkdown(fetched.skillMd);
      if (!parsed.valid) throw new Error(`Invalid SKILL.md: ${parsed.error}`);
      const existing = await dom.loadRecords(
        'customSkills',
        limits.MAX_IMPORTED_RECORDS,
        normalizeStoredSkill
      );
      const index = existing.findIndex((s) => s.name === parsed.metadata.name);
      if (index > -1 && !confirm(`Skill '${parsed.metadata.name}' already exists. Overwrite?`)) {
        resetButton();
        return;
      }
      const newSkill = {
        name: parsed.metadata.name,
        skillMd: fetched.skillMd,
        lastUpdated: new Date().toISOString(),
      };
      await dom.mutateRecords(
        'customSkills',
        { normalize: normalizeStoredSkill, maxRecords: limits.MAX_IMPORTED_RECORDS },
        (skills) => {
          const currentIndex = skills.findIndex((s) => s.name === newSkill.name);
          return currentIndex > -1
            ? skills.map((s, i) => (i === currentIndex ? newSkill : s))
            : [...skills, newSkill];
        }
      );
      statusEl.innerHTML =
        '<span class="ext-text-primary">✓ Successfully imported "' +
        escapeHtml(parsed.metadata.name) +
        '"</span>';
      urlInput.value = '';
      onImported();
      setTimeout(() => (statusEl.textContent = ''), 3000);
    } catch (error) {
      statusEl.textContent = `Error: ${error?.message || 'Could not import the skill.'}`;
    } finally {
      resetButton();
    }
  });
  urlInput.addEventListener('keypress', (e) => {
    if (e.key === 'Enter') importBtn.click();
  });
}
function parseMetadataField(raw) {
  const value = raw || '';
  if (!value.trim()) return { metadata: null };
  if (value.length > limits.MAX_SKILL_METADATA_CHARS)
    return { error: `Metadata must be ${limits.MAX_SKILL_METADATA_CHARS} characters or less.` };
  const trimmed = value.trim();
  if (!isValidJson(trimmed)) return { error: 'Metadata must be valid JSON object.' };
  const parsed = JSON.parse(trimmed);
  return !parsed || typeof parsed !== 'object' || Array.isArray(parsed)
    ? { error: 'Metadata must be a JSON object.' }
    : { metadata: parsed };
}
function skillsTableHtml(builtIn, custom) {
  const map = new Map();
  for (const s of builtIn) map.set(s.name, { ...s, source: 'Built-in' });
  for (const s of custom) {
    const parsed = typeof s.skillMd === 'string' ? parser.parseSkillMarkdown(s.skillMd) : null;
    const description = parsed?.valid
      ? parsed.metadata.description
      : `Invalid SKILL.md (${parsed?.error || 'canonical skillMd is required'})`;
    map.set(s.name, { ...s, description, source: 'Custom' });
  }
  return Array.from(map.values())
    .map((skill) => {
      const actions =
        skill.source === 'Custom'
          ? `<button class="edit-skill-btn" data-name="${escapeHtml(skill.name)}">Edit</button><button class="delete-skill-btn" data-name="${escapeHtml(skill.name)}">Delete</button>`
          : '<span class="text-muted" style="color: grey; font-style: italic;">Built-in (Read-only)</span>';
      return `<tr><td data-label="Name">${escapeHtml(skill.name)}</td><td data-label="Description">${escapeHtml(skill.description)}</td><td data-label="Source">${escapeHtml(skill.source)}</td><td data-label="Actions">${actions}</td></tr>`;
    })
    .join('');
}
export function setupSkillHandlers() {
  const saveBtn = dom.byId('saveSkill');
  const clearBtn = dom.byId('clearSkillForm');
  const tableBody = document.querySelector('#skillsTable tbody');
  let builtInPromise = null;
  let builtInCache = null;
  let customCache = [];
  const loadBuiltInSkills = () =>
    (builtInPromise ||= fetch(chrome.runtime.getURL('skills/skills.json'))
      .then((response) => response.json())
      .catch((e) => {
        console.warn('Failed to load built-in skills:', e);
        return [];
      }));
  function loadSkills() {
    Promise.all([
      loadBuiltInSkills(),
      dom.loadRecords('customSkills', limits.MAX_IMPORTED_RECORDS, normalizeStoredSkill),
    ]).then(([builtIn, custom]) => {
      builtInCache = builtIn;
      customCache = custom;
      tableBody.innerHTML = skillsTableHtml(builtIn, custom);
    });
  }
  function clearSkillForm() {
    const nameInput = dom.byId('skillName');
    dom.resetFormFields(FIELDS);
    if (nameInput) nameInput.disabled = false;
    dom.showStatus('Skill form cleared.');
  }
  tableBody.addEventListener('click', (event) => {
    const button = event.target.closest?.('button');
    if (!button) return;
    const skillName = button.dataset.name;
    if (button.classList.contains('edit-skill-btn')) {
      const skill = customCache.find((s) => s.name === skillName);
      const nameInput = dom.byId('skillName');
      nameInput.value = skill.name;
      nameInput.disabled = true;
      if (typeof skill.skillMd !== 'string')
        return dom.showError(`Skill '${skillName}' is not in canonical SKILL.md format.`);
      const parsed = parser.parseSkillMarkdown(skill.skillMd);
      if (!parsed.valid)
        return dom.showError(`Skill '${skillName}' could not be parsed: ${parsed.error}`);
      dom.writeFormFields(FIELDS, {
        description: parsed.metadata.description,
        content: parsed.instructions,
        license: parsed.metadata.license || '',
        compatibility: parsed.metadata.compatibility || '',
        allowedTools: parsed.metadata['allowed-tools'] || '',
        metadata: parsed.metadata.metadata ? JSON.stringify(parsed.metadata.metadata, null, 2) : '',
      });
    } else if (button.classList.contains('delete-skill-btn')) {
      if (!confirm(`Delete skill '${skillName}'?`)) return;
      dom
        .mutateLocal('customSkills', (raw) =>
          (Array.isArray(raw) ? raw : []).filter((s) => s.name !== skillName)
        )
        .then(() => {
          dom.showStatus('Skill deleted.');
          loadSkills();
          clearSkillForm();
        })
        .catch((error) => dom.showError(`Skill could not be deleted: ${error.message}`));
    }
  });
  saveBtn?.addEventListener('click', async () => {
    const fields = dom.readFormFields(FIELDS);
    const parsedMetadata = parseMetadataField(fields.metadata);
    if (parsedMetadata.error) return dom.showError(parsedMetadata.error);
    const { name, description, content, license, compatibility, allowedTools } = fields;
    if (!name || !description || !content) return dom.showError('All fields are required.');
    if (
      name.length > 64 ||
      description.length > 1_024 ||
      content.length > parser.MAX_SKILL_MARKDOWN_CHARS
    ) {
      return dom.showError(
        `Skill name, description, or content exceeds the supported size limit (${parser.MAX_SKILL_MARKDOWN_CHARS} characters for content).`
      );
    }
    const optional = {
      ...(license ? { license } : {}),
      ...(compatibility ? { compatibility } : {}),
      ...(allowedTools ? { 'allowed-tools': allowedTools } : {}),
      ...(parsedMetadata.metadata ? { metadata: parsedMetadata.metadata } : {}),
    };
    const validation = parser.validateMetadata({
      name,
      description,
      ...optional,
      'user-invocable': fields.userInvocable,
      'disable-model-invocation': fields.disableModelInvocation,
    });
    if (!validation.valid) return dom.showError(validation.error);
    const skillMd = parser.generateSkillMarkdown({
      name,
      description,
      instructions: content,
      options: {
        ...optional,
        userInvocable: fields.userInvocable,
        disableModelInvocation: fields.disableModelInvocation,
      },
    });
    if (skillMd.length > parser.MAX_SKILL_MARKDOWN_CHARS)
      return dom.showError(
        `Generated SKILL.md exceeds ${parser.MAX_SKILL_MARKDOWN_CHARS} characters.`
      );
    let updated = false;
    try {
      const builtInSkills = builtInCache || (await loadBuiltInSkills());
      await dom.mutateRecords(
        'customSkills',
        { normalize: normalizeStoredSkill, maxRecords: limits.MAX_IMPORTED_RECORDS },
        (customSkills) => {
          const plan = planCustomSkillWrite(
            customSkills,
            { name, skillMd, lastUpdated: new Date().toISOString() },
            { builtInSkills, maxRecords: limits.MAX_IMPORTED_RECORDS }
          );
          if (!plan.ok) {
            const error = new Error(plan.error);
            error.code = plan.code;
            throw error;
          }
          updated = plan.updated;
          return plan.skills;
        }
      );
      dom.showStatus(updated ? 'Skill updated.' : 'Skill added.');
      loadSkills();
      clearSkillForm();
    } catch (error) {
      if (error?.code) dom.showError(error.message);
      else dom.showError(`Skill could not be saved: ${error.message}. Your draft is preserved.`);
    }
  });
  clearBtn?.addEventListener('click', clearSkillForm);
  dom.byId('exportSkills')?.addEventListener('click', () =>
    dom.exportStorageJson('customSkills', 'prompt_paul_skills.json', (skills) => ({
      version: '2.0',
      spec: 'agentskills.io',
      exportedAt: new Date().toISOString(),
      skills,
    }))
  );
  dom.byId('importSkills')?.addEventListener('click', () => dom.byId('importSkillsFile').click());
  dom.byId('importSkillsFile')?.addEventListener('change', (event) => {
    const file = event.target.files[0];
    if (!file) return;
    dom.importStorageJson(file, {
      sizeError: 'Skill import file is too large.',
      parseError: 'Error parsing skill file.',
      storageKey: 'customSkills',
      recordsKey: 'skills',
      version: '2.0',
      maxRecords: limits.MAX_IMPORTED_RECORDS,
      invalidMessage: 'Invalid skill file format. Expected a v2 skills export.',
      overflowMessage: `Import contains more than ${limits.MAX_IMPORTED_RECORDS} skills.`,
      successMessage: (prepared) =>
        `Imported ${prepared.records.length} skills${prepared.invalidCount > 0 ? ` (${prepared.invalidCount} skipped as invalid)` : ''}.`,
      prepare: (records) => {
        const valid = records.map(normalizeStoredSkill).filter(Boolean);
        return { records: valid, invalidCount: records.length - valid.length };
      },
      merge: (existing, prepared) => {
        for (const skill of prepared.records) {
          const idx = existing.findIndex((s) => s.name === skill.name);
          if (idx > -1) existing[idx] = skill;
          else existing.push(skill);
        }
        return existing;
      },
      afterImport: loadSkills,
    });
  });
  setupSkillsShImport(loadSkills);
  loadSkills();
}
