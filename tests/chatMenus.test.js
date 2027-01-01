import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/chat/ChatSelectionController.js', () => ({
  PRESET_MODES: { summary: { key: 'summary', label: 'Summary', prompt: 'Summary prompt' } },
}));

class FakeEvent {
  constructor(type, props = {}) {
    this.type = type;
    this.defaultPrevented = false;
    this.propagationStopped = false;
    Object.assign(this, props);
  }
  preventDefault() {
    this.defaultPrevented = true;
  }
  stopPropagation() {
    this.propagationStopped = true;
  }
}

class FakeFragment {
  constructor() {
    this.isFragment = true;
    this.children = [];
  }
  appendChild(child) {
    if (child?.isFragment) {
      for (const nested of [...child.children]) this.appendChild(nested);
      child.children.length = 0;
      return child;
    }
    child.parent = this;
    this.children.push(child);
    return child;
  }
}

class FakeMenuElement {
  constructor(tagName, ownerDocument) {
    this.ownerDocument = ownerDocument;
    this.tagName = String(tagName).toUpperCase();
    this.children = [];
    this.parent = null;
    this.listeners = new Map();
    this.dataset = {};
    this.style = {};
    this.attributes = {};
    this._classes = new Set();
    this.textContent = '';
    this.value = '';
    this.disabled = false;
    this.hidden = false;
    this.id = '';
    this.tabIndex = 0;
    this.scrollTop = 0;
    const classList = {
      add: (...names) => {
        for (const name of names) this._classes.add(name);
      },
      remove: (...names) => {
        for (const name of names) this._classes.delete(name);
      },
      contains: (name) => this._classes.has(name),
    };
    this.classList = classList;
    this.className = '';
  }
  get className() {
    return [...this._classes].join(' ');
  }
  set className(value) {
    this._classes = new Set(
      String(value || '')
        .split(/\s+/)
        .filter(Boolean)
    );
  }
  appendChild(child) {
    if (!child) return child;
    if (child.isFragment) {
      for (const nested of [...child.children]) this.appendChild(nested);
      child.children.length = 0;
      return child;
    }
    if (child.parent && Array.isArray(child.parent.children)) {
      const index = child.parent.children.indexOf(child);
      if (index !== -1) child.parent.children.splice(index, 1);
    }
    child.parent = this;
    this.children.push(child);
    return child;
  }
  append(...nodes) {
    for (const node of nodes) this.appendChild(node);
  }
  replaceChildren(...nodes) {
    for (const child of this.children) if (child?.parent === this) child.parent = null;
    this.children = [];
    for (const node of nodes) this.appendChild(node);
  }
  setAttribute(name, value) {
    this.attributes[name] = String(value);
    if (name === 'id') this.id = String(value);
  }
  getAttribute(name) {
    return Object.prototype.hasOwnProperty.call(this.attributes, name)
      ? this.attributes[name]
      : null;
  }
  removeAttribute(name) {
    delete this.attributes[name];
  }
  contains(node) {
    for (let current = node; current; current = current.parent) if (current === this) return true;
    return false;
  }
  querySelectorAll(selector) {
    const parts = String(selector)
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean);
    const matches = (element) =>
      parts.some((part) => {
        const classMatch = /^\.([\w-]+)$/.exec(part);
        if (classMatch) return element.classList.contains(classMatch[1]);
        const idMatch = /^#([\w-]+)$/.exec(part);
        if (idMatch) return element.id === idMatch[1];
        return element.tagName === part.toUpperCase();
      });
    const found = [];
    const walk = (element) => {
      for (const child of element.children) {
        if (child.nodeType === 3) continue;
        if (matches(child)) found.push(child);
        walk(child);
      }
    };
    walk(this);
    return found;
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(listener);
  }
  removeEventListener(type, listener) {
    const listeners = this.listeners.get(type) || [];
    this.listeners.set(
      type,
      listeners.filter((entry) => entry !== listener)
    );
  }
  dispatchEvent(event) {
    const results = (this.listeners.get(event.type) || []).map((listener) => listener(event));
    return Promise.all(results);
  }
  getBoundingClientRect() {
    return { left: 10, top: 100, right: 210, bottom: 140, width: 200, height: 40 };
  }
  scrollIntoView() {}
  focus() {
    this.ownerDocument.activeElement = this;
  }
  blur() {
    if (this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = null;
  }
}

