import fs from 'node:fs';
import vm from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { compileActProcedure, validateActProcedure } from '../src/act/index.js';
import { startProcedureCapture, stopProcedureCapture } from '../src/background/pageAction.js';
import { handlePageActionMessage } from '../src/background/runMessages.js';

const CONTENT_SCRIPT_PATH = new URL('../content_script_page_actions.js', import.meta.url);
const CONTENT_SCRIPT_SOURCE = fs.readFileSync(CONTENT_SCRIPT_PATH, 'utf8');
const ORIGIN = 'https://app.example';

function matchSimpleSelector(element, selector) {
  const part = selector.trim();
  if (!part || !element) return false;
  let remaining = part;
  const tagMatch = remaining.match(/^[a-z][a-z0-9-]*/i);
  if (tagMatch) {
    if (element.tagName.toLowerCase() !== tagMatch[0].toLowerCase()) return false;
    remaining = remaining.slice(tagMatch[0].length);
  }
  const attrPattern = /\[([^\]=]+)(?:="([^"]*)")?\]/g;
  let attrMatch;
  while ((attrMatch = attrPattern.exec(remaining))) {
    const [, attrName, expected] = attrMatch;
    const actual = element.getAttribute(attrName);
    if (actual === null || actual === undefined) return false;
    if (expected !== undefined && String(actual).toLowerCase() !== expected.toLowerCase())
      return false;
  }
  if (remaining.includes(':not([tabindex="-1"])')) {
    if (element.getAttribute('tabindex') === '-1') return false;
  }
  return Boolean(tagMatch || attrPattern.lastIndex === 0);
}

function createFakeElement(tag, attrs = {}, options = {}) {
  const attributes = new Map(
    Object.entries(attrs).map(([key, value]) => [key.toLowerCase(), String(value)])
  );
  let readValueCount = 0;
  const element = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    textContent: options.textContent || '',
    parentElement: options.parentElement || null,
    childNodes: [],
    labels: options.labels || [],
    isContentEditable: options.isContentEditable === true,
    disabled: Boolean(options.disabled),
    checked: Boolean(options.checked),
    isConnected: true,
    style: {},
    dataset: {},
    get value() {
      readValueCount += 1;
      if (options.throwOnValueRead !== false) {
        throw new Error(`Procedure capture must never read element.value on <${tag}>.`);
      }
      return options.value ?? '';
    },
    get valueReadCount() {
      return readValueCount;
    },
    getAttribute(name) {
      return attributes.has(name.toLowerCase()) ? attributes.get(name.toLowerCase()) : null;
    },
    hasAttribute(name) {
      return attributes.has(name.toLowerCase());
    },
    setAttribute(name, value) {
      attributes.set(name.toLowerCase(), String(value));
    },
    getBoundingClientRect() {
      return { left: 0, top: 0, right: 100, bottom: 24, width: 100, height: 24 };
    },
    getRootNode() {
      return options.root || null;
    },
    matches(selectorList) {
      return String(selectorList)
        .split(',')
        .some((selector) => matchSimpleSelector(element, selector));
    },
  };
  return element;
}

function createEventTarget() {
  const listeners = [];
  return {
    listeners,
    addEventListener(type, fn, options) {
      const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
      if (
        !listeners.some(
          (entry) => entry.type === type && entry.fn === fn && entry.capture === capture
        )
      ) {
        listeners.push({ type, fn, capture });
      }
    },
    removeEventListener(type, fn, options) {
      const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
      const index = listeners.findIndex(
        (entry) => entry.type === type && entry.fn === fn && entry.capture === capture
      );
      if (index >= 0) listeners.splice(index, 1);
    },
    dispatch(type, event) {
      for (const entry of listeners.slice()) {
        if (entry.type === type) entry.fn(event);
      }
    },
  };
}

