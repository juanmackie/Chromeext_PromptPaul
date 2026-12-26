/** @fileoverview Page-action names, constants, and bounded argument normalization.
 * @module pageActionArgs */
import {
  PAGE_DOM_CAPS,
  capPageText,
  normalizePageActionHttpUrl,
  normalizeRegionId,
} from './pageDom.js';
const freezeList = (text) => Object.freeze(text.split(' '));
export const PAGE_ACTION_NAMES = freezeList(
  'page_get_state page_click page_hover page_mark page_input page_set_value page_keypress page_select page_scroll page_find_text page_wait page_batch page_webmcp_tools page_webmcp_call'
);
export const READ_ONLY_PAGE_ACTIONS = freezeList(
  'page_get_state page_hover page_mark page_scroll page_find_text page_wait page_batch page_webmcp_tools'
);
export const PAGE_WEBMCP_CAPS = Object.freeze({
  maxTools: 24,
  maxNameChars: 64,
  maxDescriptionChars: 200,
  maxSchemaChars: 2_000,
  maxInputChars: 1_500,
  maxResultChars: 4_000,
  timeoutMs: 8_000,
});
const WEBMCP_TOOL_NAME_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/;
export function normalizeWebMcpToolName(value) {
  const name = typeof value === 'string' ? value.trim() : '';
  return WEBMCP_TOOL_NAME_PATTERN.test(name) ? name : '';
}
export const PAGE_TAB_ACTION_NAMES = freezeList(
  'page_list_tabs page_open_tab page_open_link page_switch_tab page_go_back page_close_tab'
);
export const PAGE_USER_INPUT_ACTION_NAME = 'page_request_user_input';
export const PAGE_MANUAL_INTERVENTION_ACTION_NAME = 'page_pause_for_user';
export const PAGE_ACTION_KEYS = freezeList(
  'Enter Escape Tab Shift+Tab ArrowUp ArrowDown ArrowLeft ArrowRight Backspace Delete Space Home End PageUp PageDown'
);
export const PAGE_ACTION_TITLE_MAX_CHARS = 80;
const CAPS = PAGE_DOM_CAPS;
const SECRET_TOPIC_PATTERN =
  /password|passcode|one[-_ ]?time|otp|api[-_ ]?key|token|secret|credential/i;
const SECRET_DISCLOSURE_PATTERN =
  /\b(?:tell me|send me|send it to me|share (?:it )?with me|give me|paste (?:it )?(?:here|in(?:to)? (?:the |this )?(?:chat|panel|composer))|reply with|type (?:it )?(?:here|in(?:to)? (?:the |this )?(?:chat|panel|composer))|in (?:the|this) (?:chat|panel|composer)|to me)\b/i;
const ON_PAGE_STEP_PATTERN =
  /\b(?:on|in|into)\s+(?:the|this)\s+(?:page|tab|site|window|browser|form|screen)\b|\byourself\b|\bvisible tab\b|\bsign(?:ing)? in on\b/i;
const HIGH_RISK_REQUEST_PATTERN =
  /payment|purchase|buy|checkout|\bpay\b|transfer|delete|remove|destructive|security settings|change password/i;
const CREDENTIAL_TITLE_PATTERN =
  /password|passcode|one[-_ ]?time|otp|2fa|secret|api[-_ ]?key|token|credit|debit|card|\bcvv\b|\bcvc\b|ssn|social security|credential|previous password|pincode|bank/i;
const EXPECT_ACTIONS = new Set(['page_click', 'page_keypress', 'page_input']);
const SNAPSHOT_ACTIONS = new Set(
  'page_click page_hover page_input page_set_value page_select'.split(' ')
);
const SNAPSHOT_ID_ERROR = 'A current snapshotId is required.';
const ELEMENT_INDEX_ERROR = 'Element index is outside the allowed range.';
const REGION_ERROR =
  'Region must be region-N from the latest snapshot regions list (for example region-0), not a snapshotId.';
class ArgError extends Error {}
const invalid = (error) => ({ valid: false, error });
const valid = (value) => ({ valid: true, value });
const checkObject = (args, message) =>
  args && typeof args === 'object' && !Array.isArray(args) ? null : invalid(message);
