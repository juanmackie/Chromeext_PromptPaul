import fs from 'node:fs';
import vm from 'node:vm';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CONTENT_SCRIPT_PATH = resolve(ROOT, 'content_script_page_actions.js');
const CONTENT_SCRIPT_SOURCE = fs.readFileSync(CONTENT_SCRIPT_PATH, 'utf8');
const ORIGIN = 'https://app.example';

function extractFunction(source, name) {
  const marker = `function ${name}(`;
  const start = source.indexOf(marker);
  if (start < 0) throw new Error(`Missing function ${name} in content_script_page_actions.js`);
  const bodyStart = source.indexOf('{', start);
  if (bodyStart < 0) throw new Error(`Missing opening brace for ${name}`);
  let depth = 0;
  let quote = null;
  let escaped = false;
  for (let index = bodyStart; index < source.length; index += 1) {
    const ch = source[index];
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, index + 1);
    }
  }
  throw new Error(`Unterminated function body for ${name}`);
}

function extractConst(source, name) {
  const match = source.match(new RegExp(`const ${name}\\s*=\\s*[^;]+;`));
  if (!match) throw new Error(`Missing constant ${name} in content_script_page_actions.js`);
  return match[0];
}

function matchesSimpleSelector(element, selector) {
  const part = selector.trim();
  if (!part) return false;
  let remaining = part;
  const tagMatch = remaining.match(/^[a-z][a-z0-9-]*/i);
  if (tagMatch) {
    if (element.tagName.toLowerCase() !== tagMatch[0].toLowerCase()) return false;
    remaining = remaining.slice(tagMatch[0].length);
  }
  const notMatch = remaining.match(/:not\(\[([^\]=]+)="([^"]*)"\]\)/);
  if (notMatch) {
    if (element.getAttribute(notMatch[1]) === notMatch[2]) return false;
    remaining = remaining.replace(notMatch[0], '');
  }
  const attrPattern = /\[([^\]=]+)(?:="([^"]*)")?\]/g;
  let attrMatch;
  let sawAttribute = false;
  while ((attrMatch = attrPattern.exec(remaining))) {
    sawAttribute = true;
    const actual = element.getAttribute(attrMatch[1]);
    if (actual === null || actual === undefined) return false;
    if (attrMatch[2] !== undefined && String(actual).toLowerCase() !== attrMatch[2].toLowerCase())
      return false;
  }
  remaining = remaining.replace(attrPattern, '').trim();
  return (Boolean(tagMatch) || sawAttribute) && remaining === '';
}

function matchesSelectorList(element, selectorList) {
  return String(selectorList)
    .split(',')
    .some((selector) => matchesSimpleSelector(element, selector));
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
      )
        listeners.push({ type, fn, capture });
    },
    removeEventListener(type, fn, options) {
      const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
      const index = listeners.findIndex(
        (entry) => entry.type === type && entry.fn === fn && entry.capture === capture
      );
      if (index >= 0) listeners.splice(index, 1);
    },
  };
}

