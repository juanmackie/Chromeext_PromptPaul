/** @fileoverview Composer-led chat UI primitives: context tray, quick-action row, */
/** @module ChatComposer */
import { RUN_STATES, isActiveRunState, isRunState } from '../utils/runState.js';
import { shouldGateActRetry } from './ChatRunRecovery.js';
import {
  contextSourceKey,
  MAX_PINNED_CONTEXTS,
  MAX_PINNED_CONTEXT_CHARS,
} from './ChatContextAssembly.js';
import { el, setHidden, setInputValue, setText, qs } from './ChatDom.js';
const TEXT_ACTIONS = [
  { id: 'analyze', label: 'Analyze', type: 'analyze' },
  { id: 'proofread', label: 'Proofread', type: 'mode', mode: 'proofread' },
  {
    id: 'explain',
    label: 'Explain',
    type: 'prompt',
    instruction: 'Explain this text in simple terms.',
    actionLabel: 'run Explain',
  },
];
const PAGE_ACTIONS = [
  { id: 'page-summary', label: 'Summary', type: 'mode', mode: 'summary' },
  { id: 'page-tldr', label: 'TL;DR', type: 'mode', mode: 'tldr' },
  { id: 'page-technical', label: 'Technical', type: 'mode', mode: 'technical' },
];
const STARTER_ACTIONS = [
  { id: 'page-summarize', label: 'Summarize page', type: 'page-summarize' },
  { id: 'ask-page', label: 'Ask about page', type: 'ask-page' },
  { id: 'act-page', label: 'Act on page', type: 'act-page' },
];
const DOCUMENT_STRIP_ID = 'document-strip';
const PINNED_STRIP_ID = 'pinned-context-strip';
const PIN_LABELS = {
  page_content: 'Page content',
  selected_text: 'Selected text',
  document: 'Attached document',
};
const DOCUMENT_DEFAULT_INSTRUCTION = 'Analyze this attached document.';
const MAX_VISIBLE_ACTIONS = 4;
const RECOVERY_OPTIONS = {
  [RUN_STATES.COMPLETE]: { retry: true, edit: true, continue: true, saveSkill: true },
  [RUN_STATES.ERROR]: { retry: true, edit: true, continue: false },
  [RUN_STATES.STOPPED]: { retry: true, edit: true, continue: false },
};
export function getContextState(tray, container) {
  const children = tray ? Array.from(tray.children || []) : [];
  const findHidden = (id) => (children.find((c) => c.id === id) || { hidden: true }).hidden;
  const runState = container?.dataset ? container.dataset.runState : RUN_STATES.IDLE;
  return {
    hasSelectedText: !findHidden('selected-text-strip'),
    hasPageContext: !findHidden('page-context-strip'),
    hasMedia: !findHidden('attachment-strip'),
    hasDocument: !findHidden(DOCUMENT_STRIP_ID),
    runState: isRunState(runState) ? runState : RUN_STATES.IDLE,
    isActive: isActiveRunState(runState),
  };
}
// prettier-ignore
export function getContextActions(state, siteActions = []) {
  const actions = [];
  const hasSelectedText = Boolean(state?.hasSelectedText);
  const hasPageContext = Boolean(state?.hasPageContext);
  const hasMedia = Boolean(state?.hasMedia);
  const hasDocument = Boolean(state?.hasDocument);
  if (hasSelectedText) actions.push(...TEXT_ACTIONS);
  if (hasPageContext) actions.push(...PAGE_ACTIONS);
  if (hasPageContext && Array.isArray(siteActions)) actions.push(...siteActions);
  if (hasSelectedText || hasPageContext || hasDocument) actions.push({ id: 'pin-context', label: 'Pin context', type: 'pin-context' });
  if (!hasSelectedText && !hasPageContext && !hasMedia && !hasDocument) actions.push(...STARTER_ACTIONS);
  return actions;
}
const isSummaryIntent = (action) =>
  Boolean(action) && /summar|tldr|tl;dr/i.test(`${action.id || ''} ${action.label || ''}`);
const isSitePrimary = (action) =>
  Boolean(action && action.type === 'site' && action.primary !== false);
