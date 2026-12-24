/**
 * @fileoverview Pure compiler, validator, and SKILL.md block serializer for
 * bounded Act procedures. Procedures hold semantic steps and parameterized
 * value slots only: no raw values, page text, selectors, coordinates, or frame
 * identifiers.
 * @module ActProcedure
 */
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
  ALLOWED_PROCEDURE_TOOLS = Object.freeze(
    new Set('page_click page_input page_set_value page_select page_open_link'.split(' '))
  ),
  PROCEDURE_VALUE_ARGUMENTS = Object.freeze({
    page_input: 'text',
    page_set_value: 'value',
    page_select: 'option',
  });
const L = ACT_PROCEDURE_LIMITS;
const setOf = (words) => new Set(words.split(' '));
const EXPECT_TYPES = setOf('url_change state_change checked value_set'),
  RISK_CLASSES = setOf('low medium high'),
  VALUE_BEARING_TOOLS = new Set(Object.keys(PROCEDURE_VALUE_ARGUMENTS)),
  SLOT_KEY_PREFIXES = { page_input: 'input', page_set_value: 'value', page_select: 'select' },
  MAX_ORIGIN_CHARS = 2_048,
  SLOT_KEY_PATTERN = /^[a-z][a-z0-9_]*$/,
  PROCEDURE_KEYS = setOf('version origin steps createdAt'),
  STEP_KEYS = setOf('index tool role label valueSlot expect riskClass'),
  SLOT_KEYS = setOf('key label sensitive'),
  EXPECT_KEYS = setOf('type hint'),
  FORBIDDEN_KEYS = setOf('selector xpath value rawValue coords x y frameId snapshotId'),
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
  PROCEDURE_BLOCK_PATTERN =
    /^[ \t]*```promptpaul-procedure[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```[ \t]*$/m;
