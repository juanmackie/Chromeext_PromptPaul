/**
 * @fileoverview Entry point of the sandboxed code page.
 *
 * The page is declared in the manifest's `sandbox.pages`, so Chrome loads it
 * with an opaque origin, no extension APIs, and a CSP that permits `new
 * Function` but no network or nested content. Its only job is to run the
 * program its parent sends and post the bounded result back.
 *
 * @module sandboxPage
 */

import { startSandboxRuntime } from './src/sandbox/index.js';

startSandboxRuntime();
