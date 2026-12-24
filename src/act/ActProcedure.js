/**
 * @fileoverview Pure compiler, validator, and SKILL.md block serializer for
 * bounded Act procedures. Procedures hold semantic steps and parameterized
 * value slots only: no raw values, page text, selectors, coordinates, or frame
 * identifiers.
 * @module ActProcedure
 */
// prettier-ignore
export const ACT_PROCEDURE_VERSION = 1,
  ACT_PROCEDURE_FENCE = 'promptpaul-procedure',
  ACT_PROCEDURE_LIMITS = Object.freeze({
    maxSteps: 16,
    maxLabelChars: 160,
    maxRoleChars: 40,
    maxSlotKeyChars: 40,
    maxExpectHintChars: 120,
    maxSerializedChars: 12_000,
  }),
  ALLOWED_PROCEDURE_TOOLS = Object.freeze(new Set(['page_click', 'page_input', 'page_set_value', 'page_select', 'page_open_link'])),
  PROCEDURE_VALUE_ARGUMENTS = Object.freeze({
    page_input: 'text',
    page_set_value: 'value',
    page_select: 'option',
  });
// prettier-ignore
const EXPECT_TYPES = new Set(['url_change', 'state_change', 'checked', 'value_set']),
  RISK_CLASSES = new Set(['low', 'medium', 'high']),
  VALUE_BEARING_TOOLS = new Set(Object.keys(PROCEDURE_VALUE_ARGUMENTS)),
  SLOT_KEY_PREFIXES = { page_input: 'input', page_set_value: 'value', page_select: 'select' },
  MAX_ORIGIN_CHARS = 2_048,
  SLOT_KEY_PATTERN = /^[a-z][a-z0-9_]*$/,
  PROCEDURE_KEYS = new Set(['version', 'origin', 'steps', 'createdAt']),
  STEP_KEYS = new Set(['index', 'tool', 'role', 'label', 'valueSlot', 'expect', 'riskClass']),
  SLOT_KEYS = new Set(['key', 'label', 'sensitive']),
  EXPECT_KEYS = new Set(['type', 'hint']),
  FORBIDDEN_KEYS = new Set(['selector', 'xpath', 'value', 'rawValue', 'coords', 'x', 'y', 'frameId', 'snapshotId']),
  SECRET_PATTERNS = Object.freeze([
    /\bbearer\s+[a-z0-9._~+/=-]{8,}/i,
    /\b(?:sk|pk|rk|ak)-[a-z0-9_-]{8,}/i,
    /\bAIza[0-9A-Za-z_-]{10,}/,
    /\bgh[pousr]_[A-Za-z0-9]{10,}/,
    /\bxox[abposr]-[A-Za-z0-9-]{8,}/i,
    /\b(?:password|passwd|passcode|token|secret|api[-_ ]?key|access[-_ ]?key|private[-_ ]?key|client[-_ ]?secret)\s*[:=]\s*\S+/i,
  ]),
  SENSITIVE_FIELD_PATTERN =
    /password|passcode|passphrase|one[-_ ]?time|\botp\b|\b2fa\b|\bmfa\b|verification code|security code|\bcvv\b|\bcvc\b|\bcard\b|credit card|debit card|\bssn\b|social security|api[-_ ]?key|secret|credential|token|\bpin\b|payment|checkout|purchase|billing/i,
  FENCE = '```',
  PROCEDURE_BLOCK_PATTERN = new RegExp('^[ \\t]*' + FENCE + ACT_PROCEDURE_FENCE + '[ \\t]*\\r?\\n([\\s\\S]*?)\\r?\\n[ \\t]*' + FENCE + '[ \\t]*$', 'm');
