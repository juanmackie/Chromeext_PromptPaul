/** @fileoverview Guards the Notch selectionchange probe against text materialization. */
import fs from 'node:fs';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

const SOURCE = fs.readFileSync(new URL('../content_script_notch.js', import.meta.url), 'utf8');

function extractFunction(source, name) {
  const marker = `function ${name}(`;
  const start = source.indexOf(marker);
  if (start < 0) throw new Error(`Missing function ${name} in content_script_notch.js`);
  let cursor = start + marker.length - 1;
  let parens = 0;
  for (; cursor < source.length; cursor += 1) {
    const ch = source[cursor];
    if (ch === '(') parens += 1;
    else if (ch === ')') {
      parens -= 1;
      if (parens === 0) {
        cursor += 1;
        break;
      }
    }
  }
  const bodyStart = source.indexOf('{', cursor);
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

function extractConstant(source, name) {
  const match = source.match(new RegExp(`const ${name}\\s*=\\s*([^;]+);`));
  if (!match) throw new Error(`Missing constant ${name} in content_script_notch.js`);
  return match[0];
}

function makeSelection({ rangeCount = 0, isCollapsed = true, text = '' } = {}) {
  return { rangeCount, isCollapsed, toString: vi.fn(() => text) };
}

function loadRuntime({ selection = null } = {}) {
  const hint = { textContent: '' };
  const button = {
    disabled: false,
    querySelector: (selector) => (selector === '.notch-action-hint' ? hint : null),
  };
  const shadow = {
    querySelector: (selector) =>
      selector === '[data-notch-action="explainSelection"]' ? button : null,
  };
  const getSelection = vi.fn(() => selection);
  const sendMessage = vi.fn((payload, callback) => callback?.({ success: true }));
  const sandbox = {
    window: { getSelection, removeEventListener: vi.fn() },
    document: { removeEventListener: vi.fn() },
    shadow,
    host: null,
    expanded: false,
    collapseTimer: null,
    dragClickResetTimer: null,
    dragClickSuppressed: false,
    actEnabled: false,
    dragState: null,
    notchResizeObserver: null,
    hint,
    button,
    getSelection,
    sendMessage,
    setFeedback: vi.fn(),
    setExpanded: vi.fn(),
    reportRuntimeError: vi.fn(),
    cancelDictation: vi.fn(),
    removeNotchDragListeners: vi.fn(),
    handleViewportResize: vi.fn(),
    handleDocumentClick: vi.fn(),
    handleDocumentKeydown: vi.fn(),
    clearTimeout,
    chrome: { runtime: { lastError: null, sendMessage } },
  };
  vm.createContext(sandbox);
  vm.runInContext(
    [
      extractConstant(SOURCE, 'MAX_SELECTION_CHARS'),
      extractFunction(SOURCE, 'getSelectedText'),
      extractFunction(SOURCE, 'hasPageSelection'),
      extractFunction(SOURCE, 'updateSelectionState'),
      extractFunction(SOURCE, 'sendAction'),
      extractFunction(SOURCE, 'destroy'),
      'globalThis.runtime = { getSelectedText, hasPageSelection, updateSelectionState, sendAction, destroy };',
    ].join('\n'),
    sandbox,
    { filename: 'content_script_notch.js' }
  );
  return { ...sandbox, ...sandbox.runtime };
}

describe('Notch selectionchange handling', () => {
  it('registers the lightweight state handler and never materializes text there', () => {
    expect(SOURCE).toContain("document.addEventListener('selectionchange', updateSelectionState)");
    expect(extractFunction(SOURCE, 'updateSelectionState')).not.toContain('getSelectedText');
  });

  it('enables Explain for a live selection without calling selection.toString', () => {
    const selection = makeSelection({ rangeCount: 1, isCollapsed: false, text: 'a'.repeat(5e6) });
    const runtime = loadRuntime({ selection });
    runtime.updateSelectionState();
    expect(selection.toString).not.toHaveBeenCalled();
    expect(runtime.button.disabled).toBe(false);
    expect(runtime.hint.textContent).toBe('Use the text currently selected on this page');
  });

  it('keeps Explain disabled for missing or collapsed selections without reading text', () => {
    for (const selection of [
      null,
      makeSelection(),
      makeSelection({ rangeCount: 1, isCollapsed: true }),
    ]) {
      const runtime = loadRuntime({ selection });
      runtime.updateSelectionState();
      if (selection) expect(selection.toString).not.toHaveBeenCalled();
      expect(runtime.button.disabled).toBe(true);
      expect(runtime.hint.textContent).toBe('Select text to enable');
    }
  });

  it('stays O(1) across 300 selectionchange events on a multi-megabyte selection', () => {
    const selection = makeSelection({ rangeCount: 1, isCollapsed: false, text: 'x'.repeat(5e6) });
    const runtime = loadRuntime({ selection });
    for (let index = 0; index < 300; index += 1) runtime.updateSelectionState();
    expect(selection.toString).not.toHaveBeenCalled();
    expect(runtime.getSelection).toHaveBeenCalledTimes(300);
    expect(runtime.button.disabled).toBe(false);
  });

  it('still trims and bounds the text when getSelectedText is needed', () => {
    const selection = makeSelection({
      rangeCount: 1,
      isCollapsed: false,
      text: `  ${'y'.repeat(30_000)}  `,
    });
    const runtime = loadRuntime({ selection });
    const text = runtime.getSelectedText();
    expect(text).toHaveLength(20_000);
    expect(text.startsWith('yy')).toBe(true);
    expect(selection.toString).toHaveBeenCalledTimes(1);
  });

  it('reads the selection only when sendAction actually sends it', () => {
    const selection = makeSelection({
      rangeCount: 1,
      isCollapsed: false,
      text: 'Selected passage',
    });
    const runtime = loadRuntime({ selection });
    runtime.updateSelectionState();
    expect(selection.toString).not.toHaveBeenCalled();
    runtime.sendAction('explainSelection');
    expect(selection.toString).toHaveBeenCalledTimes(1);
    expect(runtime.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'notchAction',
        notchAction: 'explainSelection',
        selectedText: 'Selected passage',
      }),
      expect.any(Function)
    );
    expect(runtime.setFeedback).not.toHaveBeenCalledWith('Select text first.', expect.anything());
  });

  it('enables the button for a whitespace-only selection then rejects it at send time', () => {
    const selection = makeSelection({ rangeCount: 1, isCollapsed: false, text: '   \n\t ' });
    const runtime = loadRuntime({ selection });
    runtime.updateSelectionState();
    expect(runtime.button.disabled).toBe(false);
    runtime.sendAction('explainSelection');
    expect(runtime.setFeedback).toHaveBeenCalledWith('Select text first.', 'error');
    expect(runtime.sendMessage).not.toHaveBeenCalled();
  });

  it('detaches the same selectionchange handler on destroy', () => {
    const runtime = loadRuntime({ selection: makeSelection() });
    runtime.destroy();
    expect(runtime.document.removeEventListener).toHaveBeenCalledWith(
      'selectionchange',
      runtime.updateSelectionState
    );
  });
});