class FakeDocument {
  constructor() {
    this.body = new FakeMenuElement('body', this);
    this.activeElement = null;
    this.listeners = new Map();
    this.registry = new Map();
  }
  createElement(tagName) {
    return new FakeMenuElement(tagName, this);
  }
  createTextNode(text) {
    return { nodeType: 3, textContent: String(text), parent: null };
  }
  createDocumentFragment() {
    return new FakeFragment();
  }
  register(element) {
    if (element?.id) this.registry.set(element.id, element);
    return element;
  }
  getElementById(id) {
    if (this.registry.has(id)) return this.registry.get(id);
    const walk = (element) => {
      for (const child of element.children) {
        if (child.id === id) return child;
        const found = walk(child);
        if (found) return found;
      }
      return null;
    };
    return walk(this.body);
  }
  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(listener);
  }
  dispatchEvent(event) {
    const results = (this.listeners.get(event.type) || []).map((listener) => listener(event));
    return Promise.all(results);
  }
  querySelector() {
    return null;
  }
}

let createMenusController;
let fakeDocument;
let sendMessageMock;
let storageChangedListener;
let nextResponse;
let deferredResponse = null;
let catalogRevision = 0;

beforeAll(async () => {
  globalThis.document = new FakeDocument();
  globalThis.window = { innerHeight: 900, addEventListener: vi.fn(), removeEventListener: vi.fn() };
  ({ createMenusController } = await import('../src/chat/ChatMenus.js'));
  delete globalThis.document;
  delete globalThis.window;
});

beforeEach(() => {
  fakeDocument = new FakeDocument();
  globalThis.document = fakeDocument;
  globalThis.window = { innerHeight: 900, addEventListener: vi.fn(), removeEventListener: vi.fn() };
  nextResponse = { skills: [], slashCommands: [] };
  deferredResponse = null;
  storageChangedListener = null;
  catalogRevision = 0;
  sendMessageMock = vi.fn((message, callback) => {
    if (deferredResponse) {
      deferredResponse.then((response) => callback(response));
      return;
    }
    callback(typeof nextResponse === 'function' ? nextResponse(message) : nextResponse);
  });
  globalThis.chrome = {
    runtime: { sendMessage: sendMessageMock, lastError: null },
    storage: {
      onChanged: {
        addListener: vi.fn((listener) => {
          storageChangedListener = listener;
        }),
      },
    },
  };
});

afterEach(() => {
  delete globalThis.document;
  delete globalThis.window;
  delete globalThis.chrome;
});

function buildController() {
  const userInput = new FakeMenuElement('textarea', fakeDocument);
  userInput.id = 'user-input';
  fakeDocument.body.appendChild(userInput);
  const wrapper = new FakeMenuElement('div', fakeDocument);
  wrapper.id = 'input-wrapper';
  fakeDocument.body.appendChild(wrapper);
  const button = () => new FakeMenuElement('button', fakeDocument);
  const refs = {
    userInput,
    analyzeDropdown: button(),
    customPromptsDropdown: button(),
    analyzeButton: button(),
    proofreadButton: button(),
    explainButton: button(),
    selectedTextRemoveButton: button(),
  };
  const chat = {
    sendMessage: vi.fn(),
    executeSelectedTextMode: vi.fn(),
    executeSelectedTextInstruction: vi.fn(),
    executeLastSelectedMode: vi.fn(),
    runSelectedTextPrompt: vi.fn(),
    clearSelectedTextState: vi.fn(),
  };
  const controller = createMenusController({ refs });
  controller.init();
  return { userInput, chat, controller };
}

const nextRevision = () => (catalogRevision += 1);
const seedSkills = (names, revision = nextRevision()) => ({
  revision,
  skills: names.map((name) => ({ name, description: `${name} description`, userInvocable: true })),
  slashCommands: names.map((name) => ({ name, description: `${name} description` })),
});

const slashMenu = () => fakeDocument.getElementById('slash-command-menu');
const menuLabels = () =>
  (slashMenu()?.querySelectorAll('.slash-menu-name') || []).map((span) => span.textContent);