// prettier-ignore
const refuse = (error, reason) => ({ ok: false, error, reason }),
  isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value),
  normalizeText = (value) => Array.from(String(value ?? '')).map((char) => (char.codePointAt(0) < 32 || char.codePointAt(0) === 127 ? ' ' : char)).join('').replace(/\s+/g, ' ').trim(),
  normalizeLabel = (value) => normalizeText(value).slice(0, ACT_PROCEDURE_LIMITS.maxLabelChars),
  normalizeRole = (value) => normalizeText(value).toLowerCase().slice(0, ACT_PROCEDURE_LIMITS.maxRoleChars),
  normalizeHint = (value) => normalizeText(value).slice(0, ACT_PROCEDURE_LIMITS.maxExpectHintChars),
  containsSecretPattern = (text) => SECRET_PATTERNS.some((pattern) => pattern.test(String(text ?? ''))),
  describesSensitiveField = (...parts) => SENSITIVE_FIELD_PATTERN.test(parts.map((part) => String(part ?? '')).join(' ')) || containsSecretPattern(parts.join(' ')),
  findExtraKey = (object, allowedKeys) => Object.keys(object).find((key) => !allowedKeys.has(key)) || '',
  extraKeyError = (scope, key) => (FORBIDDEN_KEYS.has(key) ? `${scope} must not include '${key}'.` : `${scope} has an unsupported field '${key}'.`);