const need = (condition, message) => {
  if (!condition) throw new ArgError(message);
};
export function requestsHighRiskUserAction(question) {
  const text = String(question || '');
  if (HIGH_RISK_REQUEST_PATTERN.test(text)) return true;
  if (!SECRET_TOPIC_PATTERN.test(text)) return false;
  if (SECRET_DISCLOSURE_PATTERN.test(text)) return true;
  return !ON_PAGE_STEP_PATTERN.test(text);
}
export function normalizePageActionErrandUrl(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > CAPS.maxUrlChars) return '';
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch (_) {
    return '';
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    return '';
  }
  return normalizePageActionHttpUrl(parsed.href);
}
export const isPageActionName = (value) => PAGE_ACTION_NAMES.includes(String(value || ''));
export const isPageActionReadOnly = (value) => READ_ONLY_PAGE_ACTIONS.includes(String(value || ''));
export const isPageTabActionName = (value) => PAGE_TAB_ACTION_NAMES.includes(String(value || ''));
export const isPageUserInputActionName = (value) =>
  String(value || '') === PAGE_USER_INPUT_ACTION_NAME;
export const isPageManualInterventionActionName = (value) =>
  String(value || '') === PAGE_MANUAL_INTERVENTION_ACTION_NAME;
export function normalizePageActionTitle(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') return invalid('Title must be a string.');
  const title = raw.trim();
  if (!title) return null;
  if (title.length > PAGE_ACTION_TITLE_MAX_CHARS) {
    return invalid(`Title is limited to ${PAGE_ACTION_TITLE_MAX_CHARS} characters.`);
  }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(title)) {
    return invalid('Title cannot contain control characters.');
  }
  if (CREDENTIAL_TITLE_PATTERN.test(title)) {
    return invalid('Title cannot reference credentials, secret, or payment data.');
  }
  return valid(title);
}
function normalizeOptionalRegion(value) {
  if (value == null) return {};
  const regionId = normalizeRegionId(value);
  need(regionId, REGION_ERROR);
  return { regionId };
}
function snapshotAndIndex(args) {
  const snapshotId = capPageText(args.snapshotId, 128);
  const index = Number(args.index);
  need(Boolean(snapshotId), SNAPSHOT_ID_ERROR);
  need(Number.isSafeInteger(index) && index >= 0, ELEMENT_INDEX_ERROR);
  return { snapshotId, index };
}
const ACTION_ARG_PARSERS = {
  page_get_state(args) {
    const region = normalizeOptionalRegion(args.regionId);
    return region.regionId ? { regionId: region.regionId } : {};
  },
  page_webmcp_call(args) {
    const name = normalizeWebMcpToolName(args.name);
    need(name, 'Use a tool name from page_webmcp_tools.');
    let toolArguments;
    if (args.arguments != null) {
      need(
        typeof args.arguments === 'object' && !Array.isArray(args.arguments),
        'Tool arguments must be an object.'
      );
      let serialized;
      try {
        serialized = JSON.stringify(args.arguments);
      } catch (_) {
        serialized = '';
      }
      need(
        Boolean(serialized) && serialized.length <= PAGE_WEBMCP_CAPS.maxInputChars,
        `Tool arguments must serialize to at most ${PAGE_WEBMCP_CAPS.maxInputChars} characters.`
      );
      toolArguments = args.arguments;
    }
    return { name, ...(toolArguments ? { arguments: toolArguments } : {}) };
  },
  page_wait(args) {
    const condition = String(args.condition || '')
      .trim()
      .toLowerCase();
    need(
      ['text', 'text_gone', 'url_changed'].includes(condition),
      'Wait condition must be text, text_gone, or url_changed.'
    );
    const timeoutMs = Number(args.timeoutMs ?? 5_000);
    need(
      Number.isInteger(timeoutMs) && timeoutMs >= 0 && timeoutMs <= CAPS.maxWaitMs,
      `Wait timeout must be between 0 and ${CAPS.maxWaitMs} milliseconds.`
    );
    const text = capPageText(args.text, CAPS.maxFindQueryChars);
    need(
      condition === 'url_changed' || Boolean(text),
      'Wait text cannot be empty for this condition.'
    );
    const region = normalizeOptionalRegion(args.regionId);
    return {
      condition,
      timeoutMs,
      ...(text ? { text } : {}),
      ...(region.regionId ? { regionId: region.regionId } : {}),
    };
  },
  page_batch(args) {
    need(
      Array.isArray(args.actions) && args.actions.length >= 2,
      'A page batch must contain 2 to 6 read-only actions.'
    );
    need(
      args.actions.length <= CAPS.maxBatchActions,
      `A page batch is limited to ${CAPS.maxBatchActions} actions.`
    );
    const actions = [];
    for (const entry of args.actions) {
      need(
        entry && typeof entry === 'object' && !Array.isArray(entry),
        'Each page batch item must be an action object.'
      );
      const name = String(entry.name || '');
      need(
        READ_ONLY_PAGE_ACTIONS.includes(name) && !['page_batch', 'page_mark'].includes(name),
        'Page batches support only non-nested read-only actions.'
      );
      const entryArgs =
        entry.args && typeof entry.args === 'object' && !Array.isArray(entry.args)
          ? entry.args
          : Object.fromEntries(
              Object.entries(entry).filter(([key]) => !['name', 'args', 'title'].includes(key))
            );
      const normalized = normalizePageActionArgs(name, entryArgs);
      need(normalized.valid, normalized.error);
      actions.push({ name, args: normalized.value });
    }
    return { actions };
  },
  page_mark(args) {
    need(args.clear == null || typeof args.clear === 'boolean', 'Clear must be a boolean.');
    if (args.clear === true) return { clear: true };
    const label =
      args.label == null ? '' : typeof args.label === 'string' ? args.label.trim() : null;
    need(label !== null, 'Label must be a string.');
    need(
      label.length <= PAGE_ACTION_TITLE_MAX_CHARS,
      `Label is limited to ${PAGE_ACTION_TITLE_MAX_CHARS} characters.`
    );
    // eslint-disable-next-line no-control-regex
    need(!/[\u0000-\u001f\u007f]/.test(label), 'Label cannot contain control characters.');
    need(
      !CREDENTIAL_TITLE_PATTERN.test(label),
      'Label cannot reference credentials, secret, or payment data.'
    );
    return { ...snapshotAndIndex(args), ...(label ? { label } : {}) };
  },
  page_find_text(args) {
    const query = capPageText(args.query, CAPS.maxFindQueryChars);
    need(Boolean(query), 'Search text cannot be empty.');
    const region = normalizeOptionalRegion(args.regionId);
    return region.regionId ? { query, regionId: region.regionId } : { query };
  },
  page_scroll(args) {
    const index = args.index == null ? null : Number(args.index);
    const snapshotId = capPageText(args.snapshotId, 128);
    need(
      index == null || (Boolean(snapshotId) && Number.isSafeInteger(index) && index >= 0),
      'Element-scoped scroll requires a current snapshot and safe element ID.'
    );
    const direction = String(args.direction || (args.down === false ? 'up' : 'down')).toLowerCase();
    const pages = Number(args.pages ?? 0.5);
    const containerIndex = args.containerIndex == null ? null : Number(args.containerIndex);
    need(
      ['up', 'down', 'left', 'right'].includes(direction),
      'Scroll direction must be up, down, left, or right.'
    );
    need(
      Number.isFinite(pages) && pages >= 0 && pages <= CAPS.maxScrollPages,
      `Scroll pages must be between 0 and ${CAPS.maxScrollPages}.`
    );
    need(
      containerIndex === null ||
        (Number.isInteger(containerIndex) &&
          containerIndex >= 0 &&
          containerIndex < CAPS.maxScrollContainers),
      'Scroll container index is outside the allowed range.'
    );
    return {
      direction,
      pages,
      ...(containerIndex === null ? {} : { containerIndex }),
      ...(index === null ? {} : { snapshotId, index }),
    };
  },
  page_keypress(args) {
    need(PAGE_ACTION_KEYS.includes(args.key), 'Unsupported page key.');
    const snapshotId = capPageText(args.snapshotId, 128);
    if (args.index == null) return { key: args.key, ...(snapshotId ? { snapshotId } : {}) };
    return { ...snapshotAndIndex(args), key: args.key };
  },
  page_input(args) {
    const mode = args.mode ?? 'replace';
    need(['replace', 'append'].includes(mode), 'Input mode must be replace or append.');
    const text = String(args.text ?? args.value ?? args.option ?? '');
    need(Boolean(text.trim()), 'Input text cannot be empty.');
    need(
      text.length <= CAPS.maxInputChars,
      `Input text is limited to ${CAPS.maxInputChars} characters.`
    );
    need(args.submit == null || typeof args.submit === 'boolean', 'Submit must be a boolean.');
    return { text, mode, ...(args.submit === true ? { submit: true } : {}) };
  },
  page_set_value(args) {
    need(
      typeof args.value === 'string' ||
        (typeof args.value === 'number' && Number.isFinite(args.value)),
      'A bounded string or numeric value is required.'
    );
    const value = String(args.value);
    need(
      Boolean(value) && value.length <= CAPS.maxValueChars,
      'Set value is limited to 160 characters.'
    );
    return { value };
  },
  page_select(args) {
    const option = capPageText(args.option ?? args.optionText, CAPS.maxElementTextChars);
    need(Boolean(option), 'A select option is required.');
    return { option };
  },
  page_click(args) {
    need(args.count == null || [1, 2].includes(args.count), 'Click count must be 1 or 2.');
    need(args.newTab == null || typeof args.newTab === 'boolean', 'New tab must be a boolean.');
    return {
      ...(args.count != null ? { count: args.count } : {}),
      ...(args.newTab === true ? { newTab: true } : {}),
    };
  },
};
export function normalizePageActionArgs(actionName, args = {}) {
  if (!isPageActionName(actionName)) return invalid('Unknown page action.');
  const objectError = checkObject(args, 'Page action arguments must be an object.');
  if (objectError) return objectError;
  const title = normalizePageActionTitle(args.title);
  let expect;
  const rawExpect = args.expect;
  if (
    rawExpect != null &&
    EXPECT_ACTIONS.has(actionName) &&
    typeof rawExpect === 'object' &&
    !Array.isArray(rawExpect)
  ) {
    const type = String(rawExpect.type || '').trim();
    const text = capPageText(
      rawExpect.text ?? rawExpect[type] ?? rawExpect.text_appears ?? rawExpect.text_gone,
      CAPS.maxFindQueryChars
    );
    if (['text_appears', 'text_gone'].includes(type) && text) expect = { type, text };
    else if (type === 'url_changes') expect = { type };
  }
  try {
    let baseFields = {};
    if (SNAPSHOT_ACTIONS.has(actionName)) baseFields = snapshotAndIndex(args);
    const parsed = (ACTION_ARG_PARSERS[actionName] || (() => ({})))(args);
    return valid({
      ...baseFields,
      ...parsed,
      ...(title?.valid && title.value ? { title: title.value } : {}),
      ...(expect ? { expect } : {}),
    });
  } catch (error) {
    if (error instanceof ArgError) return invalid(error.message);
    throw error;
  }
}
function tabIdArgs(args) {
  const tabId = Number(args.tabId);
  need(Number.isInteger(tabId) && tabId >= 1, 'A valid owned tabId is required.');
  return { tabId };
}
const TAB_ARG_PARSERS = {
  page_list_tabs() {
    return {};
  },
  page_open_link(args) {
    return { ...snapshotAndIndex(args), background: args.background === true };
  },
  page_open_tab(args) {
    need(
      typeof args.url === 'string' &&
        Boolean(args.url.trim()) &&
        args.url.length <= CAPS.maxUrlChars,
      'A bounded http(s) URL is required.'
    );
    let url;
    try {
      url = new URL(args.url.trim());
    } catch (_) {
      throw new ArgError('A valid http(s) URL is required.');
    }
    need(['http:', 'https:'].includes(url.protocol), 'Only http(s) tab URLs are allowed.');
    const normalizedUrl = `${url.origin}${url.pathname}`;
    need(normalizedUrl.length <= CAPS.maxUrlChars, 'The normalized http(s) URL is too long.');
    return { url: normalizedUrl, background: args.background === true };
  },
  page_switch_tab: tabIdArgs,
  page_go_back: tabIdArgs,
  page_close_tab: tabIdArgs,
};
export function normalizePageTabActionArgs(actionName, args = {}) {
  if (!isPageTabActionName(actionName)) return invalid('Unknown tab action.');
  const objectError = checkObject(args, 'Tab action arguments must be an object.');
  if (objectError) return objectError;
  try {
    return valid(TAB_ARG_PARSERS[actionName](args));
  } catch (error) {
    if (error instanceof ArgError) return invalid(error.message);
    throw error;
  }
}
function readQuestion(args, objectError, emptyError) {
  const checked = checkObject(args, objectError);
  if (checked) return checked;
  const question = capPageText(args.question, 600);
  if (!question) return invalid(emptyError);
  return { question, risky: requestsHighRiskUserAction(question) };
}
export function normalizePageManualInterventionArgs(args = {}) {
  const parsed = readQuestion(
    args,
    'Manual-intervention arguments must be an object.',
    'A clear manual-intervention request is required.'
  );
  if (parsed.valid === false) return parsed;
  if (parsed.risky) {
    return invalid(
      'Ask the user to complete the step on the page itself (for example signing in or solving a CAPTCHA there), then resume. Never ask them to disclose a secret to you, approve a payment, make a destructive change, or change security settings.'
    );
  }
  return valid({ question: parsed.question });
}
export function normalizePageUserInputArgs(args = {}) {
  const parsed = readQuestion(
    args,
    'User-input arguments must be an object.',
    'A clear question is required.'
  );
  if (parsed.valid === false) return parsed;
  if (parsed.risky) {
    return invalid(
      'Ask about the step the user can complete on the page, or what they prefer. Never ask them to disclose a secret to you, approve a payment, make a destructive change, or change security settings.'
    );
  }
  const options = Array.isArray(args.options)
    ? args.options
        .map((option) => capPageText(option, 120))
        .filter(Boolean)
        .slice(0, 6)
    : [];
  return valid({ question: parsed.question, options });
}
