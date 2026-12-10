/**
 * @fileoverview Browser URL restriction guards for tab content access.
 * @module permissionGuards.test
 */

import { describe, expect, it } from 'vitest';
import {
  getCurrentPageSupport,
  isRestrictedBrowserUrl,
  toOriginPermissionPattern,
} from '../src/utils/permissionGuards.js';

describe('isRestrictedBrowserUrl', () => {
  it('blocks browser-internal, extension, and file URLs', () => {
    expect(isRestrictedBrowserUrl('chrome://extensions/')).toBe(true);
    expect(isRestrictedBrowserUrl('about:blank')).toBe(true);
    expect(isRestrictedBrowserUrl('chrome-extension://abcdefgh/popup.html')).toBe(true);
    expect(isRestrictedBrowserUrl('file:///tmp/page.html')).toBe(true);
  });

  it('treats invalid URLs as restricted', () => {
    expect(isRestrictedBrowserUrl('not a url')).toBe(true);
    expect(isRestrictedBrowserUrl('')).toBe(true);
  });

  it('blocks extension gallery and Web Store URLs', () => {
    expect(isRestrictedBrowserUrl('https://chromewebstore.google.com/detail/example')).toBe(true);
    expect(isRestrictedBrowserUrl('https://chrome.google.com/webstore/category/extensions')).toBe(
      true
    );
  });

  it('allows ordinary web URLs', () => {
    expect(isRestrictedBrowserUrl('https://example.com/page')).toBe(false);
    expect(isRestrictedBrowserUrl('http://example.com/page')).toBe(false);
    expect(isRestrictedBrowserUrl('https://chrome.google.com/')).toBe(false);
  });
});

describe('toOriginPermissionPattern', () => {
  it('builds origin patterns for http(s) URLs', () => {
    expect(toOriginPermissionPattern('https://example.com/page?q=1')).toBe('https://example.com/*');
    expect(toOriginPermissionPattern('http://example.com/page')).toBe('http://example.com/*');
  });

  it('keeps an explicit port in the pattern', () => {
    expect(toOriginPermissionPattern('https://example.com:8443/page')).toBe(
      'https://example.com:8443/*'
    );
  });

  it('returns null for non-http(s) and restricted URLs', () => {
    expect(toOriginPermissionPattern('ftp://example.com/file')).toBeNull();
    expect(toOriginPermissionPattern('chrome://extensions/')).toBeNull();
    expect(
      toOriginPermissionPattern('https://chromewebstore.google.com/detail/example')
    ).toBeNull();
    expect(toOriginPermissionPattern('not a url')).toBeNull();
  });
});

describe('getCurrentPageSupport', () => {
  it('reports unavailable when there is no current page URL', () => {
    expect(getCurrentPageSupport(undefined)).toEqual({
      available: false,
      blockedReason: 'No active browser page is available right now.',
    });
    expect(getCurrentPageSupport('')).toEqual({
      available: false,
      blockedReason: 'No active browser page is available right now.',
    });
  });

  it('reports a blocked reason for restricted pages', () => {
    expect(getCurrentPageSupport('chrome://extensions/')).toEqual({
      available: false,
      blockedReason:
        'This page is restricted by the browser, so Prompt Paul cannot read or modify it.',
    });
    expect(getCurrentPageSupport('https://chromewebstore.google.com/detail/example')).toEqual({
      available: false,
      blockedReason:
        'This page is restricted by the browser, so Prompt Paul cannot read or modify it.',
    });
  });

  it('reports ordinary pages as available', () => {
    expect(getCurrentPageSupport('https://example.com/page')).toEqual({
      available: true,
      blockedReason: '',
    });
  });
});