function normalizeOrigin(value, exact = false) {
  if (typeof value !== 'string') return '';
  const text = value.trim();
  if (!text || text.length > MAX_ORIGIN_CHARS) return '';
  let url;
  try {
    url = new URL(text);
  } catch (_) {
    return '';
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return '';
  if (exact && value !== url.origin) return '';
  return url.origin;
}
function normalizeTimestamp(now) {
  const date = now === undefined || now === null ? new Date() : new Date(now);
  return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
}
function isCanonicalTimestamp(value) {
  if (typeof value !== 'string' || value.length > 32) return false;
  const date = new Date(value);
  return !Number.isNaN(date.getTime()) && date.toISOString() === value;
}
function nextSlotKey(counters, tool) {
  const prefix = SLOT_KEY_PREFIXES[tool];
  const count = (counters.get(prefix) || 0) + 1;
  counters.set(prefix, count);
  return `${prefix}_${count}`;
}
// prettier-ignore
function compileExpect(receipt, tool) {
  const declared = String(receipt?.expect?.type || '');
  let type = EXPECT_TYPES.has(declared) ? declared : '';
  const evidenceKind = String(receipt?.evidence?.kind || '');
  if (!type) {
    if (evidenceKind === 'navigation_observed' || evidenceKind === 'route_changed') type = 'url_change';
    else if (evidenceKind === 'checked') type = 'checked';
    else if (evidenceKind === 'scroll_position') type = 'state_change';
    else if (VALUE_BEARING_TOOLS.has(tool) && receipt?.evidence?.matched === true) type = 'value_set';
  }
  if (!type) return null;
  const hint = normalizeHint(receipt?.expect?.hint);
  return hint ? { type, hint } : { type };
}
function compileRiskClass(receipt) {
  const risk = String(receipt?.riskClass || receipt?.risk || '').toLowerCase();
  return risk === 'high' ? 'high' : risk === 'medium' ? 'medium' : 'low';
}
// prettier-ignore
export function compileActProcedure({ actOutcome, origin, receipts, now } = {}) {
  if (actOutcome?.status !== 'done') {
    return refuse('outcome_not_done', 'Only a completed Act run can be compiled into a procedure.');
  }
  const normalizedOrigin = normalizeOrigin(origin);
  if (!normalizedOrigin) {
    return refuse('invalid_origin', 'Act procedure origin must be an HTTP(S) origin without credentials.');
  }
  if (receipts !== undefined && !Array.isArray(receipts)) {
    return refuse('invalid_receipts', 'Act procedure receipts must be an array.');
  }
  const steps = [];
  const slotCounters = new Map();
  for (const receipt of Array.isArray(receipts) ? receipts : []) {
    if (!isPlainObject(receipt) || receipt.disposition !== 'delivered_verified') continue;
    if (receipt.evidence?.matched === false) continue;
    const tool = String(receipt.tool || '');
    if (!ALLOWED_PROCEDURE_TOOLS.has(tool)) continue;
    const label = normalizeLabel(receipt.label);
    if (!label) continue;
    if (receipt.sensitive === true || describesSensitiveField(receipt.label, receipt.role, receipt.inputType, receipt.autocomplete, receipt.expect?.hint)) {
      return refuse('sensitive_step', 'A verified step targets a sensitive or secret-bearing field and cannot be stored.');
    }
    if (steps.length >= ACT_PROCEDURE_LIMITS.maxSteps) {
      return refuse('too_many_steps', `Act procedures are limited to ${ACT_PROCEDURE_LIMITS.maxSteps} steps.`);
    }
    steps.push({
      index: steps.length,
      tool,
      role: normalizeRole(receipt.role) || 'generic',
      label,
      valueSlot: VALUE_BEARING_TOOLS.has(tool) ? { key: nextSlotKey(slotCounters, tool), label, sensitive: false } : null,
      expect: compileExpect(receipt, tool),
      riskClass: compileRiskClass(receipt),
    });
  }
  if (steps.length === 0) {
    return refuse('no_steps', 'No verified, allowed Act actions could be compiled.');
  }
  const procedure = {
    version: ACT_PROCEDURE_VERSION,
    origin: normalizedOrigin,
    steps,
    createdAt: normalizeTimestamp(now),
  };
  const validation = validateActProcedure(procedure);
  if (!validation.ok) return refuse('invalid_procedure', validation.error);
  return { ok: true, procedure: validation.procedure };
}
function validateNormalized(value, normalize, maxChars, field) {
  if (typeof value !== 'string') return `${field} must be a string.`;
  const normalized = normalize(value);
  if (!normalized) return `${field} must not be empty.`;
  if (value !== normalized) {
    return `${field} must be normalized, single-line text no longer than ${maxChars} characters.`;
  }
  return '';
}
// prettier-ignore
function validateValueSlot(value) {
  if (value === null) return { value: null };
  if (!isPlainObject(value)) return { error: "'valueSlot' must be null or an object." };
  const extra = findExtraKey(value, SLOT_KEYS);
  if (extra) return { error: extraKeyError("'valueSlot'", extra) };
  if (typeof value.key !== 'string' || value.key.length > ACT_PROCEDURE_LIMITS.maxSlotKeyChars || !SLOT_KEY_PATTERN.test(value.key)) {
    return {
      error: "'valueSlot.key' must start with a lowercase letter and contain only lowercase letters, digits, or underscores.",
    };
  }
  const labelError = validateNormalized(value.label, normalizeLabel, ACT_PROCEDURE_LIMITS.maxLabelChars, "'valueSlot.label'");
  if (labelError) return { error: labelError };
  if (typeof value.sensitive !== 'boolean') {
    return { error: "'valueSlot.sensitive' must be a boolean." };
  }
  if (describesSensitiveField(value.key, value.label)) {
    return { error: "'valueSlot' must not describe a sensitive or secret-bearing field." };
  }
  return { value: { key: value.key, label: value.label, sensitive: value.sensitive } };
}
// prettier-ignore
function validateExpect(value) {
  if (value === null) return { value: null };
  if (!isPlainObject(value)) return { error: "'expect' must be null or an object." };
  const extra = findExtraKey(value, EXPECT_KEYS);
  if (extra) return { error: extraKeyError("'expect'", extra) };
  if (!EXPECT_TYPES.has(value.type)) {
    return { error: "'expect.type' must be one of: url_change, state_change, checked, value_set." };
  }
  if (!Object.hasOwn(value, 'hint')) return { value: { type: value.type } };
  const hintError = validateNormalized(value.hint, normalizeHint, ACT_PROCEDURE_LIMITS.maxExpectHintChars, "'expect.hint'");
  if (hintError) return { error: hintError };
  if (describesSensitiveField(value.hint)) {
    return { error: "'expect.hint' must not contain sensitive or secret-shaped text." };
  }
  return { value: { type: value.type, hint: value.hint } };
}
// prettier-ignore
function validateStep(value, index) {
  if (!isPlainObject(value)) return { error: 'Step must be an object.' };
  const extra = findExtraKey(value, STEP_KEYS);
  if (extra) return { error: extraKeyError('Step', extra) };
  if (value.index !== index) return { error: `Step index must be ${index}.` };
  if (!ALLOWED_PROCEDURE_TOOLS.has(value.tool)) return { error: 'Step tool is not allowed.' };
  const roleError = validateNormalized(value.role, normalizeRole, ACT_PROCEDURE_LIMITS.maxRoleChars, "'role'");
  if (roleError) return { error: roleError };
  const labelError = validateNormalized(value.label, normalizeLabel, ACT_PROCEDURE_LIMITS.maxLabelChars, "'label'");
  if (labelError) return { error: labelError };
  const slot = validateValueSlot(value.valueSlot);
  if (slot.error) return slot;
  const expect = validateExpect(value.expect);
  if (expect.error) return expect;
  if (!RISK_CLASSES.has(value.riskClass)) {
    return { error: "'riskClass' must be one of: low, medium, high." };
  }
  const needsSlot = VALUE_BEARING_TOOLS.has(value.tool);
  if (needsSlot && !slot.value) return { error: 'A value-bearing step requires a valueSlot.' };
  if (!needsSlot && slot.value) return { error: 'Only value-bearing steps may carry a valueSlot.' };
  if (describesSensitiveField(value.label, value.role, slot.value?.label, expect.value?.hint)) {
    return { error: 'Step must not describe a sensitive or secret-bearing field.' };
  }
  return {
    step: {
      index,
      tool: value.tool,
      role: value.role,
      label: value.label,
      valueSlot: slot.value,
      expect: expect.value,
      riskClass: value.riskClass,
    },
  };
}
export function validateActProcedure(value) {
  if (!isPlainObject(value)) return { ok: false, error: 'Act procedure must be an object.' };
  const extra = findExtraKey(value, PROCEDURE_KEYS);
  if (extra) return { ok: false, error: extraKeyError('Act procedure', extra) };
  if (value.version !== ACT_PROCEDURE_VERSION) {
    return { ok: false, error: `Act procedure version must be ${ACT_PROCEDURE_VERSION}.` };
  }
  if (!normalizeOrigin(value.origin, true)) {
    return {
      ok: false,
      error: 'Act procedure origin must be an exact normalized HTTP(S) origin without credentials.',
    };
  }
  if (!isCanonicalTimestamp(value.createdAt)) {
    return { ok: false, error: 'Act procedure createdAt must be an ISO-8601 UTC timestamp.' };
  }
  if (!Array.isArray(value.steps)) {
    return { ok: false, error: 'Act procedure steps must be an array.' };
  }
  if (value.steps.length === 0) {
    return { ok: false, error: 'Act procedure requires at least one step.' };
  }
  if (value.steps.length > ACT_PROCEDURE_LIMITS.maxSteps) {
    return {
      ok: false,
      error: `Act procedure is limited to ${ACT_PROCEDURE_LIMITS.maxSteps} steps.`,
    };
  }
  const steps = [];
  for (let index = 0; index < value.steps.length; index += 1) {
    const result = validateStep(value.steps[index], index);
    if (result.error) return { ok: false, error: `Step ${index}: ${result.error}` };
    steps.push(result.step);
  }
  return {
    ok: true,
    procedure: {
      version: ACT_PROCEDURE_VERSION,
      origin: value.origin,
      steps,
      createdAt: value.createdAt,
    },
  };
}
// prettier-ignore
export function serializeActProcedureBlock(procedure) {
  const validation = validateActProcedure(procedure);
  if (!validation.ok) {
    throw new TypeError(`Cannot serialize an invalid Act procedure: ${validation.error}`);
  }
  const block = `${FENCE}${ACT_PROCEDURE_FENCE}\n${JSON.stringify(validation.procedure, null, 2)}\n${FENCE}`;
  if (block.length > ACT_PROCEDURE_LIMITS.maxSerializedChars) {
    throw new RangeError(`Act procedure block exceeds ${ACT_PROCEDURE_LIMITS.maxSerializedChars} characters.`);
  }
  return block;
}
export function parseActProcedureFromMarkdown(markdown) {
  if (typeof markdown !== 'string') return null;
  const match = markdown.match(PROCEDURE_BLOCK_PATTERN);
  if (!match) return null;
  if (match[0].length > ACT_PROCEDURE_LIMITS.maxSerializedChars) {
    return {
      ok: false,
      error: `Act procedure block exceeds ${ACT_PROCEDURE_LIMITS.maxSerializedChars} characters.`,
    };
  }
  let parsed;
  try {
    parsed = JSON.parse(match[1]);
  } catch (_) {
    return { ok: false, error: 'Act procedure block is not valid JSON.' };
  }
  return validateActProcedure(parsed);
}
