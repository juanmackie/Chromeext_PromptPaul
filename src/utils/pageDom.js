/** @fileoverview Bounded semantic page-state normalization for page actions.
 * @module pageDom */
export const PAGE_DOM_CAPS = Object.freeze({
  maxElements: 200,
  maxSnapshotChars: 32_000,
  maxOutlineChars: 24_000,
  maxValueChars: 160,
  maxTotalValueChars: 8_000,
  maxErrorChars: 160,
  maxFormNotices: 8,
  maxFormNoticeChars: 200,
  maxReadableContentChars: 16_000,
  maxElementTextChars: 320,
  maxAttributeChars: 120,
  maxInputChars: 2_000,
  maxFindQueryChars: 160,
  maxWaitMs: 10_000,
  maxBatchActions: 6,
  maxScrollPages: 5,
  maxScrollContainers: 16,
  maxUrlChars: 2_048,
  maxPayloadBytes: 128 * 1024,
});
const PAGE_REGION_ID_PATTERN = /^region-\d+$/;
const CAPS = PAGE_DOM_CAPS;
const SENSITIVE_INPUT_PATTERN =
  /password|passcode|one[-_ ]?time|otp|2fa|secret|token|api[-_ ]?key|credit|card|cvv|cvc|ssn|social security/i;
const SENSITIVE_CONTROL_PATTERN =
  /password|passcode|one[-_ ]?time|otp|2fa|secret|token|api[-_ ]?key|credit\s+card|debit\s+card|card\s+number|cvv|cvc|ssn|social security/i;
const CONTROL_TAGS = new Set(
  'a button input select textarea option summary label [contenteditable]'.split(' ')
);
const ARIA_POPUP_VALUES = 'menu listbox tree grid dialog'.split(' ');
const ARIA_CURRENT_VALUES = 'page step location date time'.split(' ');
function isCollapsibleWhitespace(code) {
  if (code <= 0x20) return code === 0x20 || (code >= 0x09 && code <= 0x0d);
  if (code < 0xa0) return false;
  return (
    code === 0xa0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  );
}
// Matches control/lone-CR input that capSnapshotText must rewrite; absent means only trim/slice.
const SNAPSHOT_TEXT_NEEDS_CLEANUP = /[\u0000\r]/u; // eslint-disable-line no-control-regex
// Matches input that may need value redaction; absent means no NUL, digit, or bearer/basic token.
const VALUE_NEEDS_REDACTION = /\u0000|\d|bearer|basic/iu; // eslint-disable-line no-control-regex
const JSON_TEXT_NEEDS_ESCAPE = /["\\\x00-\x1f\x80-\uffff]/; // eslint-disable-line no-control-regex
const quoteJsonText = (text) =>
  JSON_TEXT_NEEDS_ESCAPE.test(text) ? JSON.stringify(text) : `"${text}"`;
const PAGE_ACTION_ORIGIN_CACHE_MAX = 256;
const pageActionOriginCache = new Map();
const SANITIZED_URL_CACHE_MAX = 256;
const sanitizedUrlCache = new Map();
export function normalizeRegionId(value) {
  const text = String(value ?? '').trim();
  return PAGE_REGION_ID_PATTERN.test(text) ? text.slice(0, 32) : null;
}
export function capPageText(value, maxLength = CAPS.maxElementTextChars) {
  if (value == null || value === '') return '';
  const text = typeof value === 'string' ? value : String(value);
  if (text === '') return '';
  const limit = Math.max(0, maxLength);
  if (!(limit > 0)) return '';
  const length = text.length;
  let previousWhitespace = true;
  let index = 0;
  for (; index < length; index += 1) {
    const code = text.charCodeAt(index);
    if (code === 0x20) {
      if (previousWhitespace) break;
      previousWhitespace = true;
      continue;
    }
    if (code >= 0x21 && code <= 0x7f) {
      previousWhitespace = false;
      continue;
    }
    if (code <= 0x20) break;
    if (!isCollapsibleWhitespace(code)) {
      previousWhitespace = false;
      continue;
    }
    break;
  }
  if (index === length && !previousWhitespace) return length > limit ? text.slice(0, limit) : text;
  return text
    .replace(/\u0000/gu, '') // eslint-disable-line no-control-regex
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, limit);
}
export function parsePageActionUrl(
  value,
  {
    requireString = false,
    maxChars = 0,
    rejectCredentials = false,
    requireRoot = false,
    allowNonHttp = false,
  } = {}
) {
  if (requireString && typeof value !== 'string') return null;
  if (!value) return null;
  const text = String(value);
  if (maxChars && text.length > maxChars) return null;
  // An absolute URL requires a scheme separator; rejecting early avoids a swallowed throw.
  if (text.indexOf(':') === -1) return null;
  try {
    const parsed = new URL(text);
    const protocol = parsed.protocol;
    if (!allowNonHttp && protocol !== 'http:' && protocol !== 'https:') return null;
    if (rejectCredentials && (parsed.username || parsed.password)) return null;
    if (requireRoot && (parsed.pathname !== '/' || parsed.search || parsed.hash)) return null;
    return parsed;
  } catch (_) {
    return null;
  }
}
/**
 * Parses a page-action URL and returns only its normalized HTTP(S) origin. Falsy and invalid
 * values yield '', and repeated frame/form origins reuse a bounded parse cache.
 * @param {*} value
 * @returns {string}
 */
