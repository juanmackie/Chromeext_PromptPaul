import { describe, expect, it } from 'vitest';
import {
  PAGE_ACTION_OCCLUSION_CODE as OCCLUSION,
  PAGE_ACTION_RISKS as RISK,
  buildPageActionOcclusionFailure,
  evaluatePageActionPolicy as evaluate,
  isPageActionPreDispatchFailure as preDispatch,
  isPageActionReadOnly as readOnly,
  isPrivateDestinationBlocked as privateBlocked,
  normalizePageActionArgs as N,
  normalizePageActionOccluder as O,
  normalizePageManualInterventionArgs as M,
  normalizePageTabActionArgs as T,
  normalizePageUserInputArgs as U,
  requestsHighRiskUserAction as highRiskUser,
} from '../src/utils/pageActionPolicy.js';
const policy = (actionName, target, args, trustedMode) =>
  evaluate(
    trustedMode === undefined
      ? { actionName, target, args }
      : { actionName, target, args, trustedMode }
  );
const P = (actionName, overrides = {}) => evaluate({ actionName, ...overrides });
const C = (target, overrides = {}) => P('page_click', { target, ...overrides });
const eq = (actual, expected) => expect(actual).toBe(expected);
const eqAll = (...pairs) => {
  for (let index = 0; index < pairs.length; index += 2) eq(pairs[index], pairs[index + 1]);
};
const equal = (actual, expected) => expect(actual).toEqual(expected);
const match = (actual, expected) => expect(actual).toMatchObject(expected);
const ok = (name, args, value) => equal(N(name, args), { valid: true, value });
const yes = (name, args, expected = true) => eq(N(name, args).valid, expected);
const no = (name, args, error) =>
  equal(N(name, args), error ? { valid: false, error } : { valid: false });
const tv = (name, args, value) => equal(T(name, args), { valid: true, value });
const bad = (url) => match(T('page_open_tab', { url }), { valid: false });
const blocked = (destination, source, expected = true) =>
  eq(privateBlocked(destination, source), expected);
