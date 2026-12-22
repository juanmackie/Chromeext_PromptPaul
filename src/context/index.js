/**
 * @fileoverview Recent work / ambient context capability.
 *
 * Keeps a bounded, local-only record of the user's recently visited pages
 * (sanitized URL, title, host, timestamp) and exposes it to the model through
 * the read-only `recent_work` tool. Page text, query strings, fragments,
 * credentials, sensitive/private pages, and incognito tabs are excluded.
 *
 * @module context
 */

export * from './RecentWork.js';
export * from './RecentWorkStore.js';
export * from './RecentWorkTool.js';