function loadContentScriptHarness(origin = ORIGIN) {
  const documentTarget = createEventTarget();
  const windowTarget = createEventTarget();
  const runtimeListeners = [];
  const location = { origin, href: `${origin}/workspace` };
  const document = {
    body: createFakeElement('body'),
    documentElement: createFakeElement('html'),
    baseURI: location.href,
    activeElement: null,
    addEventListener: documentTarget.addEventListener,
    removeEventListener: documentTarget.removeEventListener,
    getElementById: () => null,
    createElement: (tag) => createFakeElement(tag),
  };
  const window = {
    location,
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener: windowTarget.addEventListener,
    removeEventListener: windowTarget.removeEventListener,
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', position: 'static' }),
  };
  const chrome = {
    runtime: {
      onMessage: {
        addListener(fn) {
          runtimeListeners.push(fn);
        },
      },
    },
  };
  const context = vm.createContext({
    window,
    document,
    location,
    chrome,
    Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 },
    URL,
    TextEncoder,
    AbortController,
    performance: { now: () => 0 },
    setTimeout,
    clearTimeout,
    console,
  });
  context.globalThis = context;
  vm.runInContext(CONTENT_SCRIPT_SOURCE, context);

  const sendMessage = (request) => {
    let reply = null;
    for (const listener of runtimeListeners) {
      listener(request, {}, (response) => {
        reply = response;
      });
    }
    return reply;
  };

  return {
    documentListeners: documentTarget.listeners,
    windowListeners: windowTarget.listeners,
    emitClick: (target) => documentTarget.dispatch('click', { target }),
    emitChange: (target) => documentTarget.dispatch('change', { target }),
    emitSubmit: (target, submitter = null) =>
      documentTarget.dispatch('submit', { target, submitter }),
    emitPageHide: () => windowTarget.dispatch('pagehide', {}),
    sendMessage,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('procedure capture content-script recorder', () => {
  it('attaches zero DOM listeners before startProcedureCapture', () => {
    const harness = loadContentScriptHarness();
    expect(harness.documentListeners).toHaveLength(0);
    expect(harness.windowListeners).toHaveLength(0);
    expect(harness.sendMessage({ action: 'getProcedureCaptureStatus' })).toEqual({
      success: true,
      active: false,
      origin: '',
      count: 0,
      refusedSensitive: false,
    });
  });

  it('records semantic receipts without reading element.value and compiles cleanly', () => {
    const harness = loadContentScriptHarness();
    const start = harness.sendMessage({ action: 'startProcedureCapture' });
    expect(start).toEqual({ success: true, active: true, origin: ORIGIN });
    expect(harness.documentListeners.map((l) => l.type).sort()).toEqual([
      'change',
      'click',
      'submit',
    ]);
    expect(harness.documentListeners.every((l) => l.capture === true)).toBe(true);
    expect(harness.windowListeners.map((l) => l.type)).toEqual(['pagehide']);

    const titleInput = createFakeElement('input', {
      type: 'text',
      'aria-label': 'Project title',
      autocomplete: 'off',
    });
    const prioritySelect = createFakeElement('select', { 'aria-label': 'Priority' });
    const countInput = createFakeElement('input', { type: 'number', 'aria-label': 'Quantity' });
    const detailsTab = createFakeElement('button', { role: 'tab' }, { textContent: 'Details' });
    const notifyCheckbox = createFakeElement('input', {
      type: 'checkbox',
      'aria-label': 'Email updates',
    });
    const docsLink = createFakeElement(
      'a',
      { href: 'https://app.example/docs?draft=secret#top' },
      { textContent: 'Docs' }
    );
    const saveButton = createFakeElement('button', { type: 'submit' }, { textContent: 'Save' });
    const deleteButton = createFakeElement('button', {}, { textContent: 'Delete draft' });
    const form = createFakeElement('form', { 'aria-label': 'Edit project' });

    // Focus clicks on value-bearing controls emit nothing.
    harness.emitClick(titleInput);
    harness.emitClick(prioritySelect);
    harness.emitClick(countInput);
    // Consecutive changes on the same text input coalesce into one step.
    harness.emitChange(titleInput);
    harness.emitChange(titleInput);
    harness.emitChange(prioritySelect);
    harness.emitChange(countInput);
    harness.emitClick(detailsTab);
    // Checkbox click emits once; its paired change event is skipped.
    harness.emitClick(notifyCheckbox);
    harness.emitChange(notifyCheckbox);
    harness.emitClick(docsLink);
    // Submit immediately after clicking the submit button deduplicates.
    harness.emitClick(saveButton);
    harness.emitSubmit(form, saveButton);
    harness.emitClick(deleteButton);

    const status = harness.sendMessage({ action: 'getProcedureCaptureStatus' });
    expect(status).toEqual({
      success: true,
      active: true,
      origin: ORIGIN,
      count: 8,
      refusedSensitive: false,
    });
    expect(Object.keys(status).sort()).toEqual([
      'active',
      'count',
      'origin',
      'refusedSensitive',
      'success',
    ]);

    const stopped = harness.sendMessage({ action: 'stopProcedureCapture' });
    expect(stopped.success).toBe(true);
    expect(stopped.refusedSensitive).toBe(false);
    expect(stopped.count).toBe(8);
    expect(titleInput.valueReadCount).toBe(0);
    expect(prioritySelect.valueReadCount).toBe(0);
    expect(countInput.valueReadCount).toBe(0);

    for (const receipt of stopped.receipts) {
      expect(receipt).not.toHaveProperty('value');
      expect(receipt).not.toHaveProperty('rawValue');
      expect(receipt).not.toHaveProperty('selector');
      expect(JSON.stringify(receipt)).not.toContain('draft=secret');
    }

    expect(stopped.receipts.map((r) => [r.tool, r.role, r.label, r.riskClass])).toEqual([
      ['page_input', 'textbox', 'Project title', 'medium'],
      ['page_select', 'combobox', 'Priority', 'medium'],
      ['page_set_value', 'spinbutton', 'Quantity', 'medium'],
      ['page_click', 'tab', 'Details', 'low'],
      ['page_click', 'checkbox', 'Email updates', 'low'],
      ['page_click', 'link', 'Docs', 'medium'],
      ['page_click', 'button', 'Save', 'medium'],
      ['page_click', 'button', 'Delete draft', 'high'],
    ]);

    const compiled = compileActProcedure({
      actOutcome: { status: 'done' },
      origin: stopped.origin,
      receipts: stopped.receipts,
      now: '2026-12-27T08:00:00.000Z',
    });
    expect(compiled.ok).toBe(true);
    expect(validateActProcedure(compiled.procedure).ok).toBe(true);
    expect(compiled.procedure.steps).toHaveLength(8);
    expect(compiled.procedure.steps[0].valueSlot).toEqual({
      key: 'input_1',
      label: 'Project title',
      sensitive: false,
    });
    expect(compiled.procedure.steps[1].valueSlot).toEqual({
      key: 'select_1',
      label: 'Priority',
      sensitive: false,
    });
    expect(compiled.procedure.steps[2].valueSlot).toEqual({
      key: 'value_1',
      label: 'Quantity',
      sensitive: false,
    });
  });

  it('refuses password, OTP, and credit-card fields without recording label or value', () => {
    const cases = [
      ['password', createFakeElement('input', { type: 'password', 'aria-label': 'Sign in' })],
      [
        'otp',
        createFakeElement('input', {
          type: 'text',
          autocomplete: 'one-time-code',
          'aria-label': 'Security input',
        }),
      ],
      [
        'credit-card',
        createFakeElement('input', {
          type: 'text',
          autocomplete: 'cc-number',
          'aria-label': 'Number',
        }),
      ],
    ];

    for (const [name, sensitiveEl] of cases) {
      const harness = loadContentScriptHarness();
      harness.sendMessage({ action: 'startProcedureCapture' });
      const safeButton = createFakeElement('button', {}, { textContent: 'Continue' });
      harness.emitClick(safeButton);
      harness.emitChange(sensitiveEl);
      harness.emitClick(createFakeElement('button', {}, { textContent: 'After' }));

      const status = harness.sendMessage({ action: 'getProcedureCaptureStatus' });
      expect(status, name).toMatchObject({ active: true, count: 0, refusedSensitive: true });
      const stopped = harness.sendMessage({ action: 'stopProcedureCapture' });
      expect(stopped, name).toEqual({
        success: true,
        origin: ORIGIN,
        receipts: [],
        refusedSensitive: true,
        count: 0,
      });
      expect(sensitiveEl.valueReadCount, name).toBe(0);
    }
  });

  it('detaches listeners on stopProcedureCapture and pagehide', () => {
    const harness = loadContentScriptHarness();
    harness.sendMessage({ action: 'startProcedureCapture' });
    const btn = createFakeElement('button', {}, { textContent: 'Open' });
    harness.emitClick(btn);

    const stopped = harness.sendMessage({ action: 'stopProcedureCapture' });
    expect(stopped.count).toBe(1);
    expect(harness.documentListeners).toHaveLength(0);
    expect(harness.windowListeners).toHaveLength(0);

    harness.emitClick(btn);
    expect(harness.sendMessage({ action: 'getProcedureCaptureStatus' })).toMatchObject({
      active: false,
      count: 0,
      refusedSensitive: false,
    });

    harness.sendMessage({ action: 'startProcedureCapture' });
    harness.emitClick(btn);
    harness.emitPageHide();
    expect(harness.documentListeners).toHaveLength(0);
    expect(harness.windowListeners).toHaveLength(0);
    expect(harness.sendMessage({ action: 'getProcedureCaptureStatus' }).active).toBe(false);
  });

  it('caps recorded steps at 16 while still coalescing edits on the 16th input', () => {
    const harness = loadContentScriptHarness();
    harness.sendMessage({ action: 'startProcedureCapture' });
    for (let i = 0; i < 15; i += 1) {
      harness.emitClick(createFakeElement('button', {}, { textContent: `Step ${i + 1}` }));
    }
    const finalInput = createFakeElement('input', { type: 'text', 'aria-label': 'Final note' });
    harness.emitChange(finalInput);
    harness.emitChange(finalInput);
    harness.emitClick(createFakeElement('button', {}, { textContent: 'Overflow' }));

    const stopped = harness.sendMessage({ action: 'stopProcedureCapture' });
    expect(stopped.count).toBe(16);
    expect(stopped.receipts[15]).toMatchObject({ tool: 'page_input', label: 'Final note' });
    const compiled = compileActProcedure({
      actOutcome: { status: 'done' },
      origin: ORIGIN,
      receipts: stopped.receipts,
    });
    expect(compiled.ok).toBe(true);
    expect(compiled.procedure.steps).toHaveLength(16);
  });
});

describe('procedure capture background bridge and message gates', () => {
  function stubChrome({ tabUrl = `${ORIGIN}/page`, policies = {}, onMessage } = {}) {
    const sendMessage = vi.fn((tabId, message, options, callback) => {
      const cb = typeof options === 'function' ? options : callback;
      if (message.action === 'pageActionPing') return cb({ success: true });
      cb(onMessage ? onMessage(tabId, message, options) : { success: true, origin: ORIGIN });
    });
    const chrome = {
      runtime: { lastError: null },
      storage: {
        local: {
          get: vi.fn(async () => ({ pageActionSitePolicies: policies })),
          set: vi.fn(async () => {}),
        },
      },
      tabs: {
        get: vi.fn(async (tabId) => ({ id: tabId, url: tabUrl, status: 'complete' })),
        sendMessage,
      },
      scripting: {
        executeScript: vi.fn((_details, cb) => cb([])),
      },
    };
    vi.stubGlobal('chrome', chrome);
    return { chrome, sendMessage };
  }

  it('rejects unsupported pages and blocked origins before injecting or recording', async () => {
    const unsupported = stubChrome({ tabUrl: 'chrome://settings' });
    expect((await startProcedureCapture(7)).success).toBe(false);
    expect(unsupported.chrome.scripting.executeScript).not.toHaveBeenCalled();

    const blocked = stubChrome({ policies: { [ORIGIN]: 'block' } });
    const result = await startProcedureCapture(7);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/blocked/i);
    expect(blocked.sendMessage).not.toHaveBeenCalled();
  });

  it('starts capture in frame 0 and compiles or discards on stop', async () => {
    const { sendMessage } = stubChrome({
      onMessage: (_tabId, message) => {
        if (message.action === 'startProcedureCapture') {
          return { success: true, active: true, origin: ORIGIN };
        }
        return {
          success: true,
          origin: ORIGIN,
          refusedSensitive: false,
          receipts: [
            {
              disposition: 'delivered_verified',
              tool: 'page_click',
              role: 'button',
              label: 'Apply filter',
              riskClass: 'medium',
              sensitive: false,
            },
          ],
          count: 1,
        };
      },
    });
    expect(await startProcedureCapture(7)).toEqual({ success: true, origin: ORIGIN, tabId: 7 });
    expect(sendMessage).toHaveBeenCalledWith(
      7,
      { action: 'startProcedureCapture' },
      { frameId: 0 },
      expect.any(Function)
    );

    const stopped = await stopProcedureCapture(7);
    expect(stopped).toMatchObject({
      success: true,
      origin: ORIGIN,
      reason: null,
      error: null,
      count: 1,
    });
    expect(stopped.procedure.steps[0]).toMatchObject({
      tool: 'page_click',
      label: 'Apply filter',
    });

    stubChrome({
      onMessage: () => ({
        success: true,
        origin: ORIGIN,
        refusedSensitive: true,
        receipts: [],
        count: 0,
      }),
    });
    expect(await stopProcedureCapture(7)).toEqual({
      success: false,
      reason: 'sensitive_step',
      error: 'Recording included a sensitive field and was discarded.',
    });

    stubChrome({
      policies: { [ORIGIN]: 'block' },
      onMessage: () => ({
        success: true,
        origin: ORIGIN,
        refusedSensitive: false,
        receipts: [
          {
            disposition: 'delivered_verified',
            tool: 'page_click',
            role: 'button',
            label: 'Apply filter',
            riskClass: 'medium',
            sensitive: false,
          },
        ],
        count: 1,
      }),
    });
    expect(await stopProcedureCapture(7)).toMatchObject({
      success: false,
      reason: 'site_blocked',
    });
  });

  it('restricts startProcedureCapture and stopProcedureCapture to extension pages', async () => {
    const denied = {
      extensionPageSender: false,
      rejectUnauthorizedMessage: (sendResponse, error) => (
        sendResponse({ success: false, error }),
        false
      ),
      sendResponse: vi.fn(),
    };
    expect(handlePageActionMessage({ action: 'startProcedureCapture' }, {}, denied)).toBe(false);
    expect(handlePageActionMessage({ action: 'stopProcedureCapture' }, {}, denied)).toBe(false);
    expect(denied.sendResponse).toHaveBeenNthCalledWith(1, {
      success: false,
      error: 'Procedure recording requires a Prompt Paul extension page.',
    });

    const startMock = vi.fn(async () => ({ success: true, origin: ORIGIN }));
    const stopMock = vi.fn(async () => ({ success: true, origin: ORIGIN, count: 0 }));
    const allowed = {
      extensionPageSender: true,
      chrome: { tabs: { get: vi.fn(async (id) => ({ id, url: `${ORIGIN}/x` })) } },
      resolvePanelTabId: vi.fn(async () => 42),
      startProcedureCapture: startMock,
      stopProcedureCapture: stopMock,
      sendResponse: vi.fn(),
    };
    expect(
      handlePageActionMessage({ action: 'startProcedureCapture', tabId: 9 }, {}, allowed)
    ).toBe(true);
    expect(handlePageActionMessage({ action: 'stopProcedureCapture' }, {}, allowed)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(startMock).toHaveBeenCalledWith(9);
    expect(stopMock).toHaveBeenCalledWith(42);
  });
});