function createContentScriptHarness() {
  const documentListeners = createEventTarget();
  const windowListeners = createEventTarget();
  const runtimeListeners = [];
  let clock = 1_700_000_000_000;
  let performanceNow = 0;
  let activeElement = null;
  const location = {
    origin: ORIGIN,
    href: `${ORIGIN}/app`,
    pathname: '/app',
    search: '',
    hash: '',
  };

  const createElement = (tag, attrs = {}, options = {}) => {
    const element = {
      nodeType: 1,
      tagName: String(tag).toUpperCase(),
      id: options.id || '',
      attributes: new Map(
        Object.entries(attrs).map(([key, value]) => [String(key).toLowerCase(), String(value)])
      ),
      dataset: {},
      style: {},
      textContent: options.textContent ?? '',
      value: options.value ?? '',
      checked: options.checked ?? false,
      disabled: false,
      isContentEditable: false,
      isConnected: true,
      hidden: false,
      parentElement: null,
      childNodes: [],
      labels: [],
      form: null,
      tabIndex: 0,
      scrollTop: 0,
      scrollLeft: 0,
      scrollHeight: 0,
      scrollWidth: 0,
      clientHeight: 0,
      clientWidth: 0,
      selectedOptions: [],
      options: [],
      willValidate: false,
      validity: { valid: true },
    };
    Object.defineProperty(element, 'children', {
      get: () => element.childNodes.filter((node) => node.nodeType === 1),
    });
    element.getAttribute = (name) => {
      const key = String(name).toLowerCase();
      return element.attributes.has(key) ? element.attributes.get(key) : null;
    };
    element.hasAttribute = (name) => element.attributes.has(String(name).toLowerCase());
    element.setAttribute = (name, value) => {
      const key = String(name).toLowerCase();
      element.attributes.set(key, String(value));
      if (key === 'id') element.id = String(value);
      if (key.startsWith('data-'))
        element.dataset[key.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())] =
          String(value);
    };
    element.removeAttribute = (name) => element.attributes.delete(String(name).toLowerCase());
    element.matches = (selectorList) => matchesSelectorList(element, selectorList);
    element.closest = (selectorList) => {
      let node = element;
      while (node && node.nodeType === 1) {
        if (matchesSelectorList(node, selectorList)) return node;
        node = node.parentElement;
      }
      return null;
    };
    element.contains = (other) => {
      for (let node = other; node; node = node.parentElement) if (node === element) return true;
      return false;
    };
    element.getRootNode = () => doc;
    element.getBoundingClientRect = () => ({
      left: 10,
      top: 10,
      right: 110,
      bottom: 34,
      width: 100,
      height: 24,
    });
    element.scrollIntoView = () => {};
    element.focus = () => {
      activeElement = element;
    };
    element.appendChild = (child) => {
      child.parentElement = element;
      child.isConnected = true;
      element.childNodes.push(child);
      return child;
    };
    element.remove = () => {
      const parent = element.parentElement;
      if (parent) {
        const index = parent.childNodes.indexOf(element);
        if (index >= 0) parent.childNodes.splice(index, 1);
      }
      element.isConnected = false;
      element.parentElement = null;
    };
    element.addEventListener = () => {};
    element.removeEventListener = () => {};
    element.dispatchEvent = () => true;
    element.checkVisibility = () => true;
    element.querySelectorAll = () => [];
    return element;
  };

  const documentElement = createElement('html');
  const body = createElement('body');
  documentElement.appendChild(body);
  const button = createElement('button', {}, { textContent: 'Button 0' });
  body.appendChild(button);

  const doc = {
    title: 'Test Page',
    body,
    documentElement,
    baseURI: location.href,
    visibilityState: 'visible',
    addEventListener: documentListeners.addEventListener,
    removeEventListener: documentListeners.removeEventListener,
    createElement,
    getElementById: () => null,
    elementFromPoint: () => null,
    querySelectorAll: (selector) =>
      allElements().filter((element) => selector === '*' || matchesSelectorList(element, selector)),
  };
  Object.defineProperty(doc, 'activeElement', {
    get: () => activeElement,
    set: (value) => {
      activeElement = value;
    },
  });

  function allElements() {
    const found = [];
    const visit = (node) => {
      if (node.nodeType !== 1) return;
      found.push(node);
      for (const child of node.childNodes) visit(child);
    };
    visit(documentElement);
    return found;
  }

  const window = {
    location,
    innerWidth: 1280,
    innerHeight: 800,
    scrollX: 0,
    scrollY: 0,
    addEventListener: windowListeners.addEventListener,
    removeEventListener: windowListeners.removeEventListener,
    getComputedStyle: () => ({
      display: 'block',
      visibility: 'visible',
      position: 'static',
      overflowY: 'visible',
      overflowX: 'visible',
    }),
    getSelection: () => null,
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
    document: doc,
    location,
    chrome,
    Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 },
    URL,
    TextEncoder,
    AbortController,
    performance: { now: () => performanceNow++ },
    Date: { now: () => clock },
    setTimeout: (fn, ms) => {
      const timer = setTimeout(fn, ms);
      timer.unref?.();
      return timer;
    },
    clearTimeout,
    requestAnimationFrame: (fn) => {
      const timer = setTimeout(fn, 0);
      timer.unref?.();
      return timer;
    },
    cancelAnimationFrame: (timer) => clearTimeout(timer),
    console,
  });
  context.globalThis = context;
  vm.runInContext(CONTENT_SCRIPT_SOURCE, context);

  const sendMessage = (request) =>
    new Promise((resolve) => {
      for (const listener of runtimeListeners) {
        let settled = false;
        const respond = (response) => {
          if (settled) return;
          settled = true;
          resolve(response);
        };
        const result = listener(request, {}, respond);
        if (result === true) return;
      }
      resolve(undefined);
    });

  const calloutLabels = () =>
    documentElement.childNodes
      .filter(
        (node) =>
          node.dataset?.pageAgentIgnore === 'true' &&
          String(node.textContent || '').startsWith('mark-')
      )
      .map((node) => node.textContent);

  return {
    button,
    sendMessage,
    documentListeners,
    windowListeners,
    calloutLabels,
    advanceClock: (ms) => {
      clock += ms;
    },
    clock: () => clock,
  };
}

