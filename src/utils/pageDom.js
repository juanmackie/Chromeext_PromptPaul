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
const textEncoder = new TextEncoder();
// Matches text already in capPageText shape: no NUL, non-empty whitespace runs collapsed to a
// single ASCII space between visible characters. Lets the common already-normalized case skip
// two regex passes and trim.
const PAGE_TEXT_ALREADY_NORMALIZED = /^[^\s\u0000]+(?: [^\s\u0000]+)*$/u; // eslint-disable-line no-control-regex
// Matches control/lone-CR input that capSnapshotText must rewrite; absent means only trim/slice.
const SNAPSHOT_TEXT_NEEDS_CLEANUP = /[\u0000\r]/u; // eslint-disable-line no-control-regex
// Matches input that may need value redaction; absent means no NUL, digit, or bearer/basic token.
const VALUE_NEEDS_REDACTION = /\u0000|\d|bearer|basic/iu; // eslint-disable-line no-control-regex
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
  if (PAGE_TEXT_ALREADY_NORMALIZED.test(text))
    return text.length > limit ? text.slice(0, limit) : text;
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
export function isSensitivePageElement(element = {}) {
  const type = String(element.type || '').toLowerCase();
  const autocomplete = String(element.autocomplete || '').toLowerCase();
  const tag = String(element.tag || '').toLowerCase();
  const valueBearing =
    element.editable === true ||
    tag === 'input' ||
    tag === 'textarea' ||
    tag === 'select' ||
    tag === 'option';
  const descriptor =
    String(element.tag || '') +
    ' ' +
    String(element.name || '') +
    ' ' +
    String(element.role || '') +
    ' ' +
    String(element.label || '') +
    ' ' +
    String(element.title || '') +
    ' ' +
    String(element.placeholder || '') +
    ' ' +
    String(element.text || '') +
    ' ' +
    type +
    ' ' +
    autocomplete;
  return (
    type === 'password' ||
    type === 'hidden' ||
    type === 'file' ||
    autocomplete.includes('current-password') ||
    autocomplete.includes('new-password') ||
    autocomplete.includes('one-time-code') ||
    (valueBearing ? SENSITIVE_INPUT_PATTERN : SENSITIVE_CONTROL_PATTERN).test(descriptor)
  );
}
export function normalizePageElement(raw = {}, index = 0) {
  const sensitive = Boolean(raw.sensitive) || isSensitivePageElement(raw);
  const tag = capPageText(raw.tag || 'element', 32).toLowerCase();
  const frameOrigin = parsePageActionOrigin(raw.frameOrigin);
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
  const formMethod = String(formMethodValue || '').toLowerCase();
  if (formMethod === 'get' || formMethod === 'post' || formMethod === 'dialog')
    normalized.formMethod = String(formMethodValue).toLowerCase();
  const text = sensitive ? '' : capPageText(raw.text);
  if (text) normalized.text = text;
  normalized.disabled = Boolean(raw.disabled);
  if (typeof raw.checked === 'boolean' || raw.checked === 'mixed') normalized.checked = raw.checked;
  const haspopup = normalizeAriaValue(raw.haspopup, ARIA_POPUP_VALUES, 'menu');
  if (haspopup !== undefined) normalized.haspopup = haspopup;
  const current = normalizeAriaValue(raw.current, ARIA_CURRENT_VALUES);
  if (current !== undefined) normalized.current = current;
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
  const formOrigin = parsePageActionOrigin(raw.formActionOrigin);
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
  const text = typeof value === 'string' ? value : String(value);
  if (text === '') return '';
  const limit = Math.max(0, maxLength);
  if (!(limit > 0)) return '';
  if (!VALUE_NEEDS_REDACTION.test(text)) return text.length > limit ? text.slice(0, limit) : text;
  return text
    .replace(/\u0000/gu, '') // eslint-disable-line no-control-regex
    .replace(/\b(?:\d[ -]*?){13,19}\b/gu, '[REDACTED_NUMBER]')
    .replace(/\b\d{3}[- ]?\d{2}[- ]?\d{4}\b/gu, '[REDACTED_ID]')
    .replace(/\b(?:bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}\b/giu, '[REDACTED_TOKEN]')
    .slice(0, limit);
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
const utf8ByteLength = (text) => textEncoder.encode(String(text ?? '')).length;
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
  const buildContent = (list) => {
    if (input.observationFormat === 'outline')
      return capSnapshotText(input.content, Math.min(maxChars, CAPS.maxOutlineChars));
    let content = '';
    for (let index = 0; index < list.length; index += 1)
      content += `${index ? '\n' : ''}${formatPageElement(list[index])}`;
    return capSnapshotText(content, maxChars);
  };
  let content = buildContent(elements);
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
  if (
    utf8ByteLength(JSON.stringify({ ...payloadBase, content, elements })) > CAPS.maxPayloadBytes
  ) {
    let low = 0;
    let high = elements.length;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      const candidateElements = elements.slice(0, middle);
      const candidateContent = buildContent(candidateElements);
      const bytes = utf8ByteLength(
        JSON.stringify({ ...payloadBase, content: candidateContent, elements: candidateElements })
      );
      if (bytes <= CAPS.maxPayloadBytes) low = middle;
      else high = middle - 1;
    }
    elements = elements.slice(0, low);
    content = buildContent(elements);
  }
  return { ...payloadBase, content, elements };
}
export const isCurrentSnapshot = (expected, current) =>
  Boolean(expected && current && String(expected) === String(current));