const menuItemLabels = () =>
  (slashMenu()?.querySelectorAll('.slash-menu-item') || []).map(
    (item) => item.querySelector('.slash-menu-name')?.textContent
  );
const menuItemFor = (label) =>
  (slashMenu()?.querySelectorAll('.slash-menu-item') || []).find(
    (item) => item.querySelector('.slash-menu-name')?.textContent === label
  );
const menuVisible = () => {
  const menu = slashMenu();
  return Boolean(
    menu && menu.style.display === 'block' && menu.getAttribute('aria-hidden') !== 'true'
  );
};
const typeInput = async (userInput, value) => {
  userInput.value = value;
  await userInput.dispatchEvent(new FakeEvent('input'));
};

describe('slash menu skill cache', () => {
  it('fetches getSkills once across six opens and typing, keeping the same candidates', async () => {
    nextResponse = seedSkills(['humanizer', 'summarizer']);
    const { userInput } = buildController();
    for (let round = 0; round < 6; round += 1) {
      await typeInput(userInput, '/');
      expect(menuVisible()).toBe(true);
      expect(menuLabels()).toEqual(['/skills', '/humanizer', '/summarizer']);
      await typeInput(userInput, '');
      expect(menuVisible()).toBe(false);
    }
    for (const value of ['/', '/s', '/sk', '/ski', '/skill']) await typeInput(userInput, value);
    expect(menuVisible()).toBe(true);
    expect(menuLabels()).toEqual(['/skills']);
    expect(sendMessageMock).toHaveBeenCalledTimes(1);
    expect(sendMessageMock).toHaveBeenCalledWith({ action: 'getSkills' }, expect.any(Function));
  });

  it('deduplicates concurrent opens while the first getSkills call is in flight', async () => {
    nextResponse = seedSkills(['humanizer']);
    let resolveResponse;
    deferredResponse = new Promise((resolve) => {
      resolveResponse = resolve;
    });
    const { userInput } = buildController();
    const first = typeInput(userInput, '/');
    const second = typeInput(userInput, '/h');
    expect(sendMessageMock).toHaveBeenCalledTimes(1);
    resolveResponse(seedSkills(['humanizer']));
    await Promise.all([first, second]);
    expect(menuVisible()).toBe(true);
    expect(menuLabels()).toEqual(['/humanizer']);
  });

  it('does not cache empty or failed startup responses', async () => {
    const { userInput } = buildController();
    nextResponse = { skills: [], slashCommands: [] };
    await typeInput(userInput, '/');
    expect(menuLabels()).toEqual(['/skills']);
    await typeInput(userInput, '');
    await typeInput(userInput, '/');
    expect(sendMessageMock).toHaveBeenCalledTimes(2);

    nextResponse = null;
    await typeInput(userInput, '');
    await typeInput(userInput, '/');
    expect(sendMessageMock).toHaveBeenCalledTimes(3);
    expect(menuLabels()).toEqual(['/skills']);

    nextResponse = seedSkills(['humanizer']);
    await typeInput(userInput, '');
    await typeInput(userInput, '/');
    expect(sendMessageMock).toHaveBeenCalledTimes(4);
    expect(menuLabels()).toEqual(['/skills', '/humanizer']);
  });

  it('invalidates the cached catalog when customSkills changes', async () => {
    nextResponse = seedSkills(['humanizer']);
    const { userInput } = buildController();
    await typeInput(userInput, '/');
    expect(menuLabels()).toEqual(['/skills', '/humanizer']);
    nextResponse = seedSkills(['humanizer', 'summarizer']);
    storageChangedListener({ customSkills: { newValue: [{ name: 'summarizer' }] } }, 'local');
    await typeInput(userInput, '');
    await typeInput(userInput, '/');
    expect(menuLabels()).toEqual(['/skills', '/humanizer', '/summarizer']);
    expect(sendMessageMock).toHaveBeenCalledTimes(2);
  });

  it('does not publish an in-flight response invalidated before it completed', async () => {
    nextResponse = seedSkills(['old-skill']);
    let resolveOld;
    deferredResponse = new Promise((resolve) => {
      resolveOld = resolve;
    });
    const { userInput } = buildController();
    const pending = typeInput(userInput, '/');
    expect(sendMessageMock).toHaveBeenCalledTimes(1);
    storageChangedListener({ customSkills: { newValue: [] } }, 'local');
    resolveOld(seedSkills(['old-skill']));
    await pending;
    expect(menuVisible()).toBe(false);
    deferredResponse = null;
    nextResponse = seedSkills(['fresh-skill']);
    await typeInput(userInput, '/');
    expect(menuLabels()).toEqual(['/skills', '/fresh-skill']);
    expect(sendMessageMock).toHaveBeenCalledTimes(2);
  });

  it('does not cache a slow pre-reload response and refetches the new revision', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000_000);
      nextResponse = seedSkills(['existing-skill'], 1);
      const { userInput } = buildController();
      await typeInput(userInput, '/');
      expect(menuLabels()).toContain('/existing-skill');

      let resolveStale;
      deferredResponse = new Promise((resolve) => {
        resolveStale = resolve;
      });
      storageChangedListener({ customSkills: { newValue: [] } }, 'local');
      const pending = typeInput(userInput, '/existing');
      expect(sendMessageMock).toHaveBeenCalledTimes(2);
      // The background reload runs longer than the hold, so this reply still carries revision 1.
      vi.setSystemTime(1_000_000 + 1_000);
      resolveStale(seedSkills(['existing-skill'], 1));
      await pending;
      expect(menuLabels()).toContain('/existing-skill');

      // The reload completed (revision 2); the next open must refetch rather than reuse rev 1.
      deferredResponse = null;
      nextResponse = seedSkills(['existing-skill', 'new-skill'], 2);
      await typeInput(userInput, '');
      await typeInput(userInput, '/');
      expect(sendMessageMock).toHaveBeenCalledTimes(3);
      expect(menuLabels()).toEqual(['/skills', '/existing-skill', '/new-skill']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('recovers the cache after a service-worker restart resets the skill revision', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(2_000_000);
      nextResponse = seedSkills(['existing-skill'], 5);
      const { userInput } = buildController();
      await typeInput(userInput, '/');
      expect(sendMessageMock).toHaveBeenCalledTimes(1);

      // The service worker restarted (revision back to 1) and skills changed during that edit.
      storageChangedListener({ customSkills: { newValue: [] } }, 'local');
      vi.setSystemTime(2_001_000);
      nextResponse = seedSkills(['existing-skill'], 1);
      await typeInput(userInput, '');
      await typeInput(userInput, '/');
      expect(sendMessageMock).toHaveBeenCalledTimes(2);
      // The regressed reply must not be cached; the next open refetches revision 1 and caches it.
      await typeInput(userInput, '');
      await typeInput(userInput, '/');
      expect(sendMessageMock).toHaveBeenCalledTimes(3);
      await typeInput(userInput, '');
      await typeInput(userInput, '/');
      expect(sendMessageMock).toHaveBeenCalledTimes(3);
      expect(menuLabels()).toContain('/existing-skill');
    } finally {
      vi.useRealTimers();
    }
  });

  it('caches a catalog reply without a revision field after the hold expires', async () => {
    const response = seedSkills(['existing-skill'], 1);
    delete response.revision;
    nextResponse = response;
    const { userInput } = buildController();
    await typeInput(userInput, '/');
    await typeInput(userInput, '');
    await typeInput(userInput, '/');
    expect(menuLabels()).toContain('/existing-skill');
    expect(sendMessageMock).toHaveBeenCalledTimes(1);
  });

  it('issues at most one getSkills fetch per keystroke burst inside the post-change hold', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000_000);
      nextResponse = seedSkills(['humanizer'], 1);
      const { userInput } = buildController();
      await typeInput(userInput, '/');
      expect(sendMessageMock).toHaveBeenCalledTimes(1);

      // customSkills changed but the background reload has not finished; the reply keeps revision 1.
      nextResponse = seedSkills(['humanizer'], 1);
      storageChangedListener({ customSkills: { newValue: [] } }, 'local');
      for (const value of ['/', '/h', '/hu', '/hum']) await typeInput(userInput, value);
      expect(sendMessageMock).toHaveBeenCalledTimes(2);
      expect(menuLabels()).toEqual(['/humanizer']);
    } finally {
      vi.useRealTimers();
    }
  });
  it('hides an open menu when the catalog is invalidated', async () => {
    nextResponse = seedSkills(['humanizer']);
    const { userInput } = buildController();
    await typeInput(userInput, '/');
    expect(menuVisible()).toBe(true);

    storageChangedListener({ customSkills: { newValue: [] } }, 'local');
    expect(menuVisible()).toBe(false);
    expect(slashMenu().style.visibility).toBe('hidden');
    expect(slashMenu().style.pointerEvents).toBe('none');
  });
});