async function markRun(harness, runId, label) {
  const state = await harness.sendMessage({
    action: 'pageAction',
    runId,
    pageAction: 'page_get_state',
    args: {},
    blockedOrigins: [],
  });
  if (!state?.success) throw new Error(`snapshot failed for ${runId}: ${JSON.stringify(state)}`);
  const element = state.snapshot.elements[0];
  const marked = await harness.sendMessage({
    action: 'pageAction',
    runId,
    pageAction: 'page_mark',
    args: {
      snapshotId: state.snapshot.snapshotId,
      index: element.index,
      elementKey: element.elementKey,
      label,
    },
    blockedOrigins: [],
  });
  if (!marked?.success) throw new Error(`mark failed for ${runId}: ${JSON.stringify(marked)}`);
  return state;
}

function loadSessionStore(source) {
  const sessions = new Map();
  const clearHighlight = vi.fn((session) => {
    if (session) session.highlighted = null;
  });
  const body = [
    extractConst(source, 'MAX_SESSIONS'),
    extractConst(source, 'SESSION_TTL_MS'),
    extractFunction(source, 'releaseSessionRefs'),
    extractFunction(source, 'dropSession'),
    extractFunction(source, 'pruneStaleSessions'),
    extractFunction(source, 'trimSessions'),
    extractFunction(source, 'touchSession'),
  ].join('\n');
  const context = { sessions, clearHighlight, Date, WeakMap, Set };
  vm.runInNewContext(
    `${body}\nglobalThis.__store = { releaseSessionRefs, dropSession, pruneStaleSessions, trimSessions, touchSession, MAX_SESSIONS, SESSION_TTL_MS };`,
    context
  );
  return { ...context.__store, sessions, clearHighlight };
}

describe('content_script_page_actions.js bounded run sessions', () => {
  it('caps retained sessions, evicts the oldest, and keeps the newest run', async () => {
    const harness = createContentScriptHarness();
    const total = 40;
    for (let index = 0; index < total; index += 1)
      await markRun(harness, `run-${index}`, `mark-${index}`);

    const labels = harness.calloutLabels();
    expect(labels.length).toBeGreaterThan(0);
    expect(labels.length).toBeLessThan(total);
    expect(labels).toContain(`mark-${total - 1}`);
    expect(labels).not.toContain('mark-0');

    for (let index = total; index < total + 10; index += 1)
      await markRun(harness, `run-${index}`, `mark-${index}`);
    expect(harness.calloutLabels()).toHaveLength(labels.length);
  });

  it('evicts the least recently used session, not the run just touched', async () => {
    const harness = createContentScriptHarness();
    for (let index = 0; index < 20; index += 1)
      await markRun(harness, `run-${index}`, `mark-${index}`);

    const retained = harness
      .calloutLabels()
      .map((label) => Number(label.replace('mark-', '')))
      .sort((left, right) => left - right);
    const oldestRetained = retained[0];
    const nextRetained = retained[1];

    await harness.sendMessage({
      action: 'pageAction',
      runId: `run-${oldestRetained}`,
      pageAction: 'page_get_state',
      args: {},
      blockedOrigins: [],
    });
    await markRun(harness, 'run-20', 'mark-20');

    const labels = harness.calloutLabels();
    expect(labels).toContain(`mark-${oldestRetained}`);
    expect(labels).not.toContain(`mark-${nextRetained}`);
    expect(labels).toContain('mark-20');
  });

  it('does not evict a session with an in-flight action', async () => {
    const harness = createContentScriptHarness();
    for (let index = 0; index < 16; index += 1)
      await markRun(harness, `run-${index}`, `mark-${index}`);

    const pending = harness.sendMessage({
      action: 'pageAction',
      runId: 'run-0',
      pageAction: 'page_wait',
      args: { condition: 'url_changed', timeoutMs: 0 },
      blockedOrigins: [],
    });
    await markRun(harness, 'run-16', 'mark-16');
    await markRun(harness, 'run-17', 'mark-17');

    expect(await pending).toMatchObject({ success: true, satisfied: false });
    const labels = harness.calloutLabels();
    expect(labels).toContain('mark-0');
    expect(labels).not.toContain('mark-1');
    expect(labels).not.toContain('mark-2');
  });

  it('clearPageActionSession removes the session, its highlight, and its listeners', async () => {
    const harness = createContentScriptHarness();
    const state = await markRun(harness, 'run-clear', 'mark-clear');
    expect(harness.calloutLabels()).toContain('mark-clear');
    expect(harness.documentListeners.listeners).toHaveLength(2);

    const cleared = await harness.sendMessage({
      action: 'clearPageActionSession',
      runId: 'run-clear',
    });
    expect(cleared).toEqual({ success: true });
    expect(harness.calloutLabels()).not.toContain('mark-clear');
    expect(harness.documentListeners.listeners).toHaveLength(0);

    const element = state.snapshot.elements[0];
    const stale = await harness.sendMessage({
      action: 'pageAction',
      runId: 'run-clear',
      pageAction: 'page_mark',
      args: {
        snapshotId: state.snapshot.snapshotId,
        index: element.index,
        elementKey: element.elementKey,
        label: 'again',
      },
      blockedOrigins: [],
    });
    expect(stale).toMatchObject({ success: false, code: 'PAGE_STATE_STALE' });

    const fresh = await harness.sendMessage({
      action: 'pageAction',
      runId: 'run-clear',
      pageAction: 'page_get_state',
      args: {},
      blockedOrigins: [],
    });
    expect(fresh.success).toBe(true);
  });

  it('keeps simultaneous run sessions isolated', async () => {
    const harness = createContentScriptHarness();
    await markRun(harness, 'run-a', 'mark-a');
    await markRun(harness, 'run-b', 'mark-b');
    expect(harness.calloutLabels()).toEqual(expect.arrayContaining(['mark-a', 'mark-b']));

    await harness.sendMessage({ action: 'clearPageActionSession', runId: 'run-a' });
    const labels = harness.calloutLabels();
    expect(labels).toContain('mark-b');
    expect(labels).not.toContain('mark-a');
  });

  it('prunes idle sessions past the TTL on the next page action', async () => {
    const harness = createContentScriptHarness();
    await markRun(harness, 'run-stale', 'mark-stale');

    harness.advanceClock(24 * 60 * 60 * 1000);
    await harness.sendMessage({
      action: 'pageAction',
      runId: 'run-fresh',
      pageAction: 'page_get_state',
      args: {},
      blockedOrigins: [],
    });

    expect(harness.calloutLabels()).not.toContain('mark-stale');
  });
});