const refuse = (error, reason) => ({ ok: false, error, reason }),
  isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value),
  normalizeText = (value) =>
    Array.from(String(value ?? ''))
      .map((char) => (char.codePointAt(0) < 32 || char.codePointAt(0) === 127 ? ' ' : char))
      .join('')
      .replace(/\s+/g, ' ')
      .trim(),
  normalizeLabel = (value) => normalizeText(value).slice(0, L.maxLabelChars),
  normalizeRole = (value) => normalizeText(value).toLowerCase().slice(0, L.maxRoleChars),
  normalizeHint = (value) => normalizeText(value).slice(0, L.maxExpectHintChars),
  containsSecret = (text) => SECRET_PATTERNS.some((pattern) => pattern.test(String(text ?? ''))),
  describesSensitiveField = (...parts) =>
    SENSITIVE_FIELD_PATTERN.test(parts.join(' ')) || containsSecret(parts.join(' ')),
  findExtraKey = (object, allowedKeys) =>
    Object.keys(object).find((key) => !allowedKeys.has(key)) || '',
  extraKeyError = (scope, key) =>
    FORBIDDEN_KEYS.has(key)
      ? `${scope} must not include '${key}'.`
      : `${scope} has an unsupported field '${key}'.`;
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
  return exact && value !== url.origin ? '' : url.origin;
}
const normalizeTimestamp = (now) => {
  const date = now === undefined || now === null ? new Date() : new Date(now);
  return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
};
const isCanonicalTimestamp = (value) => {
  if (typeof value !== 'string' || value.length > 32) return false;
  const date = new Date(value);
  return !Number.isNaN(date.getTime()) && date.toISOString() === value;
};
function nextSlotKey(counters, tool) {
  const prefix = SLOT_KEY_PREFIXES[tool];
  const count = (counters.get(prefix) || 0) + 1;
  counters.set(prefix, count);
  return `${prefix}_${count}`;
}
function compileExpect(receipt, tool) {
  const declared = String(receipt?.expect?.type || '');
  const evidenceKind = String(receipt?.evidence?.kind || '');
  const type = EXPECT_TYPES.has(declared)
    ? declared
    : evidenceKind === 'navigation_observed' || evidenceKind === 'route_changed'
      ? 'url_change'
      : evidenceKind === 'checked'
        ? 'checked'
        : evidenceKind === 'scroll_position'
          ? 'state_change'
          : VALUE_BEARING_TOOLS.has(tool) && receipt?.evidence?.matched === true
            ? 'value_set'
            : '';
  if (!type) return null;
  const hint = normalizeHint(receipt?.expect?.hint);
  return hint ? { type, hint } : { type };
}
const compileRiskClass = (receipt) => {
  const risk = String(receipt?.riskClass || receipt?.risk || '').toLowerCase();
  return risk === 'high' ? 'high' : risk === 'medium' ? 'medium' : 'low';
};
export function compileActProcedure({ actOutcome, origin, receipts, now } = {}) {
  if (actOutcome?.status !== 'done') return refuse('outcome_not_done', 'Run not done.');
  const normalizedOrigin = normalizeOrigin(origin);
  if (!normalizedOrigin) return refuse('invalid_origin', 'Invalid origin.');
  if (receipts !== undefined && !Array.isArray(receipts))
    return refuse('invalid_receipts', 'Invalid receipts.');
  const steps = [];
  const slotCounters = new Map();
  for (const receipt of Array.isArray(receipts) ? receipts : []) {
    if (!isPlainObject(receipt) || receipt.disposition !== 'delivered_verified') continue;
    if (receipt.evidence?.matched === false) continue;
    const tool = String(receipt.tool || '');
    if (!ALLOWED_PROCEDURE_TOOLS.has(tool)) continue;
    const label = normalizeLabel(receipt.label);
    if (!label) continue;
    const sensitive =
      receipt.sensitive === true ||
      describesSensitiveField(
        receipt.label,
        receipt.role,
        receipt.inputType,
        receipt.autocomplete,
        receipt.expect?.hint
      );
    if (sensitive) return refuse('sensitive_step', 'Sensitive field.');
    if (steps.length >= L.maxSteps) return refuse('too_many_steps', 'Too many steps.');
    steps.push({
      index: steps.length,
      tool,
      role: normalizeRole(receipt.role) || 'generic',
      label,
      valueSlot: VALUE_BEARING_TOOLS.has(tool)
        ? { key: nextSlotKey(slotCounters, tool), label, sensitive: false }
        : null,
      expect: compileExpect(receipt, tool),
      riskClass: compileRiskClass(receipt),
    });
  }
  if (steps.length === 0) return refuse('no_steps', 'No steps compiled.');
  const procedure = {
    version: ACT_PROCEDURE_VERSION,
    origin: normalizedOrigin,
    steps,
    createdAt: normalizeTimestamp(now),
  };
  const validation = validateActProcedure(procedure);
  return validation.ok
    ? { ok: true, procedure: validation.procedure }
    : refuse('invalid_procedure', validation.error);
}
function normalizedError(value, normalize, maxChars, field) {
  if (typeof value !== 'string') return `${field} must be a string.`;
  const normalized = normalize(value);
  if (!normalized) return `${field} must not be empty.`;
  return value === normalized ? '' : `${field} must be normalized text up to ${maxChars} chars.`;
}
function validateValueSlot(value) {
  const err = (error) => ({ error });
  if (value === null) return { value: null };
  if (!isPlainObject(value)) return err("'valueSlot' must be null or an object.");
  const extra = findExtraKey(value, SLOT_KEYS);
  if (extra) return err(extraKeyError("'valueSlot'", extra));
  const { key, label, sensitive } = value;
  if (typeof key !== 'string' || key.length > L.maxSlotKeyChars || !SLOT_KEY_PATTERN.test(key))
    return err("'valueSlot.key' must be lowercase letters, digits, or underscores.");
  const labelError = normalizedError(label, normalizeLabel, L.maxLabelChars, "'valueSlot.label'");
  if (labelError) return err(labelError);
  if (typeof sensitive !== 'boolean') return err("'valueSlot.sensitive' must be a boolean.");
  if (describesSensitiveField(key, label)) return err("'valueSlot' must not be sensitive.");
  return { value: { key, label, sensitive } };
}
function validateExpect(value) {
  const err = (error) => ({ error });
  if (value === null) return { value: null };
  if (!isPlainObject(value)) return err("'expect' must be null or an object.");
  const extra = findExtraKey(value, EXPECT_KEYS);
  if (extra) return err(extraKeyError("'expect'", extra));
  if (!EXPECT_TYPES.has(value.type))
    return err("'expect.type' must be url_change, state_change, checked, or value_set.");
  if (!Object.hasOwn(value, 'hint')) return { value: { type: value.type } };
  const hintError = normalizedError(
    value.hint,
    normalizeHint,
    L.maxExpectHintChars,
    "'expect.hint'"
  );
  if (hintError) return err(hintError);
  if (describesSensitiveField(value.hint)) return err("'expect.hint' must not be sensitive.");
  return { value: { type: value.type, hint: value.hint } };
}
function validateStep(value, index) {
  const err = (error) => ({ error });
  if (!isPlainObject(value)) return err('Step must be an object.');
  const extra = findExtraKey(value, STEP_KEYS);
  if (extra) return err(extraKeyError('Step', extra));
  if (value.index !== index) return err(`Step index must be ${index}.`);
  if (!ALLOWED_PROCEDURE_TOOLS.has(value.tool)) return err('Step tool is not allowed.');
  const roleError = normalizedError(value.role, normalizeRole, L.maxRoleChars, "'role'");
  if (roleError) return err(roleError);
  const labelError = normalizedError(value.label, normalizeLabel, L.maxLabelChars, "'label'");
  if (labelError) return err(labelError);
  const slot = validateValueSlot(value.valueSlot);
  if (slot.error) return slot;
  const expect = validateExpect(value.expect);
  if (expect.error) return expect;
  if (!RISK_CLASSES.has(value.riskClass)) return err("'riskClass' must be low, medium, or high.");
  const needsSlot = VALUE_BEARING_TOOLS.has(value.tool);
  if (needsSlot && !slot.value) return err('Value-bearing step needs a valueSlot.');
  if (!needsSlot && slot.value) return err('Only value-bearing steps carry a valueSlot.');
  if (describesSensitiveField(value.label, value.role, slot.value?.label, expect.value?.hint))
    return err('Step must not describe a sensitive field.');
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
  const fail = (error) => ({ ok: false, error });
  if (!isPlainObject(value)) return fail('Act procedure must be an object.');
  const extra = findExtraKey(value, PROCEDURE_KEYS);
  if (extra) return fail(extraKeyError('Act procedure', extra));
  if (value.version !== ACT_PROCEDURE_VERSION)
    return fail(`Version must be ${ACT_PROCEDURE_VERSION}.`);
  if (!normalizeOrigin(value.origin, true))
    return fail('Origin must be an exact HTTP(S) origin without credentials.');
  if (!isCanonicalTimestamp(value.createdAt))
    return fail('createdAt must be an ISO-8601 UTC timestamp.');
  if (!Array.isArray(value.steps)) return fail('Steps must be an array.');
  if (value.steps.length === 0) return fail('At least one step is required.');
  if (value.steps.length > L.maxSteps) return fail(`At most ${L.maxSteps} steps allowed.`);
  const steps = [];
  for (let index = 0; index < value.steps.length; index += 1) {
    const result = validateStep(value.steps[index], index);
    if (result.error) return fail(`Step ${index}: ${result.error}`);
    steps.push(result.step);
  }
  const procedure = {
    version: ACT_PROCEDURE_VERSION,
    origin: value.origin,
    steps,
    createdAt: value.createdAt,
  };
  return { ok: true, procedure };
}
export function serializeActProcedureBlock(procedure) {
  const validation = validateActProcedure(procedure);
  if (!validation.ok) throw new TypeError(`Invalid Act procedure: ${validation.error}`);
  const block = `${FENCE}${ACT_PROCEDURE_FENCE}\n${JSON.stringify(validation.procedure, null, 2)}\n${FENCE}`;
  if (block.length > L.maxSerializedChars) throw new RangeError('Act procedure block too large.');
  return block;
}
export function parseActProcedureFromMarkdown(markdown) {
  if (typeof markdown !== 'string') return null;
  const match = markdown.match(PROCEDURE_BLOCK_PATTERN);
  if (!match) return null;
  if (match[0].length > L.maxSerializedChars)
    return { ok: false, error: 'Act procedure block too large.' };
  let parsed;
  try {
    parsed = JSON.parse(match[1]);
  } catch (_) {
    return { ok: false, error: 'Act procedure block is not valid JSON.' };
  }
  return validateActProcedure(parsed);
}
