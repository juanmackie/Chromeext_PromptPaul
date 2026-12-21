/**
 * @fileoverview Pure compiler, validator, and SKILL.md block serializer for
 * bounded Act procedures. A procedure records verified semantic steps with
 * parameterized value slots; it never carries raw values, page text,
 * selectors, coordinates, or frame identifiers.
 *
 * Origin validation here is syntactic: an exact normalized HTTP(S) origin
 * without credentials. Destination and site policy (private hosts, store or
 * browser pages, site trust) stays with the Act runtime that executes it.
 *
 * @module ActProcedure
 */

export const ACT_PROCEDURE_VERSION = 1;
export const ACT_PROCEDURE_FENCE = 'promptpaul-procedure';

export const ACT_PROCEDURE_LIMITS = Object.freeze({
  maxSteps: 16,
  maxLabelChars: 160,
  maxRoleChars: 40,
  maxSlotKeyChars: 40,
  maxExpectHintChars: 120,
  maxSerializedChars: 12_000,
});

export const ALLOWED_PROCEDURE_TOOLS = Object.freeze(
  new Set(['page_click', 'page_input', 'page_set_value', 'page_select', 'page_open_link'])
);

/**
 * Tool argument that carries a value slot's value. A tool outside this map is
 * not allowed in a procedure because its effect cannot be parameterized.
 */
export const PROCEDURE_VALUE_ARGUMENTS = Object.freeze({
  page_input: 'text',
  page_set_value: 'value',
  page_select: 'option',
});

const EXPECT_TYPES = new Set(['url_change', 'state_change', 'checked', 'value_set']);
const RISK_CLASSES = new Set(['low', 'medium', 'high']);
const VALUE_BEARING_TOOLS = new Set(Object.keys(PROCEDURE_VALUE_ARGUMENTS));
const SLOT_KEY_PREFIXES = Object.freeze({
  page_input: 'input',
  page_set_value: 'value',
  page_select: 'select',
});

const MAX_ORIGIN_CHARS = 2_048;
const SLOT_KEY_PATTERN = /^[a-z][a-z0-9_]*$/;
const PROCEDURE_KEYS = new Set(['version', 'origin', 'steps', 'createdAt']);
const STEP_KEYS = new Set(['index', 'tool', 'role', 'label', 'valueSlot', 'expect', 'riskClass']);
const SLOT_KEYS = new Set(['key', 'label', 'sensitive']);
const EXPECT_KEYS = new Set(['type', 'hint']);
const FORBIDDEN_KEYS = new Set([
  'selector',
  'xpath',
  'value',
  'rawValue',
  'coords',
  'x',
  'y',
  'frameId',
  'snapshotId',
]);

// Secret-shaped text must never enter a durable procedure. The patterns cover
// common provider keys plus `name=value` credential assignments.
const SECRET_PATTERNS = Object.freeze([
  /\bbearer\s+[a-z0-9._~+/=-]{8,}/i,
  /\b(?:sk|pk|rk|ak)-[a-z0-9_-]{8,}/i,
  /\bAIza[0-9A-Za-z_-]{10,}/,
  /\bgh[pousr]_[A-Za-z0-9]{10,}/,
  /\bxox[abposr]-[A-Za-z0-9-]{8,}/i,
  /\b(?:password|passwd|passcode|token|secret|api[-_ ]?key|access[-_ ]?key|private[-_ ]?key|client[-_ ]?secret)\s*[:=]\s*\S+/i,
]);

// Fields that hold, request, or replay a credential, one-time code, payment
// detail, or other sensitive value.
const SENSITIVE_FIELD_PATTERN =
  /password|passcode|passphrase|one[-_ ]?time|\botp\b|\b2fa\b|\bmfa\b|verification code|security code|\bcvv\b|\bcvc\b|\bcard\b|credit card|debit card|\bssn\b|social security|api[-_ ]?key|secret|credential|token|\bpin\b|payment|checkout|purchase|billing/i;

