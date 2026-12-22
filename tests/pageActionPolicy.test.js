/**
 * @fileoverview Page-action policy contract: risk classification, sensitive
 * controls, bounded argument validation, and trusted-mode boundaries.
 * @module pageActionPolicyTest
 */
import { describe, expect, it } from 'vitest';
import {
  PAGE_ACTION_OCCLUSION_CODE,
  PAGE_ACTION_RISKS,
  buildPageActionOcclusionFailure,
  evaluatePageActionPolicy,
  isPageActionPreDispatchFailure,
  normalizePageActionArgs,
  normalizePageActionOccluder,
  normalizePageManualInterventionArgs,
  normalizePageTabActionArgs,
  isPrivateDestinationBlocked,
  normalizePageUserInputArgs,
  requestsHighRiskUserAction,
} from '../src/utils/pageActionPolicy.js';

describe('pageActionPolicy', () => {
  it('classifies submit-shaped input as high risk and blocks sensitive targets', () => {
    expect(normalizePageActionArgs('page_keypress', { key: 'Enter' })).toMatchObject({
      valid: true,
      value: { key: 'Enter' },
    });
    expect(normalizePageActionArgs('page_keypress', { key: 'Control+L' }).valid).toBe(false);
    expect(normalizePageActionArgs('page_keypress', { key: 'Escape', index: 2 }).valid).toBe(false);
    const target = {
      tag: 'input',
      label: 'Message',
      submitControl: { tag: 'button', label: 'Send' },
    };
    // Typing Enter or submitting reaches the form's submit control, so trusted
    // mode must not relax it.
    expect(
      evaluatePageActionPolicy({
        actionName: 'page_keypress',
        target,
        args: { key: 'Enter' },
        trustedMode: true,
      })
    ).toMatchObject({ risk: 'high', requiresConfirmation: true });
    expect(
      evaluatePageActionPolicy({
        actionName: 'page_input',
        target,
        args: { submit: true },
        trustedMode: true,
      })
    ).toMatchObject({ risk: 'high', requiresConfirmation: true });
    expect(
      evaluatePageActionPolicy({
        actionName: 'page_keypress',
        target,
        args: { key: 'Escape' },
        trustedMode: true,
      })
    ).toMatchObject({ risk: 'low', requiresConfirmation: false });
    expect(
      evaluatePageActionPolicy({
        actionName: 'page_keypress',
        target: { ...target, sensitive: true },
        args: { key: 'Enter' },
      })
    ).toMatchObject({ allowed: false });
  });

  it('allows same-origin search GET submissions without weakening write-form confirmation', () => {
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
    for (const [actionName, args] of [
      ['page_input', { submit: true }],
      ['page_keypress', { key: 'Enter' }],
    ]) {
      expect(evaluatePageActionPolicy({ actionName, target: searchTarget, args })).toMatchObject({
        risk: 'low',
        requiresConfirmation: false,
        allowed: true,
      });
    }
    // A POST form, a cross-origin action, or a POST submit control is a write.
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
    ]) {
      expect(
        evaluatePageActionPolicy({ actionName: 'page_input', target, args: { submit: true } })
      ).toMatchObject({ risk: 'high', requiresConfirmation: true });
    }
  });

  it('normalizes bounded arguments and rejects stale-shaped or oversized input', () => {
    expect(normalizePageActionArgs('page_click', { snapshotId: 'snap-1', index: 3 })).toEqual({
      valid: true,
      value: { snapshotId: 'snap-1', index: 3 },
    });
    expect(
      normalizePageActionArgs('page_wait', { condition: 'text', text: 'Results loaded' })
    ).toEqual({
      valid: true,
      value: { condition: 'text', text: 'Results loaded', timeoutMs: 5_000 },
    });
    // Double-click is capped at two, and every mutation needs a fresh snapshot.
    expect(
      normalizePageActionArgs('page_click', { snapshotId: 's', index: 1, count: 2 }).valid
    ).toBe(true);
    expect(
      normalizePageActionArgs('page_click', { snapshotId: 's', index: 1, count: 3 }).valid
    ).toBe(false);
    expect(normalizePageActionArgs('page_click', { index: 1 })).toEqual({
      valid: false,
      error: 'A current snapshotId is required.',
    });
    expect(
      normalizePageActionArgs('page_input', {
        snapshotId: 'snap-1',
        index: 1,
        text: 'x'.repeat(2_001),
      }).valid
    ).toBe(false);
    expect(
      normalizePageActionArgs('page_wait', { condition: 'url_changed', timeoutMs: 10_001 }).valid
    ).toBe(false);
    // Batches stay read-only, non-nested, and bounded.
    expect(
      normalizePageActionArgs('page_batch', {
        actions: [{ name: 'page_click', args: { snapshotId: 'snap', index: 1 } }],
      })
    ).toEqual({ valid: false, error: 'A page batch must contain 2 to 6 read-only actions.' });
    expect(
      normalizePageActionArgs('page_batch', {
        actions: [
          { name: 'page_find_text', args: { query: 'Results' } },
          { name: 'page_click', args: { snapshotId: 'snap', index: 1 } },
        ],
      })
    ).toEqual({ valid: false, error: 'Page batches support only non-nested read-only actions.' });
  });

  it('bounds multi-tab actions to safe http(s) URLs and integer tab ids', () => {
    // Query and fragment data is dropped rather than carried into a new tab.
    expect(
      normalizePageTabActionArgs('page_open_tab', { url: 'https://example.com/path?q=secret' })
    ).toEqual({
      valid: true,
      value: { url: 'https://example.com/path', background: false },
    });
    expect(normalizePageTabActionArgs('page_open_tab', { url: 'javascript:alert(1)' }).valid).toBe(
      false
    );
    expect(
      normalizePageTabActionArgs('page_open_tab', { url: { toString: () => 'https://safe.test' } })
    ).toMatchObject({ valid: false });
    expect(
      normalizePageTabActionArgs('page_open_tab', {
        url: `https://example.com/${'é'.repeat(1_000)}`,
      })
    ).toMatchObject({ valid: false });
    expect(normalizePageTabActionArgs('page_switch_tab', { tabId: 4 })).toEqual({
      valid: true,
      value: { tabId: 4 },
    });
    expect(
      normalizePageTabActionArgs('page_open_link', {
        snapshotId: 'snap-1',
        index: 2,
        background: true,
      })
    ).toEqual({ valid: true, value: { snapshotId: 'snap-1', index: 2, background: true } });
  });

  it('blocks private destinations from public pages but keeps intranet work usable', () => {
    const publicPage = 'https://example.com/page';
    for (const destination of [
      'http://localhost:8080/admin',
      'http://127.0.0.1/',
      'http://192.168.1.5/',
      'http://169.254.169.254/latest/meta-data',
      'http://intranet/',
      'https://[::1]/',
    ]) {
      expect(isPrivateDestinationBlocked(destination, publicPage)).toBe(true);
    }

    expect(isPrivateDestinationBlocked('https://example.com/other', publicPage)).toBe(false);
    // An intranet or local page keeps reaching its own network.
    expect(isPrivateDestinationBlocked('http://localhost:3000/a', 'http://localhost:3000/b')).toBe(
      false
    );
    expect(isPrivateDestinationBlocked('http://192.168.1.5/', 'http://10.0.0.2/')).toBe(false);
    expect(isPrivateDestinationBlocked('http://intranet/', 'http://intranet/')).toBe(false);
    // Public IPv6 stays public; a long public URL is not misclassified as private.
    expect(
      isPrivateDestinationBlocked('http://127.0.0.1/', 'https://[2606:4700:4700::1111]/')
    ).toBe(true);
    expect(isPrivateDestinationBlocked('https://[2606:4700:4700::1111]/', publicPage)).toBe(false);
    const longPublicSource = `https://example.com/search?q=${'a'.repeat(3_000)}`;
    expect(isPrivateDestinationBlocked('http://127.0.0.1/', longPublicSource)).toBe(true);
    expect(isPrivateDestinationBlocked(longPublicSource, publicPage)).toBe(false);
    // An unknown or non-HTTP(S) source fails closed; non-http(s) destinations are caller errors.
    expect(isPrivateDestinationBlocked('http://localhost:3000/', '')).toBe(true);
    expect(isPrivateDestinationBlocked('http://localhost:3000/', 'file:///page')).toBe(true);
    expect(isPrivateDestinationBlocked('javascript:alert(1)', publicPage)).toBe(false);
  });

  it('hands a sign-in wall to the user but rejects secret and destructive requests', () => {
    for (const question of [
      'The workspace shows a sign-in wall. Please sign in yourself in this tab, then resume.',
      'Your work email is prefilled. Please type the password on the page and sign in, then resume.',
      'A one-time code is needed. Please complete that step in the visible tab, then resume.',
    ]) {
      expect(requestsHighRiskUserAction(question)).toBe(false);
      expect(normalizePageManualInterventionArgs({ question }).valid).toBe(true);
    }
    for (const question of [
      'Paste your password here so I can continue.',
      'Send me the one-time code.',
      'Enter the OTP',
      'Approve the payment so I can finish.',
      'Delete the old reports and then continue.',
      'Change the password for me.',
    ]) {
      expect(requestsHighRiskUserAction(question)).toBe(true);
      expect(normalizePageManualInterventionArgs({ question }).valid).toBe(false);
    }
    expect(normalizePageUserInputArgs({ question: 'Enter your password' }).valid).toBe(false);
    expect(
      normalizePageUserInputArgs({
        question: 'Did you finish signing in on the page?',
        options: ['Yes, resume', 'Not yet'],
      })
    ).toMatchObject({ valid: true });
  });

  it('keeps a human card on every mutation for a sensitive origin', () => {
    // Credential surfaces never inherit the reversible default, even with an
    // allow-low-risk site policy or trusted mode.
    for (const origin of [
      'https://accounts.google.com',
      'https://login.microsoftonline.com',
      'https://vault.bitwarden.com',
    ]) {
      expect(
        evaluatePageActionPolicy({
          actionName: 'page_click',
          target: { tag: 'div', role: 'option', label: 'Japan' },
          origin,
          sitePolicies: { [origin]: 'allow_low_risk' },
        })
      ).toMatchObject({ allowed: true, requiresConfirmation: true });
      expect(
        evaluatePageActionPolicy({
          actionName: 'page_click',
          target: { tag: 'button', role: 'menuitem', label: 'Analytics' },
          origin,
          trustedMode: true,
        })
      ).toMatchObject({ allowed: true, requiresConfirmation: true });
      // Read-only inspection there stays unrestricted.
      expect(
        evaluatePageActionPolicy({
          actionName: 'page_get_state',
          origin,
          sitePolicies: { [origin]: 'allow_low_risk' },
        })
      ).toMatchObject({ allowed: true, requiresConfirmation: false });
    }
  });

  it('allows read-only observation and auto-approves low/medium risk in autonomous mode', () => {
    for (const actionName of ['page_get_state', 'page_scroll', 'page_find_text', 'page_wait']) {
      expect(evaluatePageActionPolicy({ actionName })).toMatchObject({
        allowed: true,
        requiresConfirmation: false,
      });
    }
    expect(evaluatePageActionPolicy({ actionName: 'page_get_state' })).toMatchObject({
      risk: PAGE_ACTION_RISKS.READ_ONLY,
    });
    // Default autonomous mode: ordinary fields, medium controls, and public
    // link/tab navigation need no per-action card on non-sensitive origins.
    for (const [actionName, target] of [
      ['page_input', { tag: 'textarea', label: 'Search', text: 'Search' }],
      ['page_click', { tag: 'button', text: 'Open details' }],
      ['page_click', { tag: 'button', text: 'Continue' }],
      [
        'page_click',
        { tag: 'a', role: 'link', text: 'Open', href: 'https://external.example/docs' },
      ],
      ['page_click', { tag: 'button', text: 'Next' }],
    ]) {
      expect(evaluatePageActionPolicy({ actionName, target })).toMatchObject({
        allowed: true,
        requiresConfirmation: false,
        requiresExplicitConfirmation: false,
      });
    }
  });

  it('keeps strict mode as the old confirm-everything confirmation path', () => {
    for (const [actionName, target] of [
      ['page_input', { tag: 'textarea', label: 'Search', text: 'Search' }],
      ['page_click', { tag: 'button', text: 'Open details' }],
      ['page_click', { tag: 'button', text: 'Continue' }],
      [
        'page_click',
        { tag: 'a', role: 'link', text: 'Open', href: 'https://external.example/docs' },
      ],
    ]) {
      expect(evaluatePageActionPolicy({ actionName, target, strictMode: true })).toMatchObject({
        allowed: true,
        requiresConfirmation: true,
      });
    }
    // Persistent site trust keeps its low/medium non-navigation allowance in
    // strict mode; high-risk and sensitive-origin rules still win.
    expect(
      evaluatePageActionPolicy({
        actionName: 'page_input',
        target: { tag: 'input', label: 'City' },
        origin: 'https://example.test',
        strictMode: true,
        sitePolicies: { 'https://example.test': 'allow_low_risk' },
      }).requiresConfirmation
    ).toBe(false);
    expect(
      evaluatePageActionPolicy({
        actionName: 'page_click',
        target: { tag: 'button', text: 'Continue' },
        origin: 'https://example.test',
        strictMode: true,
        sitePolicies: { 'https://example.test': 'allow_low_risk' },
      }).requiresConfirmation
    ).toBe(true);
    // Same-origin search GETs stay confirmation-free, as in the old default.
    expect(
      evaluatePageActionPolicy({
        actionName: 'page_input',
        strictMode: true,
        args: { submit: true },
        target: {
          tag: 'textarea',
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
        },
      })
    ).toMatchObject({ allowed: true, requiresConfirmation: false, risk: PAGE_ACTION_RISKS.LOW });
  });

  it('confirms auth controls and neutral form submits in autonomous mode', () => {
    for (const target of [
      { tag: 'button', text: 'Sign in' },
      { tag: 'button', text: 'Log in' },
      { tag: 'button', text: 'Register' },
      { tag: 'a', role: 'link', href: 'https://example.test/login', text: 'Sign in' },
      { tag: 'button', type: 'submit', text: 'Continue' },
      { tag: 'button', inForm: true, text: 'Next' },
    ]) {
      expect(evaluatePageActionPolicy({ actionName: 'page_click', target })).toMatchObject({
        allowed: true,
        risk: PAGE_ACTION_RISKS.HIGH,
        requiresConfirmation: true,
        requiresExplicitConfirmation: true,
      });
    }
  });

  it('always confirms high-risk actions and every mutation on sensitive origins', () => {
    for (const strictMode of [false, true]) {
      expect(
        evaluatePageActionPolicy({
          actionName: 'page_click',
          strictMode,
          target: { tag: 'button', type: 'submit', text: 'Submit order' },
        })
      ).toMatchObject({
        allowed: true,
        requiresConfirmation: true,
        requiresExplicitConfirmation: true,
        risk: PAGE_ACTION_RISKS.HIGH,
      });
      for (const origin of ['https://accounts.google.com', 'https://vault.bitwarden.com']) {
        expect(
          evaluatePageActionPolicy({
            actionName: 'page_click',
            strictMode,
            origin,
            target: { tag: 'div', role: 'option', label: 'Japan' },
            sitePolicies: { [origin]: 'allow_low_risk' },
          })
        ).toMatchObject({
          allowed: true,
          requiresConfirmation: true,
          requiresExplicitConfirmation: true,
        });
      }
    }
  });

  it('keeps site blocks, hard blocks, and private-destination blocks unchanged in both modes', () => {
    for (const strictMode of [false, true]) {
      expect(
        evaluatePageActionPolicy({
          actionName: 'page_get_state',
          strictMode,
          origin: 'https://blocked.test',
          sitePolicies: { 'https://blocked.test': 'block' },
        })
      ).toMatchObject({ allowed: false, code: 'PAGE_ACTION_SITE_BLOCKED' });
      expect(
        evaluatePageActionPolicy({
          actionName: 'page_click',
          strictMode,
          target: { tag: 'button', label: 'Delete account', text: 'Delete account' },
        })
      ).toMatchObject({ allowed: true, requiresConfirmation: true, risk: PAGE_ACTION_RISKS.HIGH });
      expect(
        evaluatePageActionPolicy({
          actionName: 'page_input',
          strictMode,
          target: { tag: 'input', type: 'password', name: 'password', sensitive: true },
        })
      ).toMatchObject({ allowed: false, prohibited: true, risk: PAGE_ACTION_RISKS.PROHIBITED });
    }
    expect(isPrivateDestinationBlocked('http://127.0.0.1/admin', 'https://example.com/')).toBe(
      true
    );
  });

  it('blocks unsafe and download links from page_click', () => {
    for (const target of [
      { tag: 'a', href: 'javascript:alert(1)', text: 'Run script' },
      { tag: 'a', href: 'https://example.test/file.pdf', download: true },
    ]) {
      expect(evaluatePageActionPolicy({ actionName: 'page_click', target })).toMatchObject({
        allowed: false,
        prohibited: true,
      });
    }
  });

  it('treats new-tab links as normal navigation and accepts the optional newTab hint', () => {
    expect(
      evaluatePageActionPolicy({
        actionName: 'page_click',
        target: {
          tag: 'a',
          href: 'https://example.test/new',
          target: '_blank',
          text: 'Open new tab',
        },
      })
    ).toMatchObject({
      allowed: true,
      prohibited: false,
      navigation: true,
      risk: PAGE_ACTION_RISKS.MEDIUM,
    });
    expect(
      normalizePageActionArgs('page_click', { snapshotId: 's', index: 1, newTab: true })
    ).toEqual({
      valid: true,
      value: { snapshotId: 's', index: 1, newTab: true },
    });
    expect(
      normalizePageActionArgs('page_click', { snapshotId: 's', index: 1, newTab: 'yes' }).valid
    ).toBe(false);
  });

  it('blocks disabled targets for state-changing actions but allows read-only reads', () => {
    const disabledTarget = {
      tag: 'button',
      label: 'Open details',
      text: 'Open details',
      disabled: true,
    };
    const clickResult = evaluatePageActionPolicy({
      actionName: 'page_click',
      target: disabledTarget,
    });
    expect(clickResult).toMatchObject({
      allowed: false,
      prohibited: true,
      risk: PAGE_ACTION_RISKS.PROHIBITED,
      code: 'PAGE_ACTION_TARGET_DISABLED',
    });
    expect(clickResult.reason).toContain('page_get_state');
    expect(
      evaluatePageActionPolicy({ actionName: 'page_get_state', target: disabledTarget })
    ).toMatchObject({ allowed: true, risk: PAGE_ACTION_RISKS.READ_ONLY });
  });

  it('blocks credential and security-sensitive controls in every mode', () => {
    expect(
      evaluatePageActionPolicy({
        actionName: 'page_input',
        trustedMode: true,
        target: { tag: 'input', type: 'password', name: 'password', sensitive: true },
      })
    ).toMatchObject({
      allowed: false,
      prohibited: true,
      risk: PAGE_ACTION_RISKS.PROHIBITED,
    });
  });

  it('bounds untrusted occluder descriptors and names the covering control', () => {
    expect(
      normalizePageActionOccluder({ index: 12, tag: 'DIV', role: 'dialog', label: 'Sign in' })
    ).toEqual({ index: 12, tag: 'div', role: 'dialog', label: 'Sign in' });
    expect(normalizePageActionOccluder(null)).toBeNull();
    expect(normalizePageActionOccluder('dialog')).toBeNull();
    // Negative and non-integer indices are dropped rather than echoed back.
    expect(normalizePageActionOccluder({ index: -4, tag: 'div' })).toEqual({ tag: 'div' });
    expect(normalizePageActionOccluder({ label: 'x'.repeat(400) }).label.length).toBe(120);

    const failure = buildPageActionOcclusionFailure({
      occluder: { index: 3, tag: 'div', role: 'dialog', label: 'Sign in to continue' },
      targetLabel: 'Save draft',
    });
    expect(failure.code).toBe(PAGE_ACTION_OCCLUSION_CODE);
    expect(failure.message).toContain('Save draft');
    expect(failure.message).toContain('[3]');
    expect(failure.message).toContain('not delivered');
    // Waiting alone cannot clear a cover, so the suggestion names the fix.
    expect(failure.suggestion).toMatch(/dismiss/i);
    expect(failure.occluder).toMatchObject({ index: 3, role: 'dialog' });

    // A missing descriptor still yields an actionable failure, never a throw.
    const bare = buildPageActionOcclusionFailure({});
    expect(bare.occluder).toBeNull();
    expect(bare.message).toContain('another element');
  });

  it('only treats a flagged, known pre-dispatch code as pre-dispatch', () => {
    expect(
      isPageActionPreDispatchFailure({ code: PAGE_ACTION_OCCLUSION_CODE, preDispatch: true })
    ).toBe(true);
    // A lost flag or an unknown code keeps the conservative existing accounting.
    expect(isPageActionPreDispatchFailure({ code: PAGE_ACTION_OCCLUSION_CODE })).toBe(false);
    expect(isPageActionPreDispatchFailure({ code: 'PAGE_ACTION_TIMEOUT', preDispatch: true })).toBe(
      false
    );
    expect(isPageActionPreDispatchFailure(null)).toBe(false);
  });
});
