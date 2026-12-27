/** @fileoverview SKILL.md parser, validator, and generator aligned with the Agent Skills specification.
 * @module skillParser */
import { formatYamlString, normalizeLineEndings, parseFrontmatter } from './skillFrontmatter.js';
const MAX_NAME_LENGTH = 64;
const MAX_DESCRIPTION_LENGTH = 1024;
const MAX_COMPATIBILITY_LENGTH = 500;
export const MAX_SKILL_MARKDOWN_CHARS = 100_000;
const OPTIONAL_KEYS =
  'license compatibility allowed-tools metadata user-invocable disable-model-invocation command-dispatch command-tool command-arg-mode homepage'.split(
    ' '
  );
const KNOWN_METADATA_KEYS = new Set(['name', 'description', ...OPTIONAL_KEYS]);
const invalid = (error) => ({ valid: false, error });
export function normalizeSkillName(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '');
}
export function findNormalizedSkillNameConflict(skills, name) {
  const normalized = normalizeSkillName(name).replace(/-/g, '');
  if (!normalized) return null;
  return (
    (Array.isArray(skills) ? skills : []).find(
      (skill) =>
        skill &&
        typeof skill.name === 'string' &&
        skill.name !== name &&
        normalizeSkillName(skill.name).replace(/-/g, '') === normalized
    ) || null
  );
}
const failure = (error) => ({ valid: false, error, metadata: null, instructions: null });
export function parseSkillMarkdown(markdown, options = {}) {
  if (!markdown || typeof markdown !== 'string') {
    return failure('Empty or invalid markdown content');
  }
  if (markdown.length > MAX_SKILL_MARKDOWN_CHARS) {
    return failure(`SKILL.md exceeds ${MAX_SKILL_MARKDOWN_CHARS} characters`);
  }
  const normalized = normalizeLineEndings(markdown).replace(/^\uFEFF/, '');
  const lines = normalized.split('\n');
  if (lines[0]?.trim() !== '---') return failure('SKILL.md requires YAML frontmatter');
  const closingIndex = lines.findIndex((line, index) => index > 0 && line.trim() === '---');
  if (closingIndex === -1) return failure('Invalid frontmatter: missing closing ---');
  let metadata;
  try {
    metadata = parseFrontmatter(lines.slice(1, closingIndex).join('\n'));
  } catch (error) {
    return failure(error.message);
  }
  const input = { ...metadata };
  for (const boolField of 'user-invocable disable-model-invocation'.split(' ')) {
    if (input[boolField] !== undefined && typeof input[boolField] === 'string') {
      const value = input[boolField].trim().toLowerCase();
      if (value === 'true') input[boolField] = true;
      else if (value === 'false') input[boolField] = false;
    }
  }
  const metadataMap =
    input.metadata && typeof input.metadata === 'object' && !Array.isArray(input.metadata)
      ? { ...input.metadata }
      : {};
  if (Object.keys(metadataMap).length > 0) input.metadata = metadataMap;
  if (Array.isArray(input['allowed-tools'])) {
    input['allowed-tools'] = input['allowed-tools'].join(' ').trim();
  }
  const validation = validateMetadata(input, {
    expectedDirectoryName: options.expectedDirectoryName,
  });
  if (!validation.valid) return failure(validation.error);
  return {
    valid: true,
    metadata: validation.metadata,
    instructions: lines
      .slice(closingIndex + 1)
      .join('\n')
      .trim(),
    raw: markdown,
  };
}
function checkNonEmptyString(normalized, field) {
  if (typeof normalized[field] !== 'string' || normalized[field].trim() === '') {
    return `Field '${field}' must be a non-empty string`;
  }
  normalized[field] = normalized[field].trim();
  return null;
}
export function validateMetadata(metadata, options = {}) {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    return invalid('Frontmatter must be a YAML mapping');
  }
  const normalized = { ...metadata };
  if (typeof normalized.name !== 'string' || normalized.name.trim() === '') {
    return invalid('Missing required field: name');
  }
  const normalizedName = normalized.name.normalize('NFKC').trim();
  if (normalizedName.length > MAX_NAME_LENGTH) {
    return invalid(`Skill name exceeds ${MAX_NAME_LENGTH} characters`);
  }
  if (normalizedName !== normalizedName.toLocaleLowerCase()) {
    return invalid('Skill name must be lowercase');
  }
  if (normalizedName.startsWith('-') || normalizedName.endsWith('-')) {
    return invalid('Skill name must not start or end with a hyphen');
  }
  if (normalizedName.includes('--')) {
    return invalid('Skill name must not contain consecutive hyphens');
  }
  if (!/^[\p{Ll}\p{Nd}-]+$/u.test(normalizedName)) {
    return invalid('Skill name contains invalid characters');
  }
  if (typeof normalized.description !== 'string' || normalized.description.trim() === '') {
    return invalid('Missing required field: description');
  }
  const normalizedDescription = normalized.description.trim();
  if (normalizedDescription.length > MAX_DESCRIPTION_LENGTH) {
    return invalid(`Description exceeds ${MAX_DESCRIPTION_LENGTH} characters`);
  }
  if (normalized.license !== undefined) {
    const error = checkNonEmptyString(normalized, 'license');
    if (error) return invalid(error);
  }
  if (normalized.compatibility !== undefined) {
    if (typeof normalized.compatibility !== 'string') {
      return invalid("Field 'compatibility' must be a string");
    }
    const compatibility = normalized.compatibility.trim();
    if (compatibility.length === 0 || compatibility.length > MAX_COMPATIBILITY_LENGTH) {
      return invalid(`Field 'compatibility' must be 1-${MAX_COMPATIBILITY_LENGTH} characters`);
    }
    normalized.compatibility = compatibility;
  }
  if (normalized['allowed-tools'] !== undefined) {
    const error = checkNonEmptyString(normalized, 'allowed-tools');
    if (error) return invalid(error);
  }
  if (normalized.metadata !== undefined) {
    if (
      !normalized.metadata ||
      typeof normalized.metadata !== 'object' ||
      Array.isArray(normalized.metadata)
    ) {
      return invalid("Field 'metadata' must be a key-value mapping");
    }
    const metadataMap = {};
    for (const [key, value] of Object.entries(normalized.metadata)) {
      const metadataKey = String(key).trim();
      if (!metadataKey) return invalid("Field 'metadata' contains an empty key");
      metadataMap[metadataKey] =
        value !== null && typeof value === 'object' ? value : String(value ?? '');
    }
    normalized.metadata = metadataMap;
  }
  for (const boolField of 'user-invocable disable-model-invocation'.split(' ')) {
    if (normalized[boolField] !== undefined && typeof normalized[boolField] !== 'boolean') {
      return invalid(`Field '${boolField}' must be a boolean`);
    }
  }
  for (const strField of 'command-dispatch command-tool command-arg-mode homepage'.split(' ')) {
    if (normalized[strField] === undefined) continue;
    const error = checkNonEmptyString(normalized, strField);
    if (error) return invalid(error);
  }
  if (
    normalized['command-dispatch'] !== undefined &&
    !['tool'].includes(normalized['command-dispatch'])
  ) {
    return invalid("Field 'command-dispatch' must be one of: tool");
  }
  if (
    typeof options.expectedDirectoryName === 'string' &&
    options.expectedDirectoryName.trim() !== ''
  ) {
    const expected = options.expectedDirectoryName.normalize('NFKC').trim();
    if (expected !== normalizedName) {
      return invalid(`Skill name '${normalizedName}' must match directory '${expected}'`);
    }
  }
  const resultMetadata = { name: normalizedName, description: normalizedDescription };
  for (const key of OPTIONAL_KEYS) {
    if (normalized[key] !== undefined) resultMetadata[key] = normalized[key];
  }
  for (const [key, value] of Object.entries(normalized)) {
    if (!KNOWN_METADATA_KEYS.has(key)) resultMetadata[key] = value;
  }
  return { valid: true, metadata: resultMetadata };
}
export function generateSkillMarkdown({ name, description, instructions, options = {} }) {
  const frontmatterLines = [
    '---',
    `name: ${formatYamlString(name || '')}`,
    `description: ${formatYamlString(description || '')}`,
  ];
  for (const [key, value] of [
    ['license', options.license],
    ['compatibility', options.compatibility],
    ['allowed-tools', options['allowed-tools']],
  ]) {
    if (typeof value === 'string' && value.trim() !== '') {
      frontmatterLines.push(`${key}: ${formatYamlString(value.trim())}`);
    }
  }
  for (const [fmKey, optKey] of [
    ['user-invocable', 'userInvocable'],
    ['disable-model-invocation', 'disableModelInvocation'],
    ['command-dispatch', 'commandDispatch'],
    ['command-tool', 'commandTool'],
    ['command-arg-mode', 'commandArgMode'],
    ['homepage', 'homepage'],
  ]) {
    const value = options[optKey] ?? options[fmKey];
    if (value === undefined || value === null || value === '') continue;
    if (typeof value === 'boolean') frontmatterLines.push(`${fmKey}: ${value}`);
    else frontmatterLines.push(`${fmKey}: ${formatYamlString(String(value))}`);
  }
  const metadata = options.metadata;
  if (metadata && typeof metadata === 'object' && !Array.isArray(metadata)) {
    const entries = Object.entries(metadata).sort(([left], [right]) => left.localeCompare(right));
    if (entries.length > 0) frontmatterLines.push('metadata:');
    for (const [key, value] of entries) {
      const safeKey = String(key).trim();
      if (!safeKey) continue;
      if (value !== null && typeof value === 'object') {
        frontmatterLines.push(`  ${safeKey}: ${JSON.stringify(value)}`);
      } else {
        frontmatterLines.push(`  ${safeKey}: ${formatYamlString(String(value ?? ''))}`);
      }
    }
  }
  frontmatterLines.push('---');
  const body = typeof instructions === 'string' ? instructions.trim() : '';
  return body ? `${frontmatterLines.join('\n')}\n\n${body}\n` : `${frontmatterLines.join('\n')}\n`;
}
function slugifySkillName(value, fallback = 'instruction') {
  const slug = normalizeSkillName(
    String(value || '')
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '')
  );
  return slug.slice(0, MAX_NAME_LENGTH).replace(/-+$/g, '') || fallback;
}
function allocateUniqueSkillName(base, takenSkills) {
  const isTaken = (candidate) =>
    takenSkills.some((skill) => skill?.name === candidate) ||
    Boolean(findNormalizedSkillNameConflict(takenSkills, candidate));
  if (!isTaken(base)) return base;
  for (let suffix = 2; suffix < 10_000; suffix += 1) {
    const tail = `-${suffix}`;
    const stem = base.slice(0, Math.max(1, MAX_NAME_LENGTH - tail.length)).replace(/-+$/g, '');
    const candidate = `${stem}${tail}`;
    if (!isTaken(candidate)) return candidate;
  }
  return '';
}
export function convertInstructionsToSkills(instructions, pinnedIds = [], existingSkills = []) {
  const list = Array.isArray(instructions) ? instructions : [];
  const pinnedOrder = new Map(
    (Array.isArray(pinnedIds) ? pinnedIds : []).map((id, index) => [id, index])
  );
  const taken = (Array.isArray(existingSkills) ? existingSkills : [])
    .filter((skill) => skill && typeof skill.name === 'string')
    .map((skill) => ({ name: skill.name }));
  const converted = [];
  const skipped = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') {
      skipped.push({ id: null, name: '', reason: 'invalid_record' });
      continue;
    }
    const name = typeof item.name === 'string' ? item.name.trim() : '';
    const content = typeof item.content === 'string' ? item.content.trim() : '';
    if (!name || !content) {
      skipped.push({
        id: item.id ?? null,
        name,
        reason: !name ? 'missing_name' : 'missing_content',
      });
      continue;
    }
    const fallbackSlug = item.id ? slugifySkillName(`instruction-${item.id}`) : 'instruction';
    const uniqueName = allocateUniqueSkillName(slugifySkillName(name, fallbackSlug), taken);
    if (!uniqueName) {
      skipped.push({ id: item.id ?? null, name, reason: 'name_collision' });
      continue;
    }
    const firstLine = content.split(/\r?\n/).find((line) => line.trim()) || name;
    const description = firstLine.replace(/\s+/g, ' ').trim().slice(0, MAX_DESCRIPTION_LENGTH);
    const pinnedIndex = pinnedOrder.has(item.id) ? pinnedOrder.get(item.id) : -1;
    const tags = Array.isArray(item.tags)
      ? item.tags.map((tag) => String(tag ?? '').trim()).filter(Boolean)
      : [];
    const modalities = Array.isArray(item.modalities)
      ? item.modalities.map((mod) => String(mod ?? '').trim()).filter(Boolean)
      : [];
    const toolChoice = Array.isArray(item.tool_choice)
      ? item.tool_choice.map((choice) => String(choice ?? '').trim()).filter(Boolean)
      : typeof item.tool_choice === 'string'
        ? item.tool_choice.trim()
        : '';
    const metadata = {
      source: 'instruction',
      ...(item.id != null && String(item.id).trim()
        ? { instructionId: String(item.id).trim() }
        : {}),
      ...(pinnedIndex >= 0 ? { pinned: true, pinnedOrder: pinnedIndex } : {}),
      ...(tags.length ? { tags } : {}),
      ...(modalities.length ? { modalities } : {}),
      ...(Array.isArray(toolChoice)
        ? toolChoice.length
          ? { toolChoice }
          : {}
        : toolChoice
          ? { toolChoice }
          : {}),
    };
    const skillMd = generateSkillMarkdown({
      name: uniqueName,
      description,
      instructions: content,
      options: { metadata },
    });
    const parsed = parseSkillMarkdown(skillMd);
    if (!parsed.valid) {
      skipped.push({ id: item.id ?? null, name, reason: parsed.error });
      continue;
    }
    taken.push({ name: uniqueName });
    converted.push({
      id: item.id ?? null,
      originalName: name,
      name: uniqueName,
      pinned: pinnedIndex >= 0,
      skillMd,
      metadata: parsed.metadata,
    });
  }
  return { converted, skipped };
}