const FENCE = '```';
const PROCEDURE_BLOCK_PATTERN = new RegExp(
  '^[ \\t]*' +
    FENCE +
    ACT_PROCEDURE_FENCE +
    '[ \\t]*\\r?\\n([\\s\\S]*?)\\r?\\n[ \\t]*' +
    FENCE +
    '[ \\t]*$',
  'm'
);

/**
 * A verified Act action offered to the compiler. Only the semantic fields
 * below are read; values, page text, selectors, coordinates, and frame data
 * are never copied.
 * @typedef {Object} ActProcedureReceipt
 * @property {string} tool - One of ALLOWED_PROCEDURE_TOOLS.
 * @property {'not_delivered'|'delivered_unverified'|'delivered_verified'} disposition
 * @property {string} [role] - ARIA-style role of the target.
 * @property {string} [label] - Short semantic target label.
 * @property {'low'|'medium'|'high'} [riskClass] - Or `risk` with the same values.
 * @property {boolean} [sensitive] - True when the target holds a secret.
 * @property {string} [inputType] - Input type, such as `password`.
 * @property {string} [autocomplete] - Autocomplete attribute.
 * @property {{type: string, hint?: string}} [expect] - Declared postcondition.
 * @property {{kind?: string, matched?: boolean}} [evidence] - Observed evidence.
 */