describe('content_script_page_actions.js session store cleanup', () => {
  it('releaseSessionRefs drops DOM and fingerprint references', () => {
    const store = loadSessionStore(CONTENT_SCRIPT_SOURCE);
    const record = { ref: { tagName: 'BUTTON' } };
    const focusedRecord = { ref: { tagName: 'INPUT' } };
    const session = {
      records: [record, { ref: null }],
      focusedRecord,
      fingerprints: new Set(['fingerprint']),
      snapshotId: 'page-1',
      fingerprint: 'fp',
      routeId: 'route',
      elementIds: new WeakMap(),
      highlighted: null,
      pending: 0,
    };

    store.releaseSessionRefs(session);

    expect(record.ref).toBeNull();
    expect(focusedRecord.ref).toBeNull();
    expect(session.records).toEqual([]);
    expect(session.focusedRecord).toBeNull();
    expect(session.fingerprints.size).toBe(0);
    expect(session.snapshotId).toBe('');
    expect(session.fingerprint).toBe('');
    expect(session.routeId).toBe('');
    expect(store.clearHighlight).toHaveBeenCalledWith(session);
  });

  it('leaves an in-flight session record references for its action to finish', () => {
    const store = loadSessionStore(CONTENT_SCRIPT_SOURCE);
    const record = { ref: { tagName: 'BUTTON' } };
    const session = { records: [record], pending: 1, highlighted: null };

    store.sessions.set('busy', session);
    store.dropSession('busy', session);

    expect(store.sessions.has('busy')).toBe(false);
    expect(session.records).toEqual([record]);
    expect(record.ref).not.toBeNull();
  });

  it('trimSessions evicts the oldest idle session before an in-flight one', () => {
    const store = loadSessionStore(CONTENT_SCRIPT_SOURCE);
    for (let index = 0; index < store.MAX_SESSIONS; index += 1)
      store.sessions.set(`run-${index}`, {
        pending: index === 0 ? 1 : 0,
        lastUsedAt: 0,
        records: [],
        fingerprints: new Set(),
      });
    store.sessions.set('run-new', {
      pending: 0,
      lastUsedAt: 0,
      records: [],
      fingerprints: new Set(),
    });

    store.trimSessions('run-new');

    expect(store.sessions.size).toBe(store.MAX_SESSIONS);
    expect(store.sessions.has('run-0')).toBe(true);
    expect(store.sessions.has('run-1')).toBe(false);
  });

  it('pruneStaleSessions deletes idle sessions past the TTL but keeps in-flight ones', () => {
    const store = loadSessionStore(CONTENT_SCRIPT_SOURCE);
    const now = Date.now();
    store.sessions.set('idle', {
      pending: 0,
      lastUsedAt: now - store.SESSION_TTL_MS - 1,
      records: [],
      fingerprints: new Set(),
    });
    store.sessions.set('busy', {
      pending: 1,
      lastUsedAt: now - store.SESSION_TTL_MS - 1,
      records: [],
      fingerprints: new Set(),
    });

    store.pruneStaleSessions(now);

    expect(store.sessions.has('idle')).toBe(false);
    expect(store.sessions.has('busy')).toBe(true);
  });
});
