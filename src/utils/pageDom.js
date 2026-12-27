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
export function normalizeRegionId(value) {
  const text = String(value ?? '').trim();
  return PAGE_REGION_ID_PATTERN.test(text) ? text.slice(0, 32) : null;
}
export function capPageText(value, maxLength = CAPS.maxElementTextChars) {
  return String(value ?? '')
    .replace(/\u0000/gu, '') // eslint-disable-line no-control-regex
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, Math.max(0, maxLength));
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
  const text = String(value ?? '');
  if (maxChars && text.length > maxChars) return null;
  try {
    const parsed = new URL(text);
    if (!allowNonHttp && !['http:', 'https:'].includes(parsed.protocol)) return null;
    if (rejectCredentials && (parsed.username || parsed.password)) return null;
    if (requireRoot && (parsed.pathname !== '/' || parsed.search || parsed.hash)) return null;
    return parsed;
  } catch (_) {
    return null;
  }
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
  const tag = String(element.tag || element.tagName || '').toLowerCase();
  const valueBearing =
    element.editable === true || ['input', 'textarea', 'select', 'option'].includes(tag);
  const descriptor = [
    element.tag,
    element.name,
    element.role,
    element.label,
    element.title,
    element.placeholder,
    element.text,
    type,
    autocomplete,
  ]
    .map((value) => String(value || ''))
    .join(' ');
  return (
    ['password', 'hidden', 'file'].includes(type) ||
    ['current-password', 'new-password', 'one-time-code'].some((part) =>
      autocomplete.includes(part)
    ) ||
    (valueBearing ? SENSITIVE_INPUT_PATTERN : SENSITIVE_CONTROL_PATTERN).test(descriptor)
  );
}
export function normalizePageElement(raw = {}, index = 0) {
  const sensitive = Boolean(raw.sensitive) || isSensitivePageElement(raw);
  const tag = capPageText(raw.tag || raw.tagName || 'element', 32).toLowerCase();
  const frameOrigin = parsePageActionUrl(raw.frameOrigin)?.origin || '';
  const normalized = {
    index: Math.max(0, Math.floor(Number(index) || 0)),
    ...(frameOrigin ? { frameOrigin } : {}),
    elementKey: capPageText(raw.elementKey, 64),
    tag,
    role: capPageText(raw.role, CAPS.maxAttributeChars),
    name: capPageText(raw.name, CAPS.maxAttributeChars),
    domId: capPageText(raw.domId, CAPS.maxAttributeChars),
    label: capPageText(raw.label, CAPS.maxAttributeChars),
    title: sensitive ? '' : capPageText(raw.title, CAPS.maxAttributeChars),
    placeholder: sensitive ? '' : capPageText(raw.placeholder, CAPS.maxAttributeChars),
    type: lowercaseText(raw.type, 32),
    formMethod: ['get', 'post', 'dialog'].includes(String(raw.formMethod || '').toLowerCase())
      ? String(raw.formMethod).toLowerCase()
      : undefined,
    text: sensitive ? '' : capPageText(raw.text),
    disabled: Boolean(raw.disabled),
    checked: typeof raw.checked === 'boolean' || raw.checked === 'mixed' ? raw.checked : undefined,
    haspopup: normalizeAriaValue(raw.haspopup, ARIA_POPUP_VALUES, 'menu'),
    current: normalizeAriaValue(raw.current, ARIA_CURRENT_VALUES),
    error:
      !sensitive && typeof raw.error === 'string' && raw.error.trim()
        ? capPageValue(raw.error, CAPS.maxErrorChars)
        : undefined,
    sensitive,
    value: !sensitive && typeof raw.value === 'string' ? capPageValue(raw.value) : undefined,
  };
  for (const key of 'expanded selected pressed'.split(' ')) {
    if (typeof raw[key] === 'boolean') normalized[key] = raw[key];
  }
  for (const key of 'editable newlyVisible focused inForm invalid'.split(' ')) {
    if (raw[key] === true) normalized[key] = true;
  }
  const formOrigin = parsePageActionUrl(raw.formActionOrigin);
  if (formOrigin) normalized.formActionOrigin = formOrigin.origin;
  if (raw.submitControl && typeof raw.submitControl === 'object') {
    normalized.submitControl = normalizePageElement(
      { ...raw.submitControl, submitControl: undefined, value: undefined },
      0
    );
  }
  if ((tag === 'a' || normalized.role === 'link') && raw.href) {
    if (raw.linkHasQueryOrFragment === true) normalized.linkHasQueryOrFragment = true;
    const link = parsePageActionUrl(raw.href);
    if (link) {
      link.search = '';
      link.hash = '';
      normalized.href = sanitizePageActionUrl(link.href);
    }
    const target = lowercaseText(raw.target, 32);
    if (target) normalized.target = target;
    if (raw.download === true) normalized.download = true;
  }
  for (const key of Object.keys(normalized)) {
    if (normalized[key] === undefined || (normalized[key] === '' && key !== 'value')) {
      delete normalized[key];
    }
  }
  return normalized;
}
function capPageValue(value, maxLength = CAPS.maxValueChars) {
  return String(value ?? '')
    .replace(/\u0000/gu, '') // eslint-disable-line no-control-regex
    .replace(/\b(?:\d[ -]*?){13,19}\b/gu, '[REDACTED_NUMBER]')
    .replace(/\b\d{3}[- ]?\d{2}[- ]?\d{4}\b/gu, '[REDACTED_ID]')
    .replace(/\b(?:bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}\b/giu, '[REDACTED_TOKEN]')
    .slice(0, Math.max(0, maxLength));
}
function isSupportedPageControl(value) {
  const tag = typeof value === 'string' ? value : value?.tag || value?.tagName;
  return CONTROL_TAGS.has(String(tag || '').toLowerCase()) || Boolean(value?.contenteditable);
}
export function formatPageElement(element = {}) {
  const attrs = [];
  for (const key of 'role name label title placeholder type formMethod href target'.split(' ')) {
    if (element[key]) attrs.push(`${key}=${JSON.stringify(capPageText(element[key], 80))}`);
  }
  for (const key of 'checked expanded haspopup selected pressed current'.split(' ')) {
    if (element[key] !== undefined) attrs.push(`${key}=${element[key]}`);
  }
  for (const [key, label] of [
    ['disabled', 'disabled=true'],
    ['editable', 'editable=true'],
    ['newlyVisible', 'new=true'],
    ['invalid', 'invalid=true'],
  ]) {
    if (element[key]) attrs.push(label);
  }
  if (element.error && !element.sensitive) {
    attrs.push(`error=${JSON.stringify(capPageText(element.error, 160))}`);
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
  const value = String(rawUrl ?? '');
  try {
    const parsed = new URL(value);
    parsed.search = '';
    parsed.hash = '';
    const availablePathChars = Math.max(0, CAPS.maxUrlChars - parsed.origin.length);
    return `${parsed.origin}${parsed.pathname.slice(0, availablePathChars)}`.slice(
      0,
      CAPS.maxUrlChars
    );
  } catch (_) {
    return value.split(/[?#]/, 1)[0].slice(0, CAPS.maxUrlChars);
  }
}
export function normalizePageActionHttpUrl(rawUrl) {
  const parsed = parsePageActionUrl(rawUrl);
  return parsed ? sanitizePageActionUrl(parsed.href) : '';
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
  return String(value ?? '')
    .replace(/\u0000/gu, '') // eslint-disable-line no-control-regex
    .replace(/\r\n/gu, '\n')
    .trim()
    .slice(0, Math.max(0, maxLength));
}
const nonNegativeInt = (value) => Math.max(0, Math.floor(Number(value) || 0));
export function normalizePageSnapshot(input = {}) {
  const rawElements = Array.isArray(input.elements) ? input.elements : [];
  const maxChars = Math.min(CAPS.maxSnapshotChars, Number(input.maxChars) || CAPS.maxSnapshotChars);
  let elements = rawElements
    .filter((element) => isSupportedPageControl(element) || element?.tag)
    .slice(0, CAPS.maxElements)
    .map((element, index) => normalizePageElement(element, element.index ?? index));
  let valueCharsRemaining = CAPS.maxTotalValueChars;
  for (const element of elements) {
    if (typeof element.value !== 'string') continue;
    element.value = element.value.slice(0, valueCharsRemaining);
    valueCharsRemaining -= element.value.length;
  }
  const buildContent = (list) =>
    input.observationFormat === 'outline'
      ? capSnapshotText(input.content, Math.min(maxChars, CAPS.maxOutlineChars))
      : capSnapshotText(list.map(formatPageElement).join('\n'), maxChars);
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
    const elementIndexes = new Set(elements.map((element) => element.index));
    payloadBase.regions = input.regions
      .slice(0, 12)
      .map((region, position) => {
        const indices = (Array.isArray(region?.indices) ? region.indices : [])
          .map(nonNegativeInt)
          .filter((value) => Number.isSafeInteger(value) && elementIndexes.has(value))
          .slice(0, 32);
        return {
          id: capPageText(region?.id || `region-${position}`, 32),
          indices,
          elementCount: nonNegativeInt(region?.elementCount),
        };
      })
      .filter((region) => region.indices.length > 0);
  }
  if (typeof input.regionId === 'string' && PAGE_REGION_ID_PATTERN.test(input.regionId)) {
    payloadBase.regionId = input.regionId;
  }
  if (input.scroll && typeof input.scroll === 'object') payloadBase.scroll = input.scroll;
  if (Array.isArray(input.scrollContainers)) {
    payloadBase.scrollContainers = input.scrollContainers.slice(0, 16);
  }
  if (Array.isArray(input.formNotices)) {
    const formNotices = input.formNotices
      .slice(0, CAPS.maxFormNotices)
      .map((notice) => {
        const kind = String(notice?.kind || '').toLowerCase();
        if (!['alert', 'status', 'error'].includes(kind)) return null;
        const text = capPageValue(notice?.text, CAPS.maxFormNoticeChars).trim();
        return text ? { kind, text } : null;
      })
      .filter(Boolean);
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