const manual = (question, expected) => {
  eqAll(highRiskUser(question), !expected, M({ question }).valid, expected);
};
const searchTarget = {
  tag: 'textarea',
  role: 'combobox',
  name: 'q',
  label: 'Search',
  frameOrigin: 'https://www.google.com',
  formMethod: 'get',
  formActionOrigin: 'https://www.google.com',
  submitControl: {
    tag: 'input',
    name: 'btnK',
    label: 'Google Search',
    type: 'submit',
    formMethod: 'get',
  },
};
const textarea = { tag: 'textarea', label: 'Search', text: 'Search' };
const continueBtn = { tag: 'button', text: 'Continue' };
const detailsBtn = { tag: 'button', text: 'Open details' };
const option = { tag: 'div', role: 'option', label: 'Japan' };
const menu = { tag: 'button', role: 'menuitem', label: 'Analytics' };
const link = { tag: 'a', role: 'link', text: 'Open', href: 'https://external.example/docs' };
const message = { tag: 'input', label: 'Message', submitControl: { tag: 'button', label: 'Send' } };
const LOW = { risk: 'low', requiresConfirmation: false };
const AUTO = { allowed: true, requiresConfirmation: false };
const READ = { allowed: true, requiresConfirmation: false };
const DENIED = { allowed: false };
const PROHIBITED = { allowed: false, prohibited: true, risk: RISK.PROHIBITED };
const EXPLICIT = { allowed: true, requiresConfirmation: true };
const CONFIDENTIAL = { tag: 'input', type: 'password', name: 'password', sensitive: true };
const sensitiveOrigin = (origin) => {
  const sitePolicies = { [origin]: 'allow_low_risk' };
  match(C(option, { origin, sitePolicies }), { allowed: true, requiresConfirmation: true });
  match(C(menu, { origin, trustedMode: true }), { allowed: true, requiresConfirmation: true });
  match(P('page_get_state', { origin, sitePolicies }), READ);
};
const siteBlocks = (strictMode) => {
  match(
    P('page_get_state', {
      strictMode,
      origin: 'https://blocked.test',
      sitePolicies: { 'https://blocked.test': 'block' },
    }),
    { allowed: false, code: 'PAGE_ACTION_SITE_BLOCKED' }
  );
  match(C({ tag: 'button', label: 'Delete account', text: 'Delete account' }, { strictMode }), {
    allowed: true,
    requiresConfirmation: true,
    risk: RISK.HIGH,
  });
  match(P('page_input', { strictMode, target: CONFIDENTIAL }), PROHIBITED);
};
describe('pageActionPolicy', () => {
  it('classifies form submission as medium risk and blocks sensitive targets', () => {
    ok('page_keypress', { key: 'Enter' }, { key: 'Enter' });
    yes('page_keypress', { key: 'Control+L' }, false);
    yes('page_keypress', { key: 'Escape', index: 2 }, false);
    const submitMessage = {
      ...message,
      submitControl: { tag: 'button', label: 'Send', type: 'submit' },
    };
    match(policy('page_keypress', submitMessage, { key: 'Enter' }), {
      allowed: true,
      risk: RISK.MEDIUM,
      requiresConfirmation: false,
    });
    match(policy('page_input', submitMessage, { submit: true }), {
      allowed: true,
      risk: RISK.MEDIUM,
      requiresConfirmation: false,
    });
    match(policy('page_keypress', message, { key: 'Escape' }, true), LOW);
    match(policy('page_keypress', { ...message, sensitive: true }, { key: 'Enter' }), DENIED);
  });
  it('allows same-origin search GET submissions and treats other form submits as medium risk', () => {
    for (const [name, args] of [
      ['page_input', { submit: true }],
      ['page_keypress', { key: 'Enter' }],
    ])
      match(policy(name, searchTarget, args), { ...LOW, allowed: true });
    for (const target of [
      {
        ...searchTarget,
        formMethod: 'post',
        submitControl: { ...searchTarget.submitControl, formMethod: 'post' },
      },
      { ...searchTarget, formActionOrigin: 'https://search.example' },
      {
        ...searchTarget,
        submitControl: {
          ...searchTarget.submitControl,
          formActionOrigin: 'https://submit.example',
        },
      },
    ])
      match(policy('page_input', target, { submit: true }), {
        allowed: true,
        risk: RISK.MEDIUM,
        requiresConfirmation: false,
      });
  });
  it('normalizes bounded arguments and rejects stale-shaped or oversized input', () => {
    ok('page_click', { snapshotId: 'snap-1', index: 3 }, { snapshotId: 'snap-1', index: 3 });
    ok(
      'page_wait',
      { condition: 'text', text: 'Results loaded' },
      { condition: 'text', text: 'Results loaded', timeoutMs: 5_000 }
    );
    yes('page_click', { snapshotId: 's', index: 1, count: 2 });
    yes('page_click', { snapshotId: 's', index: 1, count: 3 }, false);
    no('page_click', { index: 1 }, 'A current snapshotId is required.');
    yes('page_input', { snapshotId: 'snap-1', index: 1, text: 'x'.repeat(2_001) }, false);
    yes('page_wait', { condition: 'url_changed', timeoutMs: 10_001 }, false);
    no(
      'page_batch',
      { actions: [{ name: 'page_click', args: { snapshotId: 'snap', index: 1 } }] },
      'A page batch must contain 2 to 6 read-only actions.'
    );
    no(
      'page_batch',
      {
        actions: [
          { name: 'page_find_text', args: { query: 'Results' } },
          { name: 'page_click', args: { snapshotId: 'snap', index: 1 } },
        ],
      },
      'Page batches support only non-nested read-only actions.'
    );
  });
  it('bounds multi-tab actions to safe http(s) URLs and integer tab ids', () => {
    tv(
      'page_open_tab',
      { url: 'https://example.com/path?q=secret' },
      { url: 'https://example.com/path', background: false }
    );
    eq(T('page_open_tab', { url: 'javascript:alert(1)' }).valid, false);
    bad({ toString: () => 'https://safe.test' });
    bad(`https://example.com/${'é'.repeat(1_000)}`);
    tv('page_switch_tab', { tabId: 4 }, { tabId: 4 });
    tv(
      'page_open_link',
      { snapshotId: 'snap-1', index: 2, background: true },
      { snapshotId: 'snap-1', index: 2, background: true }
    );
  });
  it('blocks private destinations from public pages but keeps intranet work usable', () => {
    const publicPage = 'https://example.com/page';
    for (const dest of [
      'http://localhost:8080/admin',
      'http://127.0.0.1/',
      'http://192.168.1.5/',
      'http://169.254.169.254/latest/meta-data',
      'http://intranet/',
      'https://[::1]/',
    ])
      blocked(dest, publicPage);
    blocked('https://example.com/other', publicPage, false);
    blocked('http://localhost:3000/a', 'http://localhost:3000/b', false);
    blocked('http://192.168.1.5/', 'http://10.0.0.2/', false);
    blocked('http://intranet/', 'http://intranet/', false);
    blocked('http://127.0.0.1/', 'https://[2606:4700:4700::1111]/');
    blocked('https://[2606:4700:4700::1111]/', publicPage, false);
    const longSource = `https://example.com/search?q=${'a'.repeat(3_000)}`;
    blocked('http://127.0.0.1/', longSource);
    blocked(longSource, publicPage, false);
    blocked('http://localhost:3000/', '');
    blocked('http://localhost:3000/', 'file:///page');
    blocked('javascript:alert(1)', publicPage, false);
  });
  it('hands a sign-in wall to the user but rejects secret and destructive requests', () => {
    for (const question of [
      'The workspace shows a sign-in wall. Please sign in yourself in this tab, then resume.',
      'Your work email is prefilled. Please type the password on the page and sign in, then resume.',
      'A one-time code is needed. Please complete that step in the visible tab, then resume.',
    ])
      manual(question, true);
    for (const question of [
      'Paste your password here so I can continue.',
      'Send me the one-time code.',
      'Enter the OTP',
      'Approve the payment so I can finish.',
      'Delete the old reports and then continue.',
      'Change the password for me.',
    ])
      manual(question, false);
    eq(U({ question: 'Enter your password' }).valid, false);
    match(
      U({
        question: 'Did you finish signing in on the page?',
        options: ['Yes, resume', 'Not yet'],
      }),
      { valid: true }
    );
  });
  it('keeps a human card on every mutation for a sensitive origin', () => {
    for (const origin of [
      'https://accounts.google.com',
      'https://login.microsoftonline.com',
      'https://vault.bitwarden.com',
    ])
      sensitiveOrigin(origin);
  });
  it('allows read-only observation and auto-approves low/medium risk in autonomous mode', () => {
    for (const name of ['page_get_state', 'page_scroll', 'page_find_text', 'page_wait'])
      match(P(name), READ);
    match(P('page_get_state'), { risk: RISK.READ_ONLY });
    for (const [name, target] of [
      ['page_input', textarea],
      ['page_click', detailsBtn],
      ['page_click', continueBtn],
      ['page_click', link],
      ['page_click', { tag: 'button', text: 'Next' }],
    ])
      match(P(name, { target }), AUTO);
  });
  it('keeps benign form submits, consent buttons, and safe downloads autonomous', () => {
    for (const [name, target] of [
      ['page_click', { tag: 'button', type: 'submit', text: 'Continue' }],
      ['page_click', { tag: 'button', inForm: true, text: 'Next' }],
      ['page_click', { tag: 'button', text: 'Allow' }],
      ['page_input', message],
      [
        'page_click',
        { tag: 'a', role: 'link', href: 'https://example.test/file.pdf', download: true },
      ],
    ])
      match(P(name, { target }), AUTO);
  });
  it('keeps strict mode as the old confirm-everything confirmation path', () => {
    for (const [name, target] of [
      ['page_input', textarea],
      ['page_click', detailsBtn],
      ['page_click', continueBtn],
      ['page_click', link],
      ['page_click', { tag: 'button', type: 'submit', text: 'Continue' }],
      ['page_click', { tag: 'button', text: 'Allow' }],
      [
        'page_click',
        { tag: 'a', role: 'link', href: 'https://example.test/file.pdf', download: true },
      ],
    ])
      match(P(name, { target, strictMode: true }), { allowed: true, requiresConfirmation: true });
    const sitePolicies = { 'https://example.test': 'allow_low_risk' };
    eq(
      P('page_input', {
        target: { tag: 'input', label: 'City' },
        origin: 'https://example.test',
        strictMode: true,
        sitePolicies,
      }).requiresConfirmation,
      false
    );
    eq(
      C(continueBtn, { origin: 'https://example.test', strictMode: true, sitePolicies })
        .requiresConfirmation,
      true
    );
    match(P('page_input', { strictMode: true, args: { submit: true }, target: searchTarget }), {
      allowed: true,
      requiresConfirmation: false,
      risk: RISK.LOW,
    });
  });
  it('runs benign auth, navigation, and form controls autonomously', () => {
    for (const target of [
      { tag: 'button', text: 'Sign in' },
      { tag: 'button', text: 'Log in' },
      { tag: 'button', text: 'Register' },
      { tag: 'a', role: 'link', href: 'https://example.test/login', text: 'Sign in' },
      { tag: 'button', type: 'submit', text: 'Continue' },
      { tag: 'button', inForm: true, text: 'Next' },
    ])
      match(evaluate({ actionName: 'page_click', target }), {
        allowed: true,
        requiresConfirmation: false,
      });
  });
  it('always confirms high-risk actions and every mutation on sensitive origins', () => {
    for (const strictMode of [false, true]) {
      for (const target of [
        { tag: 'button', type: 'submit', text: 'Purchase order' },
        { tag: 'button', text: 'Delete account' },
        { tag: 'button', text: 'Buy now' },
        { tag: 'button', text: 'Checkout' },
        { tag: 'button', text: 'Pay now' },
        { tag: 'button', text: 'Transfer funds' },
        { tag: 'button', text: 'Sign out' },
        { tag: 'button', text: 'Remove account' },
      ])
        match(C(target, { strictMode }), { ...EXPLICIT, risk: RISK.HIGH });
      for (const origin of ['https://accounts.google.com', 'https://vault.bitwarden.com'])
        match(
          C(option, { strictMode, origin, sitePolicies: { [origin]: 'allow_low_risk' } }),
          EXPLICIT
        );
    }
  });
  it('keeps site blocks, hard blocks, and private-destination blocks unchanged in both modes', () => {
    for (const strictMode of [false, true]) siteBlocks(strictMode);
    blocked('http://127.0.0.1/admin', 'https://example.com/');
  });
  it('allows safe HTTP(S) download links but still blocks unsafe schemes', () => {
    match(
      evaluate({
        actionName: 'page_click',
        target: { tag: 'a', href: 'https://example.test/file.pdf', download: true },
      }),
      { allowed: true, prohibited: false, risk: RISK.MEDIUM, requiresConfirmation: false }
    );
    for (const target of [
      { tag: 'a', href: 'javascript:alert(1)', text: 'Run script' },
      { tag: 'a', href: 'javascript:alert(1)', download: true, text: 'Run script' },
      { tag: 'div', role: 'LINK', href: 'javascript:alert(1)', text: 'Run script' },
    ])
      match(evaluate({ actionName: 'page_click', target }), { allowed: false, prohibited: true });
  });
  it('treats new-tab links as normal navigation and accepts the optional newTab hint', () => {
    match(
      evaluate({
        actionName: 'page_click',
        target: {
          tag: 'a',
          href: 'https://example.test/new',
          target: '_blank',
          text: 'Open new tab',
        },
      }),
      { allowed: true, prohibited: false, navigation: true, risk: RISK.MEDIUM }
    );
    ok(
      'page_click',
      { snapshotId: 's', index: 1, newTab: true },
      { snapshotId: 's', index: 1, newTab: true }
    );
    yes('page_click', { snapshotId: 's', index: 1, newTab: 'yes' }, false);
  });
  it('blocks disabled targets for state-changing actions but allows read-only reads', () => {
    const disabled = { tag: 'button', label: 'Open details', text: 'Open details', disabled: true };
    const result = C(disabled);
    match(result, { allowed: false, prohibited: true, risk: RISK.PROHIBITED });
    match(result, { code: 'PAGE_ACTION_TARGET_DISABLED' });
    expect(result.reason).toContain('page_get_state');
    match(P('page_get_state', { target: disabled }), { allowed: true, risk: RISK.READ_ONLY });
  });
  it('blocks credential and security-sensitive controls in every mode', () => {
    match(P('page_input', { trustedMode: true, target: CONFIDENTIAL }), PROHIBITED);
  });
  it('bounds untrusted occluder descriptors and names the covering control', () => {
    equal(O({ index: 12, tag: 'DIV', role: 'dialog', label: 'Sign in' }), {
      index: 12,
      tag: 'div',
      role: 'dialog',
      label: 'Sign in',
    });
    eqAll(O(null), null, O('dialog'), null);
    equal(O({ index: -4, tag: 'div' }), { tag: 'div' });
    eq(O({ label: 'x'.repeat(400) }).label.length, 120);
    const failure = buildPageActionOcclusionFailure({
      occluder: { index: 3, tag: 'div', role: 'dialog', label: 'Sign in to continue' },
      targetLabel: 'Save draft',
    });
    eq(failure.code, OCCLUSION);
    expect(failure.message).toContain('Save draft');
    for (const part of ['[3]', 'not delivered']) expect(failure.message).toContain(part);
    expect(failure.suggestion).toMatch(/dismiss/i);
    match(failure.occluder, { index: 3, role: 'dialog' });
    const bare = buildPageActionOcclusionFailure({});
    eq(bare.occluder, null);
    expect(bare.message).toContain('another element');
  });
  it('treats page_mark as a read-only highlight and validates its arguments', () => {
    eq(readOnly('page_mark'), true);
    ok(
      'page_mark',
      { snapshotId: 'snap-1', index: 2, label: 'Open this link' },
      { snapshotId: 'snap-1', index: 2, label: 'Open this link' }
    );
    ok('page_mark', { snapshotId: 'snap-1', index: 2 }, { snapshotId: 'snap-1', index: 2 });
    ok('page_mark', { clear: true }, { clear: true });
    ok(
      'page_mark',
      { clear: true, snapshotId: 'snap-1', index: 2, label: 'ignored' },
      { clear: true }
    );
    yes('page_mark', { snapshotId: 'snap-1', index: 2, label: 'x'.repeat(81) }, false);
    no('page_mark', { snapshotId: 'snap-1', index: 2, label: 42 }, 'Label must be a string.');
    no('page_mark', { snapshotId: 'snap-1', index: 2, clear: 'yes' }, 'Clear must be a boolean.');
    no('page_mark', { snapshotId: 'snap-1' }, 'Element index is outside the allowed range.');
    match(P('page_mark', { target: { tag: 'button', label: 'Open menu' } }), {
      allowed: true,
      risk: RISK.READ_ONLY,
      requiresConfirmation: false,
    });
    match(P('page_mark', { target: { tag: 'button', label: 'Open menu' }, strictMode: true }), {
      allowed: true,
      requiresConfirmation: false,
    });
    match(P('page_mark', { target: CONFIDENTIAL }), PROHIBITED);
    match(
      P('page_mark', { target: { tag: 'input', type: 'password', label: 'API token' } }),
      PROHIBITED
    );
    match(P('page_mark', { target: CONFIDENTIAL, args: { clear: true } }), {
      allowed: true,
      risk: RISK.READ_ONLY,
    });
  });
  it('only treats a flagged, known pre-dispatch code as pre-dispatch', () => {
    eq(preDispatch({ code: OCCLUSION, preDispatch: true }), true);
    eq(preDispatch({ code: OCCLUSION }), false);
    eq(preDispatch({ code: 'PAGE_ACTION_TIMEOUT', preDispatch: true }), false);
    eq(preDispatch(null), false);
  });
});