describe('slash menu retained layout', () => {
  it('hides the retained menu from hit-testing and the tab order, and restores it on show', async () => {
    nextResponse = seedSkills(['humanizer']);
    const { userInput } = buildController();
    await typeInput(userInput, '/');
    const menu = slashMenu();
    expect(menu.style.display).toBe('block');
    expect(menu.style.visibility).toBe('visible');
    expect(menu.style.pointerEvents).toBe('auto');
    expect(menu.getAttribute('aria-hidden')).toBeNull();
    const items = menu.querySelectorAll('.slash-menu-item');
    expect(items.length).toBeGreaterThan(0);
    expect(items.every((item) => item.tabIndex === -1)).toBe(true);

    await typeInput(userInput, '');
    expect(menu.style.display).toBe('block');
    expect(menu.style.visibility).toBe('hidden');
    expect(menu.style.pointerEvents).toBe('none');
    expect(menu.getAttribute('aria-hidden')).toBe('true');
    // Layout is retained: the candidate nodes are still attached while hidden.
    expect(menu.querySelectorAll('.slash-menu-item').length).toBe(items.length);

    // Escape closes it and re-applies the same hidden contract.
    await typeInput(userInput, '/');
    expect(menuVisible()).toBe(true);
    await userInput.dispatchEvent(new FakeEvent('keydown', { key: 'Escape' }));
    expect(menuVisible()).toBe(false);
    expect(menu.style.visibility).toBe('hidden');
    expect(menu.style.pointerEvents).toBe('none');
  });

  it('reuses the same candidate nodes across filter changes and reopen', async () => {
    nextResponse = seedSkills(['humanizer', 'weather-guide']);
    const { userInput } = buildController();
    await typeInput(userInput, '/');
    const humanizerNode = menuItemFor('/humanizer');
    expect(menuItemLabels()).toEqual(['/skills', '/humanizer', '/weather-guide']);

    await typeInput(userInput, '/we');
    expect(menuItemLabels()).toEqual(['/weather-guide']);
    expect(slashMenu().contains(humanizerNode)).toBe(false);

    await typeInput(userInput, '/');
    expect(menuItemFor('/humanizer')).toBe(humanizerNode);

    await typeInput(userInput, '');
    await typeInput(userInput, '/');
    expect(menuItemFor('/humanizer')).toBe(humanizerNode);
  });
});

describe('slash menu interaction', () => {
  it('preserves filtering, active selection, keyboard accept, and click accept', async () => {
    nextResponse = seedSkills(['humanizer', 'weather-guide']);
    const { userInput } = buildController();
    await typeInput(userInput, '/');
    expect(menuLabels()).toEqual(['/skills', '/humanizer', '/weather-guide']);
    await typeInput(userInput, '/we');
    expect(menuLabels()).toEqual(['/weather-guide']);
    expect(slashMenu().querySelectorAll('.slash-menu-item')[0].classList.contains('active')).toBe(
      true
    );

    await typeInput(userInput, '/');
    await userInput.dispatchEvent(new FakeEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    const items = slashMenu().querySelectorAll('.slash-menu-item');
    expect(items[1].classList.contains('active')).toBe(true);
    await userInput.dispatchEvent(new FakeEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(userInput.value).toBe('/humanizer ');
    expect(menuVisible()).toBe(false);

    await typeInput(userInput, '/');
    await items[0].dispatchEvent(new FakeEvent('click', { target: items[0] }));
    expect(userInput.value).toBe('/skills ');
    expect(menuVisible()).toBe(false);
  });
});