function refuse(error, reason) {
  return { ok: false, error, reason };
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function stripControlChars(value) {
  return Array.from(value)
    .map((char) => (char.codePointAt(0) < 32 || char.codePointAt(0) === 127 ? ' ' : char))
    .join('');
}

function normalizeText(value) {
  return stripControlChars(String(value ?? ''))
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeLabel(value) {
  return normalizeText(value).slice(0, ACT_PROCEDURE_LIMITS.maxLabelChars);
}

function normalizeRole(value) {
  return normalizeText(value).toLowerCase().slice(0, ACT_PROCEDURE_LIMITS.maxRoleChars);
}

function normalizeHint(value) {
  return normalizeText(value).slice(0, ACT_PROCEDURE_LIMITS.maxExpectHintChars);
}

/**
 * Return the exact normalized origin, or an empty string when `value` is not
 * an HTTP(S) URL without credentials. With `exact`, a path, query, fragment,
 * default port, or surrounding whitespace is rejected too.
 * @param {unknown} value
 * @param {boolean} exact
 * @returns {string}
 */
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
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
  if (url.username || url.password) return '';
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

function containsSecretPattern(text) {
  const value = String(text ?? '');
  return SECRET_PATTERNS.some((pattern) => pattern.test(value));
}

function describesSensitiveField(...parts) {
  const text = parts.map((part) => String(part ?? '')).join(' ');
  return SENSITIVE_FIELD_PATTERN.test(text) || containsSecretPattern(text);
}

function nextSlotKey(counters, tool) {
  const prefix = SLOT_KEY_PREFIXES[tool];
  const count = (counters.get(prefix) || 0) + 1;
  counters.set(prefix, count);
  return `${prefix}_${count}`;
}

function compileExpect(receipt, tool) {
  const declared = String(receipt?.expect?.type || '');
  let type = EXPECT_TYPES.has(declared) ? declared : '';
  const evidenceKind = String(receipt?.evidence?.kind || '');
  if (!type) {
    if (evidenceKind === 'navigation_observed' || evidenceKind === 'route_changed') {
      type = 'url_change';
    } else if (evidenceKind === 'checked') {
      type = 'checked';
    } else if (evidenceKind === 'scroll_position') {
      type = 'state_change';
    } else if (VALUE_BEARING_TOOLS.has(tool) && receipt?.evidence?.matched === true) {
      type = 'value_set';
    }
  }
  if (!type) return null;
  const hint = normalizeHint(receipt?.expect?.hint);
  return hint ? { type, hint } : { type };
}

function compileRiskClass(receipt) {
  const risk = String(receipt?.riskClass || receipt?.risk || '').toLowerCase();
  if (risk === 'high') return 'high';
  if (risk === 'medium') return 'medium';
  return 'low';
}

/**
 * Compile verified Act receipts into a bounded, semantic procedure.
 * Receipts that are not `delivered_verified`, use an unlisted tool, or carry
 * no semantic label are skipped. A sensitive or secret-shaped target refuses
 * the whole compilation.
 * @param {Object} input
 * @param {{status?: string, reason?: string|null}} [input.actOutcome]
 * @param {string} [input.origin] - Page URL or origin; normalized to its origin.
 * @param {ActProcedureReceipt[]} [input.receipts]
 * @param {string|number|Date} [input.now] - Timestamp override for tests.
 * @returns {{ok: true, procedure: Object}|{ok: false, error: string, reason: string}}
 */
export function compileActProcedure({ actOutcome, origin, receipts, now } = {}) {
  if (actOutcome?.status !== 'done') {
    return refuse('outcome_not_done', 'Only a completed Act run can be compiled into a procedure.');
  }
  const normalizedOrigin = normalizeOrigin(origin);
  if (!normalizedOrigin) {
    return refuse(
      'invalid_origin',
      'Act procedure origin must be an HTTP(S) origin without credentials.'
    );
  }
  if (receipts !== undefined && !Array.isArray(receipts)) {
    return refuse('invalid_receipts', 'Act procedure receipts must be an array.');
  }

  const steps = [];
  const slotCounters = new Map();
  for (const receipt of Array.isArray(receipts) ? receipts : []) {
    if (!isPlainObject(receipt)) continue;
    if (receipt.disposition !== 'delivered_verified') continue;
    if (receipt.evidence?.matched === false) continue;
    const tool = String(receipt.tool || '');
    if (!ALLOWED_PROCEDURE_TOOLS.has(tool)) continue;
    const label = normalizeLabel(receipt.label);
    if (!label) continue;
    if (
      receipt.sensitive === true ||
      describesSensitiveField(
        receipt.label,
        receipt.role,
        receipt.inputType,
        receipt.autocomplete,
        receipt.expect?.hint
      )
    ) {
      return refuse(
        'sensitive_step',
        'A verified step targets a sensitive or secret-bearing field and cannot be stored.'
      );
    }
    if (steps.length >= ACT_PROCEDURE_LIMITS.maxSteps) {
      return refuse(
        'too_many_steps',
        `Act procedures are limited to ${ACT_PROCEDURE_LIMITS.maxSteps} steps.`
      );
    }
    const role = normalizeRole(receipt.role) || 'generic';
    steps.push({
      index: steps.length,
      tool,
      role,
      label,
      valueSlot: VALUE_BEARING_TOOLS.has(tool)
        ? { key: nextSlotKey(slotCounters, tool), label, sensitive: false }
        : null,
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

function findExtraKey(object, allowedKeys) {
  return Object.keys(object).find((key) => !allowedKeys.has(key)) || '';
}

function extraKeyError(scope, key) {
  return FORBIDDEN_KEYS.has(key)
    ? `${scope} must not include '${key}'.`
    : `${scope} has an unsupported field '${key}'.`;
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

function validateValueSlot(value) {
  if (value === null) return { value: null };
  if (!isPlainObject(value)) return { error: "'valueSlot' must be null or an object." };
  const extra = findExtraKey(value, SLOT_KEYS);
  if (extra) return { error: extraKeyError("'valueSlot'", extra) };
  if (
    typeof value.key !== 'string' ||
    value.key.length > ACT_PROCEDURE_LIMITS.maxSlotKeyChars ||
    !SLOT_KEY_PATTERN.test(value.key)
  ) {
    return {
      error:
        "'valueSlot.key' must start with a lowercase letter and contain only lowercase letters, digits, or underscores.",
    };
  }
  const labelError = validateNormalized(
    value.label,
    normalizeLabel,
    ACT_PROCEDURE_LIMITS.maxLabelChars,
    "'valueSlot.label'"
  );
  if (labelError) return { error: labelError };
  if (typeof value.sensitive !== 'boolean') {
    return { error: "'valueSlot.sensitive' must be a boolean." };
  }
  if (describesSensitiveField(value.key, value.label)) {
    return { error: "'valueSlot' must not describe a sensitive or secret-bearing field." };
  }
  return { value: { key: value.key, label: value.label, sensitive: value.sensitive } };
}

function validateExpect(value) {
  if (value === null) return { value: null };
  if (!isPlainObject(value)) return { error: "'expect' must be null or an object." };
  const extra = findExtraKey(value, EXPECT_KEYS);
  if (extra) return { error: extraKeyError("'expect'", extra) };
  if (!EXPECT_TYPES.has(value.type)) {
    return { error: "'expect.type' must be one of: url_change, state_change, checked, value_set." };
  }
  if (!Object.hasOwn(value, 'hint')) return { value: { type: value.type } };
  const hintError = validateNormalized(
    value.hint,
    normalizeHint,
    ACT_PROCEDURE_LIMITS.maxExpectHintChars,
    "'expect.hint'"
  );
  if (hintError) return { error: hintError };
  if (describesSensitiveField(value.hint)) {
    return { error: "'expect.hint' must not contain sensitive or secret-shaped text." };
  }
  return { value: { type: value.type, hint: value.hint } };
}

function validateStep(value, index) {
  if (!isPlainObject(value)) return { error: 'Step must be an object.' };
  const extra = findExtraKey(value, STEP_KEYS);
  if (extra) return { error: extraKeyError('Step', extra) };
  if (value.index !== index) return { error: `Step index must be ${index}.` };
  if (!ALLOWED_PROCEDURE_TOOLS.has(value.tool)) {
    return { error: 'Step tool is not allowed.' };
  }
  const roleError = validateNormalized(
    value.role,
    normalizeRole,
    ACT_PROCEDURE_LIMITS.maxRoleChars,
    "'role'"
  );
  if (roleError) return { error: roleError };
  const labelError = validateNormalized(
    value.label,
    normalizeLabel,
    ACT_PROCEDURE_LIMITS.maxLabelChars,
    "'label'"
  );
  if (labelError) return { error: labelError };
  const slot = validateValueSlot(value.valueSlot);
  if (slot.error) return slot;
  const expect = validateExpect(value.expect);
  if (expect.error) return expect;
  if (!RISK_CLASSES.has(value.riskClass)) {
    return { error: "'riskClass' must be one of: low, medium, high." };
  }
  const needsSlot = VALUE_BEARING_TOOLS.has(value.tool);
  if (needsSlot && !slot.value) {
    return { error: 'A value-bearing step requires a valueSlot.' };
  }
  if (!needsSlot && slot.value) {
    return { error: 'Only value-bearing steps may carry a valueSlot.' };
  }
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

/**
 * Strictly validate a procedure and return its canonical copy.
 * @param {unknown} value
 * @returns {{ok: true, procedure: Object}|{ok: false, error: string}}
 */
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

/**
 * Serialize a validated procedure as a fenced SKILL.md block.
 * @param {unknown} procedure
 * @returns {string}
 * @throws {TypeError} When the procedure is invalid.
 * @throws {RangeError} When the block exceeds the serialized size limit.
 */
export function serializeActProcedureBlock(procedure) {
  const validation = validateActProcedure(procedure);
  if (!validation.ok) {
    throw new TypeError(`Cannot serialize an invalid Act procedure: ${validation.error}`);
  }
  const block = `${FENCE}${ACT_PROCEDURE_FENCE}\n${JSON.stringify(validation.procedure, null, 2)}\n${FENCE}`;
  if (block.length > ACT_PROCEDURE_LIMITS.maxSerializedChars) {
    throw new RangeError(
      `Act procedure block exceeds ${ACT_PROCEDURE_LIMITS.maxSerializedChars} characters.`
    );
  }
  return block;
}

/**
 * Read the first fenced procedure block from SKILL.md markdown.
 * @param {unknown} markdown
 * @returns {{ok: true, procedure: Object}|{ok: false, error: string}|null} `null`
 *   when no procedure block is present.
 */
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
