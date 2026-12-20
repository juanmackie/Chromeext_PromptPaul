/**
 * @fileoverview Chat composer context state, actions, documents, and recovery rows.
 * @module chatComposer.test
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  chatComposer,
  getContextState,
  getContextActions,
  getQuickActions,
  getOverflowActions,
  getLastUserPrompt,
  getLastAssistantBubble,
  isTrayVisible,
  ensureRecoveryRow,
  resolveDocumentDrop,
  buildDocumentPromptRequest,
  buildAnswerFollowupIdentity,
  buildAnswerFollowupRequest,
  buildUserRequestIdentity,
} from '../src/chat/ChatComposer.js';
import { readCurrentPageSelection } from '../src/chat/ChatSelection.js';
import { prepareLoadedPageContext } from '../src/chat/PageContext.js';
import { RUN_STATES, getRunState, setRunState } from '../src/utils/runState.js';

function makeElement(id, hidden = true) {
  return { id, hidden, children: [] };
}

function makeTray(...items) {
  return {
    children: items,
    appendChild(child) {
      this.children.push(child);
      return child;
    },
  };
}

function makeContainer(runState) {
  return { dataset: { runState } };
}

function makeFakeDocument() {
  const makeEl = () => {
    const el = {
      dataset: {},
      children: [],
      appendChild(child) {
        this.children.push(child);
        return child;
      },
      setAttribute() {},
      addEventListener(type, fn) {
        this.listeners = this.listeners || {};
        (this.listeners[type] = this.listeners[type] || []).push(fn);
      },
    };
    let text = '';
    Object.defineProperty(el, 'textContent', {
      get: () => text,
      set: (value) => {
        text = String(value);
        // The real DOM replaces children when textContent is assigned.
        if (text === '') el.children.length = 0;
      },
    });
    return el;
  };
  return { createElement: (tag) => Object.assign(makeEl(), { tagName: tag }) };
}

afterEach(() => {
  delete globalThis.chrome;
});

describe('composer context state', () => {
  it('detects attached context from tray item visibility and run state', () => {
    const tray = makeTray(
      makeElement('attachment-strip', true),
      makeElement('selected-text-strip', false),
      makeElement('document-strip', false),
      makeElement('page-context-strip', true)
    );
    expect(getContextState(tray, makeContainer('idle'))).toMatchObject({
      hasSelectedText: true,
      hasDocument: true,
      hasPageContext: false,
      hasMedia: false,
      isActive: false,
      runState: 'idle',
    });

    expect(getContextState(tray, makeContainer('streaming'))).toMatchObject({
      runState: 'streaming',
      isActive: true,
    });
    expect(getContextState(tray, makeContainer('bogus')).runState).toBe('idle');
    expect(getContextState(null, null)).toMatchObject({
      hasSelectedText: false,
      runState: 'idle',
    });
    expect(isTrayVisible(tray)).toBe(true);
    expect(isTrayVisible(makeTray(makeElement('attachment-strip', true)))).toBe(false);
  });
});

describe('answer follow-up identity', () => {
  it('binds the originating context and never mutates the source request', () => {
    const request = {
      instruction: 'Summarize the page',
      answerFormat: 'cards',
      context: { type: 'page_content', text: 'Original page text' },
    };
    const identity = buildAnswerFollowupIdentity(request, 42);

    expect(identity).toEqual({ context: request.context, sourceTabId: 42 });
    expect(buildAnswerFollowupRequest(identity, 'Explain these findings')).toEqual({
      instruction: 'Explain these findings',
      context: request.context,
    });
    expect(request.context.text).toBe('Original page text');

    expect(buildAnswerFollowupIdentity(request, null)).toBeNull();
    expect(buildAnswerFollowupIdentity({ ...request, context: null }, 42)).toBeNull();
    expect(buildAnswerFollowupIdentity({ ...request, answerFormat: undefined }, 42)).toBeNull();
  });

  it('carries assembled multi-source contexts through a follow-up', () => {
    const request = {
      instruction: 'Compare these',
      answerFormat: 'cards',
      context: { type: 'page_content', text: 'Page body' },
      contexts: [
        { type: 'page_content', text: 'Page body' },
        { type: 'document', text: 'Document body' },
      ],
    };
    const identity = buildAnswerFollowupIdentity(request, 7);
    expect(identity.contexts).toHaveLength(2);
    const followup = buildAnswerFollowupRequest(identity, 'Go deeper');
    expect(followup.context).toBe(request.context);
    expect(followup.contexts).toEqual(request.contexts);
    // A single-source request keeps the original compact identity.
    const single = buildAnswerFollowupIdentity(
      { answerFormat: 'cards', context: request.context },
      7
    );
    expect(single).toEqual({ context: request.context, sourceTabId: 7 });
  });

  it('keeps the full instruction identity beyond the display truncation cap', () => {
    const instruction = `${'x'.repeat(300)}\nsecond line`;
    const identity = buildUserRequestIdentity(instruction);

    expect(identity).toEqual({ instruction });
    expect(identity.instruction).toHaveLength(instruction.length);
    expect(buildUserRequestIdentity({ instruction: '  Summarize  ' })).toEqual({
      instruction: 'Summarize',
    });
    expect(buildUserRequestIdentity('')).toBeNull();
    expect(buildUserRequestIdentity(null)).toBeNull();
  });
});

describe('composer actions', () => {
  it('offers text and page actions capped at four with the rest in overflow', () => {
    const textLabels = getQuickActions({ hasSelectedText: true }).map((action) => action.label);
    expect(textLabels).toContain('Analyze');
    expect(textLabels).not.toContain('TL;DR');
    expect(getContextActions({ hasSelectedText: true }).map((a) => a.label)).toContain(
      'Summary cards'
    );

    const pageLabels = getQuickActions({ hasPageContext: true }).map((action) => action.label);
    expect(pageLabels).toContain('TL;DR');
    expect(getContextActions({ hasPageContext: true }).map((a) => a.label)).toContain(
      'Compare cards'
    );

    const both = { hasSelectedText: true, hasPageContext: true };
    const visible = getQuickActions(both);
    const overflow = getOverflowActions(both);
    expect(visible).toHaveLength(4);
    expect(overflow).toHaveLength(5);
    expect(overflow.some((action) => action.id === 'pin-context')).toBe(true);
  });

  it('shows starter actions only while no context is attached', () => {
    const empty = { hasSelectedText: false, hasPageContext: false, hasMedia: false };
    expect(getContextActions(empty).map((a) => a.label)).toEqual(
      expect.arrayContaining(['Summarize page', 'Ask about page', 'Act on page'])
    );
    expect(getQuickActions(empty)).toHaveLength(3);

    const withDocument = getContextActions({ hasDocument: true }).map((a) => a.label);
    expect(withDocument).not.toContain('Summarize page');
    expect(withDocument).toContain('Summary cards');
  });

  it('includes site suggestions only while page context is attached', () => {
    const site = [{ id: 'site:YouTube', label: 'YouTube', type: 'site', run: () => {} }];
    expect(getContextActions({ hasPageContext: true }, site).map((a) => a.label)).toContain(
      'YouTube'
    );
    expect(
      getContextActions({ hasSelectedText: true, hasPageContext: false }, site).map((a) => a.label)
    ).not.toContain('YouTube');
  });

  it('puts the distinctive GitHub site action first in the visible row', () => {
    // Descriptor shape produced by buildSiteActions for GitHub cards.
    const githubSite = [
      { id: 'site:Summarize page', label: 'Summarize page', type: 'site', primary: true },
      { id: 'site:Review risks', label: 'Review risks', type: 'site', primary: true },
    ];
    const labels = getQuickActions({ hasPageContext: true }, githubSite).map((a) => a.label);
    expect(labels[0]).toBe('Review risks');
    expect(labels).toEqual(['Review risks', 'Summarize page', 'Technical', 'Pin context']);
  });

  it('puts the distinctive YouTube site action first in the visible row', () => {
    const youtubeSite = [
      { id: 'site:Summarize video', label: 'Summarize video', type: 'site', primary: true },
      { id: 'site:Explain this moment', label: 'Explain this moment', type: 'site', primary: true },
      { id: 'site:Chapter notes', label: 'Chapter notes', type: 'site', primary: true },
    ];
    const labels = getQuickActions({ hasPageContext: true }, youtubeSite).map((a) => a.label);
    expect(labels[0]).toBe('Explain this moment');
    expect(labels).toEqual([
      'Explain this moment',
      'Chapter notes',
      'Summarize video',
      'Technical',
    ]);
  });

  it('loses no action from the full context set when site actions are prioritized', () => {
    const site = [
      { id: 'site:Summarize page', label: 'Summarize page', type: 'site', primary: true },
      { id: 'site:Review risks', label: 'Review risks', type: 'site', primary: true },
      // Custom user suggestion: primary:false, as appended by buildSiteActions.
      { id: 'site:My check', label: 'My check', type: 'site', primary: false },
    ];
    const state = { hasPageContext: true };
    const all = getContextActions(state, site);
    const visible = getQuickActions(state, site);
    const overflow = getOverflowActions(state, site);
    expect(visible).toHaveLength(4);
    // Visible and overflow partition the full set: nothing lost or duplicated.
    expect([...visible, ...overflow].map((a) => a.id).sort()).toEqual(all.map((a) => a.id).sort());
    expect(new Set([...visible, ...overflow].map((a) => a.id)).size).toBe(all.length);
    // Duplicate generic summaries leave the visible row only; they stay in overflow.
    expect(visible.map((a) => a.label)).not.toContain('Summary');
    expect(visible.map((a) => a.label)).not.toContain('TL;DR');
    expect(overflow.map((a) => a.label)).toEqual(
      expect.arrayContaining(['Summary', 'TL;DR', 'Summary cards', 'Compare cards'])
    );
    // The custom suggestion is preserved (here, in the last visible slot).
    expect([...visible, ...overflow].map((a) => a.label)).toContain('My check');
  });
});

describe('chat transcript helpers', () => {
  it('reads the last user prompt and last assistant bubble', () => {
    const area = {
      querySelectorAll(selector) {
        if (selector === '.user-message') {
          return [
            { dataset: { prompt: 'first' }, textContent: 'You: first' },
            { dataset: {}, textContent: 'You: fallback prompt' },
          ];
        }
        return selector === '.message.llm-message' ? [{ id: 1 }, { id: 2 }] : [];
      },
    };
    expect(getLastUserPrompt(area)).toBe('fallback prompt');
    expect(getLastAssistantBubble(area)).toEqual({ id: 2 });
    expect(getLastUserPrompt(null)).toBeNull();
    expect(getLastAssistantBubble(null)).toBeNull();
  });
});

describe('composer controller', () => {
  it('toggles the tray with page context and enriches the strip', () => {
    const titleEl = { textContent: '' };
    const detailsEl = { textContent: '' };
    const strip = makeElement('page-context-strip', true);
    strip.querySelector = (selector) => {
      if (selector === '#page-context-details') return detailsEl;
      if (selector === '.attachment-title') return titleEl;
      return null;
    };
    const tray = makeTray(strip);
    const controller = chatComposer.initComposer({
      container: makeContainer('idle'),
      tray,
      row: { innerHTML: '', hidden: true, children: [] },
      chatArea: { querySelectorAll: () => [] },
      inputField: null,
      handlers: {},
    });

    controller.setPageContext({
      title: 'My Article (Medium)',
      details: 'https://example.com/a (trimmed)',
      truncated: true,
    });
    expect(titleEl.textContent).toBe('My Article (Medium)');
    expect(detailsEl.textContent).toContain('trimmed to fit context budget');
    expect(tray.hidden).toBe(false);

    controller.setPageContext({
      title: 'Trimmed URL',
      details: 'https://example.com/trimmed',
      truncated: false,
    });
    expect(detailsEl.textContent).toContain('https://example.com/trimmed');
    expect(detailsEl.textContent).not.toContain('trimmed to fit context budget');

    controller.setPageContext(null);
    expect(strip.hidden).toBe(true);
    expect(tray.hidden).toBe(true);
  });

  it('does not append a null Act indicator when Act is disabled', () => {
    const realDocument = globalThis.document;
    globalThis.document = makeFakeDocument();
    try {
      const row = {
        innerHTML: '',
        hidden: true,
        children: [],
        appendChild(child) {
          if (child == null) throw new TypeError('appendChild: parameter 1 is not of type Node');
          this.children.push(child);
          return child;
        },
      };
      const controller = chatComposer.initComposer({
        container: makeContainer('idle'),
        tray: makeTray(
          makeElement('attachment-strip', true),
          makeElement('selected-text-strip', true),
          makeElement('page-context-strip', true)
        ),
        row,
        chatArea: { querySelectorAll: () => [] },
        inputField: null,
        handlers: {},
      });

      expect(() => controller.refresh()).not.toThrow();
      expect(row.hidden).toBe(false);
      expect(row.children.some((child) => child.className === 'ext-chip ext-chip--act')).toBe(
        false
      );
      expect(typeof controller.setSiteActions).toBe('function');
      expect(typeof controller.setActEnabled).toBe('function');
    } finally {
      globalThis.document = realDocument;
    }
  });
});

describe('Act correction composer strip', () => {
  function makeCorrectionElement(tag) {
    return {
      tagName: tag,
      id: '',
      className: '',
      hidden: false,
      dataset: {},
      attributes: {},
      children: [],
      listeners: {},
      textContent: '',
      parentElement: null,
      appendChild(child) {
        child.parentElement = this;
        this.children.push(child);
        return child;
      },
      setAttribute(name, value) {
        this.attributes[name] = value;
      },
      addEventListener(type, handler) {
        (this.listeners[type] = this.listeners[type] || []).push(handler);
      },
      remove() {
        if (!this.parentElement) return;
        const index = this.parentElement.children.indexOf(this);
        if (index >= 0) this.parentElement.children.splice(index, 1);
        this.parentElement = null;
      },
    };
  }

  it('prefills the instruction and strip without network and clears on cancel', () => {
    const realDocument = globalThis.document;
    globalThis.document = { createElement: (tag) => makeCorrectionElement(tag) };
    const runtimeSendMessage = vi.fn();
    globalThis.chrome = { runtime: { sendMessage: runtimeSendMessage } };
    try {
      const tray = makeCorrectionElement('div');
      tray.hidden = true;
      const input = {
        value: '',
        dataset: {},
        events: [],
        focused: false,
        setAttribute() {},
        removeAttribute() {},
        dispatchEvent(event) {
          this.events.push(event);
        },
        focus() {
          this.focused = true;
        },
      };
      const handlers = { onCancelActCorrection: vi.fn() };
      const controller = chatComposer.initComposer({
        container: makeContainer('idle'),
        tray,
        row: null,
        chatArea: null,
        inputField: input,
        overflowMenu: null,
        handlers,
      });

      expect(
        controller.prefillActCorrection({ instruction: 'Original instruction', runId: 'run-old' })
      ).toBe(true);
      expect(controller.getActCorrection()).toEqual({
        instruction: 'Original instruction',
        runId: 'run-old',
      });
      expect(input.value).toBe('Original instruction');
      expect(input.focused).toBe(true);
      expect(input.events).toHaveLength(1);
      expect(input.events[0]).toMatchObject({ type: 'input', bubbles: true });
      const strip = tray.children.find((child) => child.id === 'act-correction-context');
      expect(strip).toBeTruthy();
      expect(strip.hidden).toBe(false);
      expect(strip.className).toBe('act-correction-context');
      expect(strip.dataset.actCorrectionContext).toBe('true');
      expect(strip.children[0].textContent).toBe(
        'Previous task stopped - edit the instruction and send, or Cancel.'
      );
      const cancel = strip.children[1];
      expect(cancel.className).toBe('act-correction-cancel');
      expect(cancel.dataset.cancelActCorrection).toBe('true');
      expect(cancel.textContent).toBe('Cancel');
      expect(cancel.attributes['aria-label']).toBe('Cancel changing the task');
      expect(tray.hidden).toBe(false);
      expect(runtimeSendMessage).not.toHaveBeenCalled();

      cancel.listeners.click[0]();
      expect(handlers.onCancelActCorrection).toHaveBeenCalledTimes(1);

      expect(controller.clearActCorrection()).toBe(true);
      expect(controller.getActCorrection()).toBeNull();
      expect(input.value).toBe('');
      expect(input.events).toHaveLength(2);
      expect(input.events[1]).toMatchObject({ type: 'input', bubbles: true });
      expect(tray.children.some((child) => child.id === 'act-correction-context')).toBe(false);
      expect(tray.hidden).toBe(true);
    } finally {
      globalThis.document = realDocument;
      delete globalThis.chrome;
    }
  });
});

describe('recovery rows', () => {
  function setup(messages) {
    const chatArea = {
      querySelectorAll: (selector) => (selector === '.user-message' ? messages : []),
    };
    const bubble = {
      querySelector: () => null,
      children: [],
      appendChild(child) {
        this.children.push(child);
      },
    };
    return { chatArea, bubble };
  }

  it('binds each row to its own prompt and originating request identity', () => {
    const realDocument = globalThis.document;
    globalThis.document = makeFakeDocument();
    try {
      const oldRequest = {
        instruction: 'summarize this',
        context: { type: 'selected_text', text: 'OLD SELECTION TEXT' },
      };
      const messages = [
        { dataset: { prompt: 'first' }, textContent: '', requestIdentity: oldRequest },
      ];
      const handlers = { onPrompt: vi.fn(), onEdit: vi.fn() };
      const { chatArea, bubble } = setup(messages);
      ensureRecoveryRow(bubble, { retry: true, edit: true }, handlers, chatArea);

      messages.push({ dataset: { prompt: 'second' }, textContent: '' });
      bubble.children[0].children[0].listeners.click[0]();
      bubble.children[0].children[1].listeners.click[0]();

      // Retry replays the OLD context, not the context attached now.
      expect(handlers.onPrompt.mock.calls[0][0]).toEqual({
        instruction: 'first',
        request: oldRequest,
      });
      expect(handlers.onPrompt.mock.calls[0][1]).toBe('retry');
      expect(handlers.onEdit).toHaveBeenCalledWith('first', oldRequest);
    } finally {
      globalThis.document = realDocument;
    }
  });

  it('retries a resumed turn with the full instruction, not the display text', () => {
    const realDocument = globalThis.document;
    globalThis.document = makeFakeDocument();
    try {
      const fullInstruction = `${'x'.repeat(300)}\nsecond line`;
      const display = `${fullInstruction.split('\n')[0].slice(0, 240)}…`;
      const messages = [
        {
          dataset: { prompt: display },
          textContent: '',
          requestIdentity: buildUserRequestIdentity(fullInstruction),
        },
      ];
      const handlers = { onPrompt: vi.fn() };
      const { chatArea, bubble } = setup(messages);
      ensureRecoveryRow(bubble, { retry: true, edit: false }, handlers, chatArea);

      bubble.children[0].children[0].listeners.click[0]();

      expect(handlers.onPrompt).toHaveBeenCalledWith(
        { instruction: display, request: { instruction: fullInstruction } },
        'retry'
      );
    } finally {
      globalThis.document = realDocument;
    }
  });

  it('routes an unverified Act retry through fresh inspection instead of replaying it', () => {
    const realDocument = globalThis.document;
    globalThis.document = makeFakeDocument();
    try {
      const messages = [{ dataset: { prompt: 'quit the tab' }, textContent: '' }];
      const gatedHandlers = { onPrompt: vi.fn(), onActFreshInspection: vi.fn() };
      const { chatArea, bubble } = setup(messages);
      const gatedOutcome = { status: 'complete', unverified: true };
      ensureRecoveryRow(
        bubble,
        { retry: true, edit: false },
        gatedHandlers,
        chatArea,
        gatedOutcome
      );

      const gate = bubble.children[0].children[0];
      expect(gate.textContent).toBe('Re-inspect first');
      gate.listeners.click[0]();
      expect(gatedHandlers.onPrompt).not.toHaveBeenCalled();
      expect(gatedHandlers.onActFreshInspection).toHaveBeenCalledWith(gatedOutcome);

      const plainHandlers = { onPrompt: vi.fn(), onActFreshInspection: vi.fn() };
      const plain = setup(messages).bubble;
      ensureRecoveryRow(plain, { retry: true, edit: false }, plainHandlers, chatArea, {
        status: 'complete',
        verified: true,
      });
      expect(plain.children[0].children[0].textContent).toBe('Retry');
      plain.children[0].children[0].listeners.click[0]();
      expect(plainHandlers.onPrompt).toHaveBeenCalledTimes(1);
      expect(plainHandlers.onActFreshInspection).not.toHaveBeenCalled();
    } finally {
      globalThis.document = realDocument;
    }
  });
});

describe('document attachments', () => {
  const docPlan = (name, text = 'content') => ({
    kind: 'document',
    preview: { type: 'text', name, truncated: false, lineCount: 2 },
    instruction: 'Analyze this attached document.',
    text,
  });

  it('attaches only the first dropped document and reports the limit once', () => {
    expect(resolveDocumentDrop([])).toEqual({ attach: null, limitMessage: null });
    expect(resolveDocumentDrop([docPlan('notes.txt')])).toMatchObject({
      attach: { name: 'notes.txt', text: 'content' },
      limitMessage: null,
    });
    const many = resolveDocumentDrop([docPlan('a.txt'), docPlan('b.csv'), docPlan('c.json')]);
    expect(many.attach.name).toBe('a.txt');
    expect(many.limitMessage).toContain('Only one document can be attached at a time');
    expect(many.limitMessage).toContain('c.json');
    expect(resolveDocumentDrop([{ kind: 'document', preview: { name: '' }, text: '  ' }])).toEqual({
      attach: null,
      limitMessage: null,
    });
  });

  it('builds a bounded structured document request', () => {
    const doc = {
      name: 'notes.txt',
      text: 'line one\nline two',
      instruction: 'Analyze this attached document.',
    };
    expect(buildDocumentPromptRequest('Who owns the migration?', doc)).toEqual({
      instruction: 'Who owns the migration?',
      context: {
        type: 'document',
        text: 'line one\nline two',
        metadata: { name: 'notes.txt' },
      },
    });
    expect(buildDocumentPromptRequest('   ', doc).instruction).toBe(
      'Analyze this attached document.'
    );
    expect(buildDocumentPromptRequest('hi', null)).toBeNull();
    expect(buildDocumentPromptRequest('hi', { name: '', text: 'x' })).toBeNull();
  });
});

describe('pending document lifecycle', () => {
  function makeButton(id) {
    return {
      id,
      hidden: false,
      listeners: {},
      addEventListener(type, fn) {
        (this.listeners[type] = this.listeners[type] || []).push(fn);
      },
      click() {
        (this.listeners.click || []).forEach((fn) => fn());
      },
    };
  }

  function build() {
    const els = {
      '#document-title': makeButton('document-title'),
      '#document-details': makeButton('document-details'),
      '#document-remove-button': makeButton('document-remove-button'),
      '#document-conflict-actions': makeButton('document-conflict-actions'),
      '#document-replace-button': makeButton('document-replace-button'),
      '#document-keep-button': makeButton('document-keep-button'),
    };
    const strip = { id: 'document-strip', hidden: true, querySelector: (sel) => els[sel] || null };
    const tray = makeTray(
      makeElement('attachment-strip', true),
      makeElement('selected-text-strip', true),
      makeElement('page-context-strip', true),
      strip
    );
    tray.hidden = true;
    const controller = chatComposer.initComposer({
      container: makeContainer('idle'),
      tray,
      row: { innerHTML: '', hidden: true, children: [] },
      chatArea: { querySelectorAll: () => [] },
      inputField: null,
      handlers: {},
    });
    return { controller, tray, strip, els };
  }

  const doc = (name, text = 'a\nb', extra = {}) => ({ name, text, lineCount: 2, ...extra });

  it('shows the attached document with its truncation status and clears it on removal', () => {
    const { controller, strip, els } = build();
    controller.setPendingDocument(doc('notes.txt', 'a\nb', { truncated: true }));
    expect(strip.hidden).toBe(false);
    expect(els['#document-title'].textContent).toBe('notes.txt');
    expect(els['#document-details'].textContent).toContain('2 lines');
    expect(els['#document-details'].textContent).toContain('truncated to fit the context budget');

    els['#document-remove-button'].click();
    expect(controller.getPendingDocument()).toBeNull();
    expect(strip.hidden).toBe(true);

    for (const unusable of [null, { name: '', text: 'x' }, { name: 'a.txt', text: '   ' }]) {
      controller.setPendingDocument(unusable);
      expect(controller.getPendingDocument()).toBeNull();
    }
  });

  it('requires an explicit Replace or Keep choice for a second document', () => {
    const { controller, els } = build();
    controller.setPendingDocument(doc('first.txt', 'one'));
    controller.setPendingDocument(doc('second.txt', 'two'));

    expect(els['#document-title'].textContent).toBe('Replace attached document?');
    expect(els['#document-conflict-actions'].hidden).toBe(false);
    expect(controller.getPendingDocument().name).toBe('first.txt');

    els['#document-keep-button'].click();
    expect(controller.getPendingDocument().name).toBe('first.txt');

    controller.setPendingDocument(doc('second.txt', 'two'));
    els['#document-replace-button'].click();
    expect(controller.getPendingDocument().name).toBe('second.txt');
    expect(els['#document-title'].textContent).toBe('second.txt');
  });

  it('keeps the chip unless a sent document run succeeds', () => {
    const { controller, tray } = build();
    controller.setPendingDocument(doc('a.txt', 'hello'));
    controller.beginDocumentSend();
    controller.finishDocumentSend();
    expect(controller.getPendingDocument()).toBeNull();
    expect(tray.hidden).toBe(true);

    controller.setPendingDocument(doc('b.txt', 'kept'));
    controller.beginDocumentSend();
    controller.cancelDocumentSend();
    expect(controller.getPendingDocument()).toMatchObject({ name: 'b.txt' });

    controller.beginDocumentSend();
    controller.cancelDocumentSend();
    controller.finishDocumentSend();
    expect(controller.getPendingDocument()).toMatchObject({ name: 'b.txt' });
  });
});

describe('page selection and context', () => {
  it('reads the first non-empty frame selection with an active-tab fallback', async () => {
    globalThis.chrome = {
      scripting: {
        executeScript: vi
          .fn()
          .mockResolvedValue([{ result: '' }, { result: '  Selected page text  ' }]),
      },
    };
    await expect(readCurrentPageSelection(17)).resolves.toBe('Selected page text');
    expect(chrome.scripting.executeScript).toHaveBeenCalledWith(
      expect.objectContaining({ target: { tabId: 17, allFrames: true } })
    );

    globalThis.chrome = {
      tabs: { query: vi.fn((_query, resolve) => resolve([{ id: 23 }])) },
      scripting: { executeScript: vi.fn().mockResolvedValue([{ result: 'Live selection' }]) },
    };
    await expect(readCurrentPageSelection()).resolves.toBe('Live selection');

    globalThis.chrome = {
      scripting: { executeScript: vi.fn().mockRejectedValue(new Error('Restricted page')) },
    };
    await expect(readCurrentPageSelection(17)).resolves.toBe('');
  });

  it('prepares one consistent page chip and model context payload', () => {
    const prepared = prepareLoadedPageContext(
      {
        title: 'Article',
        url: 'https://example.test/article',
        content: 'Asset A passed. Asset B failed.',
        readStrategy: 'reader',
        extractionSource: 'readability',
        extractionReason: 'Reader mode succeeded',
      },
      { hasMediaContext: true }
    );

    expect(prepared.sourceInfo).toBe('Article');
    expect(prepared.details).toBe('https://example.test/article');
    expect(prepared.pageContext.platform).toBeDefined();
    expect(prepared.historyMessage.content).toContain('--- Page content ---');
    expect(prepared.historyMessage.content).toContain('Reader mode succeeded');
    // No screenshot is attached, so the prompt must not claim one.
    expect(prepared.historyMessage.content).not.toContain('Visual screenshot context');
    expect(prepared.historyMessage.content).toContain(
      'Additional media attachment context is active.'
    );
  });
});

describe('run state vocabulary', () => {
  function makeRunStateElement() {
    const attrs = new Map();
    return {
      setAttribute: (name, value) => attrs.set(name, String(value)),
      getAttribute: (name) => (attrs.has(name) ? attrs.get(name) : null),
      classList: { add: vi.fn(), remove: vi.fn() },
    };
  }

  it('mirrors aria-busy, falls back to idle, and reads the state back', () => {
    const active = makeRunStateElement();
    setRunState(active, RUN_STATES.STREAMING);
    expect(active.getAttribute('data-run-state')).toBe('streaming');
    expect(getRunState(active)).toBe('streaming');

    const terminal = makeRunStateElement();
    setRunState(terminal, RUN_STATES.COMPLETE);
    expect(terminal.getAttribute('aria-busy')).toBe('false');

    const unknown = makeRunStateElement();
    expect(setRunState(unknown, 'not-a-state')).toBe('idle');
    expect(getRunState(unknown)).toBe('idle');
    expect(setRunState(null, RUN_STATES.RUNNING)).toBe('idle');
  });
});

describe('session context pins', () => {
  function makeController(tray, handlers = {}) {
    return chatComposer.initComposer({
      container: makeContainer('idle'),
      tray,
      row: {
        innerHTML: '',
        hidden: true,
        children: [],
        appendChild(child) {
          this.children.push(child);
          return child;
        },
      },
      chatArea: { querySelectorAll: () => [] },
      inputField: null,
      handlers,
    });
  }

  it('offers the pin action only while context is attached', () => {
    expect(getContextActions({}).some((action) => action.id === 'pin-context')).toBe(false);
    expect(
      getContextActions({ hasSelectedText: true }).some((action) => action.id === 'pin-context')
    ).toBe(true);
    expect(
      getContextActions({ hasPageContext: true }).some((action) => action.id === 'pin-context')
    ).toBe(true);
    expect(
      getContextActions({ hasDocument: true }).some((action) => action.id === 'pin-context')
    ).toBe(true);
  });

  it('pins bounded sources, dedupes by identity, caps the list, and unpins one at a time', () => {
    const realDocument = globalThis.document;
    globalThis.document = makeFakeDocument();
    try {
      const tray = makeTray(makeElement('page-context-strip', true));
      const controller = makeController(tray);
      const page = {
        type: 'page_content',
        text: 'page body',
        metadata: { url: 'https://example.com/a' },
        label: 'Page',
      };
      const documentSource = { type: 'document', text: 'doc body', label: 'doc.txt' };
      expect(controller.getPinnedContexts()).toEqual([]);

      expect(controller.pinContexts([page, documentSource])).toBe(2);
      expect(controller.pinContexts([{ ...page, text: 'second copy' }])).toBe(0);
      expect(controller.pinContexts([{ type: 'selected_text', text: 'selection' }])).toBe(1);
      expect(controller.pinContexts([{ type: 'selected_text', text: 'over limit' }])).toBe(0);

      const pinned = controller.getPinnedContexts();
      expect(pinned).toHaveLength(3);
      expect(pinned[0].text).toBe('page body');
      expect(pinned[1].text).toBe('doc body');
      // Returned copies cannot mutate the composer's pin state.
      pinned[0].text = 'mutated';
      expect(controller.getPinnedContexts()[0].text).toBe('page body');

      const strip = tray.children.find((child) => child.id === 'pinned-context-strip');
      expect(strip.hidden).toBe(false);
      expect(strip.children).toHaveLength(3);

      expect(controller.unpinContext(pinned[1].sourceKey)).toBe(true);
      expect(controller.unpinContext('missing')).toBe(false);
      expect(controller.getPinnedContexts()).toHaveLength(2);
      expect(controller.clearPinnedContexts()).toBe(true);
      expect(controller.getPinnedContexts()).toEqual([]);
      expect(strip.hidden).toBe(true);
    } finally {
      globalThis.document = realDocument;
    }
  });

  it('keeps pins in memory only and bounds each pinned source', () => {
    const realDocument = globalThis.document;
    globalThis.document = makeFakeDocument();
    const storageSet = vi.fn();
    globalThis.chrome = { storage: { local: { set: storageSet, get: vi.fn() } } };
    try {
      const controller = makeController(makeTray());
      controller.pinContexts([
        {
          type: 'page_content',
          text: 'x'.repeat(100_000),
          metadata: { url: 'https://e.example/' },
        },
      ]);
      expect(controller.getPinnedContexts()[0].text.length).toBe(60_000);
      expect(storageSet).not.toHaveBeenCalled();
    } finally {
      globalThis.document = realDocument;
    }
  });

  it('routes the pin action to the handler', () => {
    const realDocument = globalThis.document;
    globalThis.document = makeFakeDocument();
    let called = 0;
    try {
      const row = {
        innerHTML: '',
        hidden: true,
        children: [],
        appendChild(child) {
          this.children.push(child);
          return child;
        },
      };
      const controller = chatComposer.initComposer({
        container: makeContainer('idle'),
        tray: makeTray(makeElement('page-context-strip', false)),
        row,
        chatArea: { querySelectorAll: () => [] },
        inputField: null,
        handlers: { onPinContext: () => (called += 1) },
      });
      controller.refresh();
      const chip = row.children.find((child) => child.textContent === 'Pin context');
      expect(chip).toBeDefined();
      chip.listeners.click.forEach((listener) => listener());
      expect(called).toBe(1);
    } finally {
      globalThis.document = realDocument;
    }
  });
});