function parsePageActionOrigin(value) {
  if (typeof value !== 'string') return parsePageActionUrl(value)?.origin || '';
  if (value === '' || value.length > 512 || /[?#@]/.test(value))
    return parsePageActionUrl(value)?.origin || '';
  const cached = pageActionOriginCache.get(value);
  if (cached !== undefined) return cached;
  const origin = parsePageActionUrl(value)?.origin || '';
  if (pageActionOriginCache.size >= PAGE_ACTION_ORIGIN_CACHE_MAX) pageActionOriginCache.clear();
  pageActionOriginCache.set(value, origin);
  return origin;
}
const lowercaseText = (value, maxLength) => capPageText(value, maxLength).toLowerCase();
function normalizeAriaValue(value, allowed, trueValue) {
  if (typeof value === 'boolean') return value ? trueValue : undefined;
  const normalized = String(value || '').toLowerCase();
  return allowed.includes(normalized) ? normalized : undefined;
}
const asTextField = (value) => (typeof value === 'string' ? value : value ? String(value) : '');
export function isSensitivePageElement(element = {}) {
  const type = asTextField(element.type).toLowerCase();
  if (type === 'password' || type === 'hidden' || type === 'file') return true;
  const autocomplete = asTextField(element.autocomplete).toLowerCase();
  if (
    autocomplete.includes('current-password') ||
    autocomplete.includes('new-password') ||
    autocomplete.includes('one-time-code')
  )
    return true;
  const tag = asTextField(element.tag).toLowerCase();
  const valueBearing =
    element.editable === true ||
    tag === 'input' ||
    tag === 'textarea' ||
    tag === 'select' ||
    tag === 'option';
  const descriptor =
    asTextField(element.tag) +
    ' ' +
    asTextField(element.name) +
    ' ' +
    asTextField(element.role) +
    ' ' +
    asTextField(element.label) +
    ' ' +
    asTextField(element.title) +
    ' ' +
    asTextField(element.placeholder) +
    ' ' +
    asTextField(element.text) +
    ' ' +
    type +
    ' ' +
    autocomplete;
  return (valueBearing ? SENSITIVE_INPUT_PATTERN : SENSITIVE_CONTROL_PATTERN).test(descriptor);
}
export function normalizePageElement(raw = {}, index = 0) {
  const sensitive = Boolean(raw.sensitive) || isSensitivePageElement(raw);
  const tag = capPageText(raw.tag || 'element', 32).toLowerCase();
  const frameOrigin = raw.frameOrigin ? parsePageActionOrigin(raw.frameOrigin) : '';
  const normalized = {
    index: Math.max(0, Math.floor(Number(index) || 0)),
  };
  if (frameOrigin) normalized.frameOrigin = frameOrigin;
  const elementKey = capPageText(raw.elementKey, 64);
  if (elementKey) normalized.elementKey = elementKey;
  if (tag) normalized.tag = tag;
  const role = capPageText(raw.role, CAPS.maxAttributeChars);
  if (role) normalized.role = role;
  const name = capPageText(raw.name, CAPS.maxAttributeChars);
  if (name) normalized.name = name;
  const domId = capPageText(raw.domId, CAPS.maxAttributeChars);
  if (domId) normalized.domId = domId;
  const label = capPageText(raw.label, CAPS.maxAttributeChars);
  if (label) normalized.label = label;
  const title = sensitive ? '' : capPageText(raw.title, CAPS.maxAttributeChars);
  if (title) normalized.title = title;
  const placeholder = sensitive ? '' : capPageText(raw.placeholder, CAPS.maxAttributeChars);
  if (placeholder) normalized.placeholder = placeholder;
  const type = lowercaseText(raw.type, 32);
  if (type) normalized.type = type;
  const formMethodValue = raw.formMethod;
  if (formMethodValue) {
    const formMethod = String(formMethodValue).toLowerCase();
    if (formMethod === 'get' || formMethod === 'post' || formMethod === 'dialog')
      normalized.formMethod = formMethod;
  }
  const text = sensitive ? '' : capPageText(raw.text);
  if (text) normalized.text = text;
  normalized.disabled = Boolean(raw.disabled);
  if (typeof raw.checked === 'boolean' || raw.checked === 'mixed') normalized.checked = raw.checked;
  if (raw.haspopup) {
    const haspopup = normalizeAriaValue(raw.haspopup, ARIA_POPUP_VALUES, 'menu');
    if (haspopup !== undefined) normalized.haspopup = haspopup;
  }
  if (raw.current) {
    const current = normalizeAriaValue(raw.current, ARIA_CURRENT_VALUES);
    if (current !== undefined) normalized.current = current;
  }
  const error =
    !sensitive && typeof raw.error === 'string' && raw.error.trim()
      ? capPageValue(raw.error, CAPS.maxErrorChars)
      : '';
  if (error) normalized.error = error;
  normalized.sensitive = sensitive;
  if (!sensitive && typeof raw.value === 'string') normalized.value = capPageValue(raw.value);
  if (typeof raw.expanded === 'boolean') normalized.expanded = raw.expanded;
  if (typeof raw.selected === 'boolean') normalized.selected = raw.selected;
  if (typeof raw.pressed === 'boolean') normalized.pressed = raw.pressed;
  if (raw.editable === true) normalized.editable = true;
  if (raw.newlyVisible === true) normalized.newlyVisible = true;
  if (raw.focused === true) normalized.focused = true;
  if (raw.inForm === true) normalized.inForm = true;
  if (raw.invalid === true) normalized.invalid = true;
  const formOrigin = raw.formActionOrigin ? parsePageActionOrigin(raw.formActionOrigin) : '';
  if (formOrigin) normalized.formActionOrigin = formOrigin;
  if (raw.submitControl && typeof raw.submitControl === 'object') {
    normalized.submitControl = normalizePageElement(
      { ...raw.submitControl, submitControl: undefined, value: undefined },
      0
    );
  }
  if ((tag === 'a' || role === 'link') && raw.href) {
    if (raw.linkHasQueryOrFragment === true) normalized.linkHasQueryOrFragment = true;
    const link = parsePageActionUrl(raw.href);
    if (link) normalized.href = sanitizeParsedPageActionUrl(link);
    const target = lowercaseText(raw.target, 32);
    if (target) normalized.target = target;
    if (raw.download === true) normalized.download = true;
  }
  return normalized;
}
function capPageValue(value, maxLength = CAPS.maxValueChars) {
  if (value == null || value === '') return '';
  let text = typeof value === 'string' ? value : String(value);
  if (text === '') return '';
  const limit = Math.max(0, maxLength);
  if (!(limit > 0)) return '';
  if (!VALUE_NEEDS_REDACTION.test(text)) return text.length > limit ? text.slice(0, limit) : text;
  if (text.indexOf('\u0000') !== -1) text = text.replace(/\u0000/gu, ''); // eslint-disable-line no-control-regex
  if (/[0-9]/.test(text)) {
    text = text
      .replace(/\b(?:\d[ -]*?){13,19}\b/gu, '[REDACTED_NUMBER]')
      .replace(/\b\d{3}[- ]?\d{2}[- ]?\d{4}\b/gu, '[REDACTED_ID]');
  }
  if (/bearer|basic/i.test(text)) {
    text = text.replace(/\b(?:bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}\b/giu, '[REDACTED_TOKEN]');
  }
  return text.slice(0, limit);
}
function isSupportedPageControl(value) {
  return (
    CONTROL_TAGS.has(String(value?.tag || '').toLowerCase()) || Boolean(value?.contenteditable)
  );
}
const FORMAT_TEXT_KEYS = Object.freeze(
  'role name label title placeholder type formMethod href target'.split(' ')
);
const FORMAT_VALUE_KEYS = Object.freeze(
  'checked expanded haspopup selected pressed current'.split(' ')
);
const FORMAT_FLAG_ATTRS = Object.freeze([
  ['disabled', 'disabled=true'],
  ['editable', 'editable=true'],
  ['newlyVisible', 'new=true'],
  ['invalid', 'invalid=true'],
]);
export function formatPageElement(element = {}) {
  const attrs = [];
  for (const key of FORMAT_TEXT_KEYS) {
    if (element[key]) attrs.push(`${key}=${JSON.stringify(capPageText(element[key], 80))}`);
  }
  for (const key of FORMAT_VALUE_KEYS) {
    if (element[key] !== undefined) attrs.push(`${key}=${element[key]}`);
  }
  for (const [key, label] of FORMAT_FLAG_ATTRS) {
    if (element[key]) attrs.push(label);
  }
  if (element.error && !element.sensitive) {
    attrs.push(`error=${JSON.stringify(capPageText(element.error, CAPS.maxErrorChars))}`);
  }
  if (element.sensitive) attrs.push('sensitive=true');
  if (typeof element.value === 'string' && !element.sensitive) {
    attrs.push(`value=${JSON.stringify(element.value)}`);
  }
  if (element.download) attrs.push('download=true');
  const text = element.text
    ? ` ${JSON.stringify(capPageText(element.text).replace(/[<>]/gu, (character) => (character === '<' ? '&lt;' : '&gt;')))}`
    : '';
  return `[${element.index}] <${element.tag || 'element'}${
    attrs.length ? ` ${attrs.join(' ')}` : ''
  }>${text}`;
}
function formatNormalizedPageElement(
  element = {},
  bytesOut = null,
  outIndex = 0,
  encodedOut = null
) {
  const tagText = element.tag || 'element';
  let out = `[${element.index}] <${tagText}`;
  let lineBytes =
    (Number.isFinite(element.index) && element.index !== 0
      ? String(element.index).length
      : element.index === 0
        ? 1
        : 4) +
    4 +
    (JSON_TEXT_NEEDS_ESCAPE.test(tagText) ? jsonStringByteLengthSlow(tagText) - 2 : tagText.length);
  let fieldBytes =
    5 +
    3 +
    (Number.isFinite(element.index) && element.index !== 0
      ? String(element.index).length
      : element.index === 0
        ? 1
        : 4);
  let fieldCount = 1;
  if (element.frameOrigin !== undefined) {
    fieldBytes += 11 + 3 + jsonStringByteLength(element.frameOrigin);
    fieldCount += 1;
  }
  if (element.elementKey !== undefined) {
    fieldBytes += 10 + 3 + jsonStringByteLength(element.elementKey);
    fieldCount += 1;
  }
  if (element.tag) {
    fieldBytes += 3 + 3 + jsonStringByteLength(element.tag);
    fieldCount += 1;
  }
  if (element.domId !== undefined) {
    fieldBytes += 5 + 3 + jsonStringByteLength(element.domId);
    fieldCount += 1;
  }
  if (element.focused !== undefined) {
    fieldBytes += 7 + 3 + (element.focused ? 4 : 5);
    fieldCount += 1;
  }
  if (element.inForm !== undefined) {
    fieldBytes += 6 + 3 + (element.inForm ? 4 : 5);
    fieldCount += 1;
  }
  if (element.formActionOrigin !== undefined) {
    fieldBytes += 16 + 3 + jsonStringByteLength(element.formActionOrigin);
    fieldCount += 1;
  }
  if (element.submitControl && typeof element.submitControl === 'object') {
    fieldBytes += 13 + 3 + jsonNormalizedElementByteLength(element.submitControl);
    fieldCount += 1;
  }
  if (element.linkHasQueryOrFragment !== undefined) {
    fieldBytes += 22 + 3 + (element.linkHasQueryOrFragment ? 4 : 5);
    fieldCount += 1;
  }
  let raw = element.role;
  if (raw) {
    const display = raw.length > 80 ? raw.slice(0, 80) : raw;
    if (JSON_TEXT_NEEDS_ESCAPE.test(raw)) {
      const quoted = JSON.stringify(display);
      out += ` role=${quoted}`;
      lineBytes += 4 + jsonStringByteLength(quoted);
      fieldBytes += 4 + 3 + jsonStringByteLengthSlow(raw);
    } else {
      const piece = ` role="${display}"`;
      out += piece;
      lineBytes += piece.length + 2;
      fieldBytes += 4 + 3 + raw.length + 2;
    }
    fieldCount += 1;
  }
  raw = element.name;
  if (raw) {
    const display = raw.length > 80 ? raw.slice(0, 80) : raw;
    if (JSON_TEXT_NEEDS_ESCAPE.test(raw)) {
      const quoted = JSON.stringify(display);
      out += ` name=${quoted}`;
      lineBytes += 4 + jsonStringByteLength(quoted);
      fieldBytes += 4 + 3 + jsonStringByteLengthSlow(raw);
    } else {
      const piece = ` name="${display}"`;
      out += piece;
      lineBytes += piece.length + 2;
      fieldBytes += 4 + 3 + raw.length + 2;
    }
    fieldCount += 1;
  }
  raw = element.label;
  if (raw) {
    const display = raw.length > 80 ? raw.slice(0, 80) : raw;
    if (JSON_TEXT_NEEDS_ESCAPE.test(raw)) {
      const quoted = JSON.stringify(display);
      out += ` label=${quoted}`;
      lineBytes += 5 + jsonStringByteLength(quoted);
      fieldBytes += 5 + 3 + jsonStringByteLengthSlow(raw);
    } else {
      const piece = ` label="${display}"`;
      out += piece;
      lineBytes += piece.length + 2;
      fieldBytes += 5 + 3 + raw.length + 2;
    }
    fieldCount += 1;
  }
  raw = element.title;
  if (raw) {
    const display = raw.length > 80 ? raw.slice(0, 80) : raw;
    if (JSON_TEXT_NEEDS_ESCAPE.test(raw)) {
      const quoted = JSON.stringify(display);
      out += ` title=${quoted}`;
      lineBytes += 5 + jsonStringByteLength(quoted);
      fieldBytes += 5 + 3 + jsonStringByteLengthSlow(raw);
    } else {
      const piece = ` title="${display}"`;
      out += piece;
      lineBytes += piece.length + 2;
      fieldBytes += 5 + 3 + raw.length + 2;
    }
    fieldCount += 1;
  }
  raw = element.placeholder;
  if (raw) {
    const display = raw.length > 80 ? raw.slice(0, 80) : raw;
    if (JSON_TEXT_NEEDS_ESCAPE.test(raw)) {
      const quoted = JSON.stringify(display);
      out += ` placeholder=${quoted}`;
      lineBytes += 11 + jsonStringByteLength(quoted);
      fieldBytes += 11 + 3 + jsonStringByteLengthSlow(raw);
    } else {
      const piece = ` placeholder="${display}"`;
      out += piece;
      lineBytes += piece.length + 2;
      fieldBytes += 11 + 3 + raw.length + 2;
    }
    fieldCount += 1;
  }
  raw = element.type;
  if (raw) {
    const display = raw.length > 80 ? raw.slice(0, 80) : raw;
    if (JSON_TEXT_NEEDS_ESCAPE.test(raw)) {
      const quoted = JSON.stringify(display);
      out += ` type=${quoted}`;
      lineBytes += 4 + jsonStringByteLength(quoted);
      fieldBytes += 4 + 3 + jsonStringByteLengthSlow(raw);
    } else {
      const piece = ` type="${display}"`;
      out += piece;
      lineBytes += piece.length + 2;
      fieldBytes += 4 + 3 + raw.length + 2;
    }
    fieldCount += 1;
  }
  raw = element.formMethod;
  if (raw) {
    const display = raw.length > 80 ? raw.slice(0, 80) : raw;
    if (JSON_TEXT_NEEDS_ESCAPE.test(raw)) {
      const quoted = JSON.stringify(display);
      out += ` formMethod=${quoted}`;
      lineBytes += 10 + jsonStringByteLength(quoted);
      fieldBytes += 10 + 3 + jsonStringByteLengthSlow(raw);
    } else {
      const piece = ` formMethod="${display}"`;
      out += piece;
      lineBytes += piece.length + 2;
      fieldBytes += 10 + 3 + raw.length + 2;
    }
    fieldCount += 1;
  }
  raw = element.href;
  if (raw) {
    const display = raw.length > 80 ? raw.slice(0, 80) : raw;
    if (JSON_TEXT_NEEDS_ESCAPE.test(raw)) {
      const quoted = JSON.stringify(display);
      out += ` href=${quoted}`;
      lineBytes += 4 + jsonStringByteLength(quoted);
      fieldBytes += 4 + 3 + jsonStringByteLengthSlow(raw);
    } else {
      const piece = ` href="${display}"`;
      out += piece;
      lineBytes += piece.length + 2;
      fieldBytes += 4 + 3 + raw.length + 2;
    }
    fieldCount += 1;
  }
  raw = element.target;
  if (raw) {
    const display = raw.length > 80 ? raw.slice(0, 80) : raw;
    if (JSON_TEXT_NEEDS_ESCAPE.test(raw)) {
      const quoted = JSON.stringify(display);
      out += ` target=${quoted}`;
      lineBytes += 6 + jsonStringByteLength(quoted);
      fieldBytes += 6 + 3 + jsonStringByteLengthSlow(raw);
    } else {
      const piece = ` target="${display}"`;
      out += piece;
      lineBytes += piece.length + 2;
      fieldBytes += 6 + 3 + raw.length + 2;
    }
    fieldCount += 1;
  }
  if (element.checked !== undefined) {
    const piece = ` checked=${element.checked}`;
    out += piece;
    lineBytes += piece.length;
    fieldBytes +=
      7 +
      3 +
      (typeof element.checked === 'boolean'
        ? element.checked
          ? 4
          : 5
        : jsonStringByteLength(element.checked));
    fieldCount += 1;
  }
  if (element.expanded !== undefined) {
    const piece = ` expanded=${element.expanded}`;
    out += piece;
    lineBytes += piece.length;
    fieldBytes += 8 + 3 + (element.expanded ? 4 : 5);
    fieldCount += 1;
  }
  if (element.haspopup !== undefined) {
    const piece = ` haspopup=${element.haspopup}`;
    out += piece;
    lineBytes += piece.length;
    fieldBytes += 8 + 3 + jsonStringByteLength(element.haspopup);
    fieldCount += 1;
  }
  if (element.selected !== undefined) {
    const piece = ` selected=${element.selected}`;
    out += piece;
    lineBytes += piece.length;
    fieldBytes += 8 + 3 + (element.selected ? 4 : 5);
    fieldCount += 1;
  }
  if (element.pressed !== undefined) {
    const piece = ` pressed=${element.pressed}`;
    out += piece;
    lineBytes += piece.length;
    fieldBytes += 7 + 3 + (element.pressed ? 4 : 5);
    fieldCount += 1;
  }
  if (element.current !== undefined) {
    const piece = ` current=${element.current}`;
    out += piece;
    lineBytes += piece.length;
    fieldBytes += 7 + 3 + jsonStringByteLength(element.current);
    fieldCount += 1;
  }
  if (element.disabled) {
    out += ' disabled=true';
    lineBytes += 14;
  }
  fieldBytes += 8 + 3 + (element.disabled ? 4 : 5);
  fieldCount += 1;
  if (element.editable !== undefined) {
    fieldBytes += 8 + 3 + (element.editable ? 4 : 5);
    fieldCount += 1;
    if (element.editable) {
      out += ' editable=true';
      lineBytes += 14;
    }
  }
  if (element.newlyVisible !== undefined) {
    fieldBytes += 12 + 3 + (element.newlyVisible ? 4 : 5);
    fieldCount += 1;
    if (element.newlyVisible) {
      out += ' new=true';
      lineBytes += 9;
    }
  }
  if (element.invalid !== undefined) {
    fieldBytes += 7 + 3 + (element.invalid ? 4 : 5);
    fieldCount += 1;
    if (element.invalid) {
      out += ' invalid=true';
      lineBytes += 13;
    }
  }
  if (element.error !== undefined) {
    fieldBytes += 5 + 3 + jsonStringByteLength(element.error);
    fieldCount += 1;
    if (element.error && !element.sensitive) {
      const quoted = quoteJsonText(capPageText(element.error, CAPS.maxErrorChars));
      out += ` error=${quoted}`;
      lineBytes += 7 + jsonStringByteLength(quoted) - 2;
    }
  }
  if (element.sensitive) {
    out += ' sensitive=true';
    lineBytes += 15;
  }
  fieldBytes += 9 + 3 + (element.sensitive ? 4 : 5);
  fieldCount += 1;
  if (element.value !== undefined) {
    if (typeof element.value === 'string') {
      if (!element.sensitive) {
        if (JSON_TEXT_NEEDS_ESCAPE.test(element.value)) {
          const quoted = JSON.stringify(element.value);
          out += ` value=${quoted}`;
          lineBytes += 7 + jsonStringByteLength(quoted) - 2;
          fieldBytes += 5 + 3 + jsonStringByteLengthSlow(element.value);
        } else {
          const piece = ` value="${element.value}"`;
          out += piece;
          lineBytes += piece.length + 2;
          fieldBytes += 5 + 3 + element.value.length + 2;
        }
      } else {
        fieldBytes += 5 + 3 + jsonStringByteLength(element.value);
      }
    } else {
      fieldBytes += 5 + 3 + utf8ByteLength(JSON.stringify(element.value));
    }
    fieldCount += 1;
  }
  if (element.download !== undefined) {
    fieldBytes += 8 + 3 + (element.download ? 4 : 5);
    fieldCount += 1;
    if (element.download) {
      out += ' download=true';
      lineBytes += 14;
    }
  }
  out += '>';
  lineBytes += 1;
  if (element.text) {
    let text = element.text;
    if (text.indexOf('<') !== -1 || text.indexOf('>') !== -1)
      text = text.replace(/[<>]/gu, (character) => (character === '<' ? '&lt;' : '&gt;'));
    if (JSON_TEXT_NEEDS_ESCAPE.test(text)) {
      const quoted = JSON.stringify(text);
      out += ` ${quoted}`;
      lineBytes += 1 + jsonStringByteLength(quoted) - 2;
    } else {
      const piece = ` "${text}"`;
      out += piece;
      lineBytes += piece.length + 2;
    }
  }
  if (element.text !== undefined) {
    fieldBytes += 4 + 3 + jsonStringByteLength(element.text);
    fieldCount += 1;
  }
  if (bytesOut) bytesOut[outIndex] = 2 + fieldBytes + Math.max(0, fieldCount - 1);
  if (encodedOut) encodedOut[outIndex] = lineBytes;
  return out;
}
export function sanitizePageActionUrl(rawUrl) {
  if (rawUrl == null || rawUrl === '') return '';
  const value = typeof rawUrl === 'string' ? rawUrl : String(rawUrl);
  if (value === '') return '';
  const cached = sanitizedUrlCache.get(value);
  if (cached !== undefined) return cached;
  let sanitized;
  try {
    const parsed = new URL(value);
    parsed.search = '';
    parsed.hash = '';
    sanitized = sanitizeParsedPageActionUrl(parsed);
  } catch (_) {
    sanitized = value.split(/[?#]/, 1)[0].slice(0, CAPS.maxUrlChars);
  }
  if (value.length <= 512 && !/[?#@]/.test(value)) {
    if (sanitizedUrlCache.size >= SANITIZED_URL_CACHE_MAX) sanitizedUrlCache.clear();
    sanitizedUrlCache.set(value, sanitized);
  }
  return sanitized;
}
function sanitizeParsedPageActionUrl(parsed) {
  const origin = parsed.origin;
  const availablePathChars = Math.max(0, CAPS.maxUrlChars - origin.length);
  return `${origin}${parsed.pathname.slice(0, availablePathChars)}`.slice(0, CAPS.maxUrlChars);
}
export function normalizePageActionHttpUrl(rawUrl) {
  const parsed = parsePageActionUrl(rawUrl);
  return parsed ? sanitizeParsedPageActionUrl(parsed) : '';
}
const NON_ASCII_TEXT = /[^\x00-\x7f]/; // eslint-disable-line no-control-regex
function utf8ByteLength(text) {
  const value = typeof text === 'string' ? text : String(text ?? '');
  const length = value.length;
  if (!NON_ASCII_TEXT.test(value)) return length;
  let extra = 0;
  for (let index = 0; index < length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x80) continue;
    if (code < 0x800) {
      extra += 1;
      continue;
    }
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        extra += 2;
        index += 1;
        continue;
      }
    }
    extra += 2;
  }
  return length + extra;
}
function jsonStringByteLengthSlow(value) {
  const length = value.length;
  let bytes = 2;
  for (let index = 0; index < length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0x20 && code < 0x80) {
      bytes += code === 0x22 || code === 0x5c ? 2 : 1;
    } else if (code < 0x20) {
      bytes += code === 8 || code === 9 || code === 10 || code === 12 || code === 13 ? 2 : 6;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index += 1;
      } else bytes += 6;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      bytes += 6;
    } else bytes += 3;
  }
  return bytes;
}
function jsonStringByteLength(text) {
  const value = typeof text === 'string' ? text : String(text ?? '');
  if (!JSON_TEXT_NEEDS_ESCAPE.test(value)) return value.length + 2;
  return jsonStringByteLengthSlow(value);
}
function jsonNormalizedElementByteLength(element) {
  let bytes = 2;
  let first = true;
  for (const key in element) {
    const value = element[key];
    if (value === undefined) continue;
    if (!first) bytes += 1;
    first = false;
    bytes += key.length + 3;
    if (typeof value === 'string') bytes += jsonStringByteLength(value);
    else if (typeof value === 'boolean') bytes += value ? 4 : 5;
    else if (typeof value === 'number')
      bytes += Number.isFinite(value) && value !== 0 ? String(value).length : value === 0 ? 1 : 4;
    else if (value === null) bytes += 4;
    else if (typeof value === 'object') bytes += jsonNormalizedElementByteLength(value);
    else bytes += utf8ByteLength(JSON.stringify(value));
  }
  return bytes;
}
export function pageStateHash(value) {
  const text = String(value ?? '');
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}
function capSnapshotText(value, maxLength) {
  if (value == null || value === '') return '';
  const text = typeof value === 'string' ? value : String(value);
  if (text === '') return '';
  const limit = Math.max(0, maxLength);
  if (!(limit > 0)) return '';
  if (!SNAPSHOT_TEXT_NEEDS_CLEANUP.test(text) && text === text.trim())
    return text.length > limit ? text.slice(0, limit) : text;
  return text
    .replace(/\u0000/gu, '') // eslint-disable-line no-control-regex
    .replace(/\r\n/gu, '\n')
    .trim()
    .slice(0, limit);
}
export const nonNegativeInt = (value) => Math.max(0, Math.floor(Number(value) || 0));
export function normalizePageSnapshot(input = {}) {
  const rawElements = Array.isArray(input.elements) ? input.elements : [];
  const maxChars = Math.min(CAPS.maxSnapshotChars, Number(input.maxChars) || CAPS.maxSnapshotChars);
  let elements = [];
  for (let position = 0; position < rawElements.length; position += 1) {
    if (elements.length >= CAPS.maxElements) break;
    const element = rawElements[position];
    if (!isSupportedPageControl(element) && !element?.tag) continue;
    const index = elements.length;
    elements.push(normalizePageElement(element, element.index ?? index));
  }
  let valueCharsRemaining = CAPS.maxTotalValueChars;
  for (const element of elements) {
    if (typeof element.value !== 'string') continue;
    element.value = element.value.slice(0, valueCharsRemaining);
    valueCharsRemaining -= element.value.length;
  }
  const outlineFormat = input.observationFormat === 'outline';
  const outlineContent = outlineFormat
    ? capSnapshotText(input.content, Math.min(maxChars, CAPS.maxOutlineChars))
    : '';
  const outlineContentBytes = outlineFormat ? jsonStringByteLength(outlineContent) : 0;
  let formattedElements = null;
  let formattedByteLengths = null;
  let formattedLineBytes = null;
  if (!outlineFormat) {
    formattedElements = new Array(elements.length);
    formattedByteLengths = new Array(elements.length);
    formattedLineBytes = new Array(elements.length);
    for (let index = 0; index < elements.length; index += 1)
      formattedElements[index] = formatNormalizedPageElement(
        elements[index],
        formattedByteLengths,
        index,
        formattedLineBytes
      );
  }
  const contentForCount = (count) => {
    if (outlineFormat) return { content: outlineContent, bytes: outlineContentBytes };
    if (count <= 0 || !(maxChars > 0)) return { content: '', bytes: 2 };
    let content = formattedElements[0];
    let encoded = formattedLineBytes[0];
    if (content.length >= maxChars) {
      const sliced = content.slice(0, maxChars);
      return {
        content: sliced,
        bytes: 2 + (sliced.length === content.length ? encoded : jsonStringByteLength(sliced) - 2),
      };
    }
    for (let index = 1; index < count; index += 1) {
      const remaining = maxChars - content.length;
      if (remaining <= 0) break;
      if (remaining === 1) {
        content += '\n';
        encoded += 2;
        break;
      }
      const line = formattedElements[index];
      const available = remaining - 1;
      if (line.length <= available) {
        content += `\n${line}`;
        encoded += 2 + formattedLineBytes[index];
      } else {
        const partial = line.slice(0, available);
        content += `\n${partial}`;
        encoded += 2 + jsonStringByteLength(partial) - 2;
        break;
      }
    }
    return { content, bytes: 2 + encoded };
  };
  const initialContent = contentForCount(elements.length);
  let content = initialContent.content;
  const payloadBase = {
    snapshotId: capPageText(input.snapshotId || '', 128),
    url: sanitizePageActionUrl(input.url),
    title: capPageText(input.title, 240),
    header: capPageText(input.header, 1_000),
    footer: capPageText(input.footer, 1_000),
    readableContent: capSnapshotText(input.readableContent, CAPS.maxReadableContentChars),
    fingerprint: capPageText(input.fingerprint || '', 128),
    routeChanged: input.routeChanged === true,
    webMcpAvailable: input.webMcpAvailable === true,
  };
  if (input.focusedElement) {
    payloadBase.focusedElement = normalizePageElement(
      { ...input.focusedElement, value: undefined },
      input.focusedElement.index ?? 0
    );
  }
  if (/^[a-f0-9]{8}$/iu.test(String(input.routeId || ''))) {
    payloadBase.routeId = String(input.routeId);
  }
  if (Array.isArray(input.regions)) {
    const elementIndexes = new Set();
    for (const element of elements) elementIndexes.add(element.index);
    const regions = [];
    const regionCount = Math.min(input.regions.length, 12);
    for (let position = 0; position < regionCount; position += 1) {
      const region = input.regions[position];
      const sourceIndices = Array.isArray(region?.indices) ? region.indices : [];
      const indices = [];
      for (let cursor = 0; cursor < sourceIndices.length; cursor += 1) {
        if (indices.length >= 32) break;
        if (!(cursor in sourceIndices)) continue;
        const value = nonNegativeInt(sourceIndices[cursor]);
        if (Number.isSafeInteger(value) && elementIndexes.has(value)) indices.push(value);
      }
      if (indices.length > 0)
        regions.push({
          id: capPageText(region?.id || `region-${position}`, 32),
          indices,
          elementCount: nonNegativeInt(region?.elementCount),
        });
    }
    payloadBase.regions = regions;
  }
  if (typeof input.regionId === 'string' && PAGE_REGION_ID_PATTERN.test(input.regionId)) {
    payloadBase.regionId = input.regionId;
  }
  if (input.scroll && typeof input.scroll === 'object') payloadBase.scroll = input.scroll;
  if (Array.isArray(input.scrollContainers)) {
    payloadBase.scrollContainers = input.scrollContainers.slice(0, 16);
  }
  if (Array.isArray(input.formNotices)) {
    const formNotices = [];
    const noticeCount = Math.min(input.formNotices.length, CAPS.maxFormNotices);
    for (let position = 0; position < noticeCount; position += 1) {
      const notice = input.formNotices[position];
      const kind = String(notice?.kind || '').toLowerCase();
      if (kind !== 'alert' && kind !== 'status' && kind !== 'error') continue;
      const text = capPageValue(notice?.text, CAPS.maxFormNoticeChars).trim();
      if (text) formNotices.push({ kind, text });
    }
    if (formNotices.length) payloadBase.formNotices = formNotices;
  }
  if (input.metrics && typeof input.metrics === 'object') payloadBase.metrics = input.metrics;
  let elementTotalBytes = 0;
  if (formattedByteLengths) {
    for (let index = 0; index < elements.length; index += 1)
      elementTotalBytes += formattedByteLengths[index];
  } else {
    for (let index = 0; index < elements.length; index += 1)
      elementTotalBytes += jsonNormalizedElementByteLength(elements[index]);
  }
  const baseJsonBytes = utf8ByteLength(JSON.stringify(payloadBase)) - 1;
  const payloadByteLength = (count, elementBytes, contentBytes) =>
    baseJsonBytes + 11 + contentBytes + 13 + elementBytes + Math.max(0, count - 1) + 2;
  if (
    payloadByteLength(elements.length, elementTotalBytes, initialContent.bytes) >
    CAPS.maxPayloadBytes
  ) {
    const elementPrefixBytes = new Array(elements.length + 1);
    elementPrefixBytes[0] = 0;
    if (formattedByteLengths) {
      for (let index = 0; index < elements.length; index += 1) {
        elementPrefixBytes[index + 1] = elementPrefixBytes[index] + formattedByteLengths[index];
      }
    } else {
      for (let index = 0; index < elements.length; index += 1) {
        elementPrefixBytes[index + 1] =
          elementPrefixBytes[index] + jsonNormalizedElementByteLength(elements[index]);
      }
    }
    let low = 0;
    let high = elements.length;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      const candidateContent = contentForCount(middle);
      if (
        payloadByteLength(middle, elementPrefixBytes[middle], candidateContent.bytes) <=
        CAPS.maxPayloadBytes
      )
        low = middle;
      else high = middle - 1;
    }
    elements = elements.slice(0, low);
    content = contentForCount(low).content;
  }
  return { ...payloadBase, content, elements };
}
export const isCurrentSnapshot = (expected, current) =>
  Boolean(expected && current && String(expected) === String(current));