const isDistinctiveSitePrimary = (action) => isSitePrimary(action) && !isSummaryIntent(action);
const isDuplicateSummaryCandidate = (action) => {
  if (!action || !isSummaryIntent(action)) return false;
  return !(action.type === 'site' && action.primary === false);
};
function selectVisibleIndices(all, limit) {
  const cap = Math.max(0, limit);
  if (!all.some(isDistinctiveSitePrimary)) return all.map((_, index) => index).slice(0, cap);
  const visible = [];
  const seen = new Set();
  const take = (index) => {
    if (index != null && index >= 0 && !seen.has(index) && visible.length < cap) {
      seen.add(index);
      visible.push(index);
    }
  };
  all.forEach((action, index) => {
    if (isDistinctiveSitePrimary(action)) take(index);
  });
  take(all.findIndex((action) => isSitePrimary(action) && isSummaryIntent(action)));
  let hasSummary = visible.some((index) => isDuplicateSummaryCandidate(all[index]));
  all.forEach((action, index) => {
    if (seen.has(index)) return;
    if (hasSummary && isDuplicateSummaryCandidate(action)) return;
    take(index);
    if (isDuplicateSummaryCandidate(action)) hasSummary = true;
  });
  all.forEach((_, index) => take(index));
  return visible;
}
export function getQuickActions(state, siteActions = [], limit = MAX_VISIBLE_ACTIONS) {
  const all = getContextActions(state, siteActions);
  return selectVisibleIndices(all, limit).map((index) => all[index]);
}
export function getOverflowActions(state, siteActions = [], limit = MAX_VISIBLE_ACTIONS) {
  const all = getContextActions(state, siteActions);
  const visible = new Set(selectVisibleIndices(all, limit));
  return all.filter((_, index) => !visible.has(index));
}
export function isTrayVisible(tray) {
  if (!tray || !tray.children) return false;
  return Array.from(tray.children).some((child) => !child.hidden);
}
// prettier-ignore
export function createConversationController({ button, isBusy, getConfig, stop, resetHermes, clearLocal, onError }) {
  async function refresh() {
    if (!button) return;
    try {
      const config = await getConfig();
      if (!isBusy()) button.textContent = config?.provider === 'hermes' ? 'New chat' : 'Clear';
    } catch (_) {
      if (!isBusy()) button.textContent = 'Clear';
    }
  }
  async function handleClick() {
    if (isBusy()) {
      await stop();
      return;
    }
    try {
      const config = await getConfig();
      if (config?.provider === 'hermes') await resetHermes(config.profileId);
      clearLocal();
      await refresh();
    } catch (error) {
      if (typeof onError === 'function') onError(error);
    }
  }
  return { refresh, handleClick };
}
export function getLastUserPrompt(chatArea) {
  if (!chatArea || typeof chatArea.querySelectorAll !== 'function') return null;
  const userMessages = chatArea.querySelectorAll('.user-message');
  if (userMessages.length === 0) return null;
  const last = userMessages[userMessages.length - 1];
  if (last.dataset && last.dataset.prompt) return last.dataset.prompt;
  return (last.textContent || '').replace(/^You:\s*/, '').trim() || null;
}
export function getLastUserRequest(chatArea) {
  if (!chatArea || typeof chatArea.querySelectorAll !== 'function') return undefined;
  const userMessages = chatArea.querySelectorAll('.user-message');
  return userMessages.length ? userMessages[userMessages.length - 1].requestIdentity : undefined;
}
export function buildUserRequestIdentity(promptRequest) {
  const instruction =
    typeof promptRequest === 'string' ? promptRequest : promptRequest?.instruction;
  const text = String(instruction || '').trim();
  return text ? { instruction: text } : null;
}
export function getLastAssistantBubble(chatArea) {
  if (!chatArea || typeof chatArea.querySelectorAll !== 'function') return null;
  const bubbles = chatArea.querySelectorAll('.message.llm-message');
  return bubbles.length ? bubbles[bubbles.length - 1] : null;
}
export function ensureStopButton(bubble, onStop) {
  if (typeof document === 'undefined') return;
  if (!bubble || typeof bubble.querySelector !== 'function') return;
  if (bubble.querySelector('[data-inline-stop]')) return;
  bubble.appendChild(
    el('button', {
      type: 'button',
      dataset: { inlineStop: 'true' },
      className: 'ext-btn ext-btn--sm ext-btn--destructive inline-stop-btn',
      text: 'Stop',
      title: 'Stop generating',
      on: { click: () => typeof onStop === 'function' && onStop() },
    })
  );
}
export function ensureRecoveryRow(messageDiv, options, handlers, chatArea, actOutcome = null) {
  if (typeof document === 'undefined') return;
  if (!messageDiv || typeof messageDiv.querySelector !== 'function') return;
  if (messageDiv.querySelector('[data-recovery-row]')) return;
  const row = el('div', {
    className: 'message-actions',
    dataset: { recoveryRow: 'true' },
    role: 'group',
    'aria-label': 'Response actions',
  });
  const addButton = (label, title, onClick) =>
    row.appendChild(
      el('button', {
        type: 'button',
        className: 'ext-btn ext-btn--sm ext-btn--ghost',
        text: label,
        title,
        on: { click: onClick },
      })
    );
  const instruction = getLastUserPrompt(chatArea);
  const request = getLastUserRequest(chatArea);
  if (options.retry !== false) {
    if (shouldGateActRetry(actOutcome))
      addButton('Re-inspect first', 'Inspect the page before continuing', () => {
        if (typeof handlers.onActFreshInspection === 'function')
          handlers.onActFreshInspection(actOutcome);
      });
    else
      addButton('Retry', 'Re-run the original request', () => {
        if (typeof handlers.onPrompt !== 'function') return;
        handlers.onPrompt(request ? { instruction, request } : instruction, 'retry');
      });
  }
  if (options.edit !== false)
    addButton('Edit', 'Edit the original request and resend', () => {
      if (typeof handlers.onEdit === 'function') handlers.onEdit(instruction, request);
    });
  if (options.continue === true)
    addButton('Continue', 'Continue from the last response', () => {
      if (typeof handlers.onPrompt === 'function') handlers.onPrompt('Continue', 'continue');
    });
  if (options.saveSkill === true && typeof handlers.onSaveSkill === 'function')
    addButton('Save as skill', 'Save this workflow as a reusable skill', () => {
      handlers.onSaveSkill(instruction, request, messageDiv?.dataset?.runId || null);
    });
  messageDiv.appendChild(row);
}
function normalizePendingDocument(doc) {
  if (!doc || typeof doc !== 'object') return null;
  const name = String(doc.name || '').trim();
  const text = typeof doc.text === 'string' ? doc.text : '';
  if (!name || !text.trim()) return null;
  return {
    name,
    text,
    truncated: Boolean(doc.truncated),
    lineCount: Number.isFinite(doc.lineCount) ? doc.lineCount : null,
    instruction: String(doc.instruction || DOCUMENT_DEFAULT_INSTRUCTION),
  };
}
// prettier-ignore
export function resolveDocumentDrop(plans) {
  const documents = (Array.isArray(plans) ? plans : []).filter((plan) => plan && plan.kind === 'document');
  if (documents.length === 0) return { attach: null, limitMessage: null };
  const first = documents[0];
  const attach = normalizePendingDocument({
    name: first.preview && first.preview.name,
    text: first.text,
    truncated: first.preview && first.preview.truncated,
    lineCount: first.preview && first.preview.lineCount,
    instruction: first.instruction,
  });
  if (!attach) return { attach: null, limitMessage: null };
  if (documents.length <= 1) return { attach, limitMessage: null };
  const skipped = documents
    .slice(1)
    .map((plan) => (plan.preview && plan.preview.name) || 'document')
    .join(', ');
  return {
    attach,
    limitMessage:
      `Only one document can be attached at a time. Attached "${attach.name}"; skipped: ${skipped}. ` +
      'Remove the attached document and drop another file to replace it.',
  };
}
export function buildDocumentPromptRequest(instruction, doc) {
  const pending = normalizePendingDocument(doc);
  if (!pending) return null;
  return {
    instruction: String(instruction || '').trim() || pending.instruction,
    context: { type: 'document', text: pending.text, metadata: { name: pending.name } },
  };
}
// prettier-ignore
export function initComposer(options) {
  const { container, tray, row, chatArea, inputField, overflowMenu, handlers = {} } = options || {};
  let actEnabled = Boolean(options && options.actEnabled);
  let currentSiteActions = (options && options.siteActions) || [];
  let pendingDocument = null;
  let pendingDocumentConflict = null;
  let documentSentInRun = false;
  let pendingActCorrection = null;
  let actCorrectionStrip = null;
  let actCorrectionStripAttached = false;
  let pinnedContexts = [];
  let pinnedContextStrip = null;
  const callHandler = (name, ...args) => (typeof handlers[name] === 'function' ? handlers[name](...args) : undefined);
  function ensureActCorrectionStrip() {
    if (actCorrectionStrip || typeof document === 'undefined') return actCorrectionStrip;
    const cancel = el('button', {
      type: 'button',
      className: 'act-correction-cancel',
      dataset: { cancelActCorrection: 'true' },
      text: 'Cancel',
      'aria-label': 'Cancel changing the task',
      on: {
        click: () => {
          if (typeof handlers.onCancelActCorrection === 'function') handlers.onCancelActCorrection();
          else clearActCorrection();
        },
      },
    });
    actCorrectionStrip = el(
      'div',
      {
        id: 'act-correction-context',
        className: 'act-correction-context',
        dataset: { actCorrectionContext: 'true' },
      },
      el('span', { text: 'Previous task stopped - edit the instruction and send, or Cancel.' }),
      cancel
    );
    return actCorrectionStrip;
  }
  function prefillActCorrection({ instruction, runId } = {}) {
    if (!inputField) return false;
    pendingActCorrection = {
      instruction: String(instruction ?? '').slice(0, 4000),
      runId: String(runId || '').slice(0, 128),
    };
    const strip = ensureActCorrectionStrip();
    if (strip) {
      if (!actCorrectionStripAttached && typeof tray?.appendChild === 'function') {
        tray.appendChild(strip);
        actCorrectionStripAttached = true;
      }
      strip.hidden = false;
    }
    setInputValue(inputField, pendingActCorrection.instruction);
    inputField.focus();
    syncTrayVisibility();
    return true;
  }
  function clearActCorrection({ clearInput = true } = {}) {
    pendingActCorrection = null;
    if (actCorrectionStrip) {
      actCorrectionStrip.hidden = true;
      if (typeof actCorrectionStrip.remove === 'function') actCorrectionStrip.remove();
      actCorrectionStrip = null;
      actCorrectionStripAttached = false;
    }
    if (clearInput && inputField) setInputValue(inputField, '');
    syncTrayVisibility();
    return true;
  }
  function ensurePinnedContextStrip() {
    if (pinnedContextStrip || typeof document === 'undefined') return pinnedContextStrip;
    pinnedContextStrip = el('div', {
      id: PINNED_STRIP_ID,
      className: 'pinned-context-strip',
      dataset: { pinnedContextStrip: 'true' },
    });
    pinnedContextStrip.hidden = true;
    if (typeof tray?.appendChild === 'function') tray.appendChild(pinnedContextStrip);
    return pinnedContextStrip;
  }
  function unpinContext(sourceKey) {
    const key = String(sourceKey || '');
    const next = pinnedContexts.filter((pinned) => pinned.sourceKey !== key);
    if (next.length === pinnedContexts.length) return false;
    pinnedContexts = next;
    renderPinnedContexts();
    return true;
  }
  function renderPinnedContexts() {
    const strip = ensurePinnedContextStrip();
    if (!strip) return;
    strip.textContent = '';
    for (const pinned of pinnedContexts)
      strip.appendChild(
        el(
          'div',
          { className: 'pinned-context-chip', dataset: { pinnedContext: pinned.sourceKey } },
          el('span', { className: 'pinned-context-label', text: pinned.label }),
          el('button', {
            type: 'button',
            className: 'pinned-context-unpin',
            dataset: { unpinContext: pinned.sourceKey },
            text: '\u00d7',
            'aria-label': `Unpin ${pinned.label}`,
            title: 'Stop including this source in later requests',
            on: { click: () => unpinContext(pinned.sourceKey) },
          })
        )
      );
    strip.hidden = pinnedContexts.length === 0;
    syncTrayVisibility();
    refresh();
  }
  function pinContexts(entries) {
    let added = 0;
    for (const raw of Array.isArray(entries) ? entries : []) {
      if (pinnedContexts.length >= MAX_PINNED_CONTEXTS) break;
      if (!raw || typeof raw !== 'object') continue;
      const text = String(raw.text || '').slice(0, MAX_PINNED_CONTEXT_CHARS);
      if (!text.trim()) continue;
      const entry = {
        type: String(raw.type || 'page_content').slice(0, 32),
        text,
        metadata: raw.metadata && typeof raw.metadata === 'object' ? { ...raw.metadata } : null,
        label: String(raw.label || PIN_LABELS[raw.type] || 'Context').slice(0, 120),
        truncated: raw.truncated === true,
      };
      const sourceKey = contextSourceKey(entry);
      if (pinnedContexts.some((pinned) => pinned.sourceKey === sourceKey)) continue;
      pinnedContexts.push({ ...entry, sourceKey });
      added += 1;
    }
    if (added > 0) renderPinnedContexts();
    return added;
  }
  function clearPinnedContexts() {
    if (pinnedContexts.length === 0) return false;
    pinnedContexts = [];
    renderPinnedContexts();
    return true;
  }
  const getPinnedContexts = () =>
    pinnedContexts.map((pinned) => ({
      ...pinned,
      metadata: pinned.metadata ? { ...pinned.metadata } : null,
    }));
  const useMutationObserver = typeof MutationObserver === 'function' && container && typeof container.isConnected === 'boolean';
  let lastRenderedQuickActionState = null;
  let lastRenderedSiteActions = null;
  let lastRenderedActEnabled = null;
  function refresh() {
    syncTrayVisibility();
    const state = getContextState(tray, container);
    renderQuickActions(state);
    syncRunState(state);
  }
  const makeActionChip = (action) =>
    el('button', {
      type: 'button',
      className: 'ext-chip',
      text: action.label,
      title: action.title || action.label,
      on: { click: () => dispatchAction(action) },
    });
  function makeActIndicator(state) {
    if (!actEnabled || !state || state.isActive) return null;
    return el('button', {
      type: 'button',
      className: 'ext-chip ext-chip--act',
      text: 'Act: on',
      title: 'Page actions are on for this browser session. Click to disable.',
      'aria-pressed': 'true',
      on: { click: () => callHandler('onActPage') },
    });
  }
  function renderQuickActions(state) {
    if (!row || typeof document === 'undefined') return;
    const stateKey = JSON.stringify(state || {});
    if (stateKey === lastRenderedQuickActionState && currentSiteActions === lastRenderedSiteActions && actEnabled === lastRenderedActEnabled) return;
    lastRenderedQuickActionState = stateKey;
    lastRenderedSiteActions = currentSiteActions;
    lastRenderedActEnabled = actEnabled;
    if (state && state.isActive) {
      row.innerHTML = '';
      row.hidden = true;
      return;
    }
    const visible = getQuickActions(state, currentSiteActions);
    const overflow = getOverflowActions(state, currentSiteActions);
    row.innerHTML = '';
    if (visible.length > 0) row.appendChild(el('span', { className: 'quick-actions-label', text: 'Quick actions' }));
    for (const action of visible) row.appendChild(makeActionChip(action));
    const actIndicator = makeActIndicator(state);
    if (actIndicator) row.appendChild(actIndicator);
    row.hidden = visible.length === 0 && !actEnabled;
    renderOverflowActions(overflow);
  }
  function renderOverflowActions(overflow) {
    if (!overflowMenu || typeof document === 'undefined') return;
    let section = overflowMenu.querySelector('[data-context-overflow]');
    if (overflow.length === 0) {
      if (section) section.remove();
      return;
    }
    if (!section) {
      section = el(
        'section',
        { className: 'quick-actions-section', dataset: { contextOverflow: 'true' } },
        el('h2', { text: 'Context' }),
        el('div', { dataset: { contextOverflowChips: 'true' } })
      );
      overflowMenu.appendChild(section);
    }
    let chipContainer = section.querySelector('[data-context-overflow-chips]');
    if (!chipContainer) {
      chipContainer = el('div', { dataset: { contextOverflowChips: 'true' } });
      section.appendChild(chipContainer);
    }
    chipContainer.innerHTML = '';
    for (const action of overflow)
      chipContainer.appendChild(
        el('button', {
          type: 'button',
          className: 'quick-action-button quick-action-menu-item',
          text: action.label,
          title: action.title || action.label,
          dataset: { closeQuickActions: 'true' },
          on: { click: () => dispatchAction(action) },
        })
      );
  }
  function dispatchAction(action) {
    if (!action) return;
    const handlersByType = {
      analyze: () => callHandler('onAnalyze'),
      mode: () => callHandler('onMode', action.mode),
      prompt: () => callHandler('onPrompt', action.instruction, action.actionLabel || action.label),
      'page-summarize': () => callHandler('onPageSummary'),
      'ask-page': () => callHandler('onAskPage'),
      'act-page': () => callHandler('onActPage'),
      'pin-context': () => callHandler('onPinContext'),
    };
    if (handlersByType[action.type]) handlersByType[action.type]();
    else if (action.type === 'site' && typeof action.run === 'function') action.run();
  }
  function syncRunState(state) {
    if (!chatArea) return;
    if (state.isActive) {
      const bubble = getLastAssistantBubble(chatArea);
      if (bubble) ensureStopButton(bubble, handlers.onStop);
      return;
    }
    chatArea.querySelectorAll?.('[data-inline-stop]')?.forEach((button) => button.remove());
    const recoveryOptions = RECOVERY_OPTIONS[state.runState];
    if (!recoveryOptions) return;
    const bubble = getLastAssistantBubble(chatArea);
    if (!bubble) return;
    const actOutcome = typeof handlers.getRunActOutcome === 'function' ? handlers.getRunActOutcome(bubble?.dataset?.runId || null) : null;
    ensureRecoveryRow(bubble, recoveryOptions, handlers, chatArea, actOutcome);
  }
  function syncTrayVisibility() {
    if (!tray) return;
    const shouldHide = !isTrayVisible(tray);
    if (tray.hidden !== shouldHide) tray.hidden = shouldHide;
  }
  const findDocumentStrip = () => (tray && tray.children ? Array.from(tray.children).find((child) => child.id === DOCUMENT_STRIP_ID) || null : null);
  function renderPendingDocument() {
    const strip = findDocumentStrip();
    if (!strip) return;
    const titleEl = qs(strip, '#document-title');
    const detailsEl = qs(strip, '#document-details');
    const removeButton = qs(strip, '#document-remove-button');
    const conflictActions = qs(strip, '#document-conflict-actions');
    if (pendingDocumentConflict && pendingDocument) {
      setText(titleEl, 'Replace attached document?');
      setText(detailsEl, `"${pendingDocumentConflict.name}" will replace "${pendingDocument.name}".`);
      setHidden(conflictActions, false);
      setHidden(removeButton, true);
    } else if (pendingDocument) {
      const detailParts = [];
      if (Number.isFinite(pendingDocument.lineCount)) detailParts.push(`${pendingDocument.lineCount} line${pendingDocument.lineCount === 1 ? '' : 's'}`);
      if (pendingDocument.truncated) detailParts.push('truncated to fit the context budget');
      setText(titleEl, pendingDocument.name);
      setText(detailsEl, detailParts.length ? detailParts.join(', ') : 'Text document attached');
      setHidden(conflictActions, true);
      setHidden(removeButton, false);
    }
    strip.hidden = !(pendingDocument || pendingDocumentConflict);
    syncTrayVisibility();
    refresh();
  }
  function clearPendingDocument() {
    pendingDocument = null;
    pendingDocumentConflict = null;
    documentSentInRun = false;
    renderPendingDocument();
  }
  const observe = (target, key, options) => {
    if (!target) return;
    if (target[key]) target[key].disconnect();
    target[key] = new MutationObserver(refresh);
    target[key].observe(target, options);
  };
  if (useMutationObserver) {
    observe(container, '__ppRunStateObserver', {
      attributes: true,
      attributeFilter: ['data-run-state'],
    });
    observe(tray, '__ppContextObserver', {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['hidden'],
    });
  } else if (container && typeof container.addEventListener === 'function') container.addEventListener('data-run-state', refresh);
  const pageContextStrip = tray && Array.from(tray.children || []).find((child) => child.id === 'page-context-strip');
  const pageContextRemoveButton = qs(pageContextStrip, '#page-context-remove-button');
  if (pageContextRemoveButton && typeof handlers?.onDetachPage === 'function') pageContextRemoveButton.addEventListener('click', () => handlers.onDetachPage());
  const documentStrip = findDocumentStrip();
  const wireDocumentButton = (selector, handler) => {
    const button = qs(documentStrip, selector);
    if (button && typeof button.addEventListener === 'function') button.addEventListener('click', handler);
  };
  wireDocumentButton('#document-remove-button', () => clearPendingDocument());
  wireDocumentButton('#document-replace-button', () => {
    if (!pendingDocumentConflict) return;
    pendingDocument = pendingDocumentConflict;
    pendingDocumentConflict = null;
    renderPendingDocument();
  });
  wireDocumentButton('#document-keep-button', () => {
    pendingDocumentConflict = null;
    renderPendingDocument();
  });
  syncTrayVisibility();
  refresh();
  return {
    refresh,
    setPageContext(page) {
      const strip = tray && Array.from(tray.children || []).find((child) => child.id === 'page-context-strip');
      if (!strip) return;
      const details = qs(strip, '#page-context-details');
      const titleEl = qs(strip, '.attachment-title');
      if (page) {
        setText(titleEl, page.title || 'Page content');
        const type = page.type || 'Page content';
        if (details) {
          const trunc = page.truncated === true;
          const base = String(page.details || page.url || '')
            .replace(/\s*\(trimmed\)\s*/gi, '')
            .trim();
          const parts = [];
          if (type && type !== 'Page content') parts.push(type);
          if (base) parts.push(base);
          details.textContent = `${parts.join(' · ')}${trunc ? ' · trimmed to fit context budget' : ''}`.trim();
        }
        strip.hidden = false;
      } else {
        strip.hidden = true;
        setText(details, '');
        setText(titleEl, 'Page content');
      }
      syncTrayVisibility();
      refresh();
    },
    setSiteActions(actions) {
      currentSiteActions = Array.isArray(actions) ? actions : [];
      lastRenderedSiteActions = null;
      refresh();
    },
    setActEnabled(enabled) {
      const next = Boolean(enabled);
      if (next !== actEnabled) {
        actEnabled = next;
        refresh();
      }
    },
    setPendingDocument(doc) {
      const next = normalizePendingDocument(doc);
      if (!next) return;
      if (pendingDocument) pendingDocumentConflict = next;
      else pendingDocument = next;
      renderPendingDocument();
    },
    getPendingDocument: () => pendingDocument,
    clearPendingDocument,
    prefillActCorrection,
    getActCorrection: () => pendingActCorrection,
    clearActCorrection,
    pinContexts,
    getPinnedContexts,
    unpinContext,
    clearPinnedContexts,
    beginDocumentSend() {
      if (pendingDocument) documentSentInRun = true;
    },
    finishDocumentSend() {
      if (!documentSentInRun) return;
      documentSentInRun = false;
      if (pendingDocument || pendingDocumentConflict) {
        pendingDocument = null;
        pendingDocumentConflict = null;
        renderPendingDocument();
      }
    },
    cancelDocumentSend() {
      documentSentInRun = false;
    },
  };
}
export const chatComposer = {
  initComposer,
  getContextState,
  getContextActions,
  getQuickActions,
  getOverflowActions,
  createConversationController,
  getLastUserPrompt,
  getLastUserRequest,
  getLastAssistantBubble,
  ensureStopButton,
  ensureRecoveryRow,
  resolveDocumentDrop,
  buildDocumentPromptRequest,
  buildUserRequestIdentity,
};
