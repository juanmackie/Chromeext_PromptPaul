/** @fileoverview Inline preview for a saved Act procedure: origin, semantic */
/** @module ChatProcedurePreview */
import { formatProcedureStep } from './ChatWorkflowSkills.js';
import { actionBtn, divEl, el, pEl, spanEl } from './ChatDom.js';
export function openProcedurePreview({ host, preview, onRun, onRunWithModel } = {}) {
  if (!host || typeof document === 'undefined' || !preview) return null;
  host.querySelector?.('[data-procedure-preview]')?.remove();
  const section = el(
    'section',
    {
      class: 'procedure-preview',
      'data-procedure-preview': 'true',
      role: 'dialog',
      'aria-label': 'Verified fast path preview',
    },
    el('h2', { text: 'Verified fast path' }),
    pEl(
      `${preview.stepCount} saved step${preview.stepCount === 1 ? '' : 's'} on ${preview.origin}.`,
      'procedure-preview-origin'
    )
  );
  const stepList = el('ol', { class: 'procedure-preview-steps' });
  for (const step of preview.steps)
    stepList.appendChild(el('li', { text: formatProcedureStep(step) }));
  section.appendChild(stepList);
  const inputs = new Map();
  let hasSensitiveSlot = false;
  if (preview.slots.length > 0) {
    const slots = el('div', { class: 'procedure-preview-slots' });
    for (const slot of preview.slots) {
      if (slot.sensitive) {
        hasSensitiveSlot = true;
        slots.appendChild(
          pEl(
            `"${slot.label}" is sensitive and is never stored. This fast path cannot run it.`,
            'procedure-preview-note'
          )
        );
        continue;
      }
      const input = el('input', {
        type: 'text',
        maxlength: '2000',
        autocomplete: 'off',
        spellcheck: 'false',
        'data-procedure-slot': slot.key,
      });
      inputs.set(slot.key, input);
      slots.appendChild(
        el('label', { class: 'procedure-preview-field' }, spanEl(slot.label), input)
      );
    }
    section.appendChild(slots);
  }
  section.appendChild(
    pEl(
      preview.hasHighRisk
        ? 'High-risk steps still ask for confirmation. Act is enabled for this run only; if a step cannot be verified, Paul continues from there.'
        : 'Each step keeps the normal Act policy checks and receipts. Act is enabled for this run only; if a step cannot be verified, Paul continues from there.',
      'procedure-preview-note'
    )
  );
  const runButton = actionBtn('Run fast path', 'primary', null, { 'data-procedure-run': 'true' });
  runButton.disabled = hasSensitiveSlot;
  const modelButton = actionBtn('Run with Paul', 'ghost', null, {
    'data-procedure-run-model': 'true',
  });
  const cancelButton = actionBtn('Cancel', 'ghost', null, { 'data-procedure-cancel': 'true' });
  section.appendChild(divEl('procedure-preview-actions', runButton, modelButton, cancelButton));
  let busy = false;
  const hasAllValues = () =>
    [...inputs.values()].every((input) => String(input.value ?? '').trim() !== '');
  const refreshRunState = () => {
    runButton.disabled = busy || hasSensitiveSlot || !hasAllValues();
  };
  for (const input of inputs.values()) input.addEventListener('input', refreshRunState);
  const setBusy = (next) => {
    busy = next;
    modelButton.disabled = next;
    cancelButton.disabled = next;
    refreshRunState();
  };
  const close = () => {
    if (typeof section.remove === 'function') section.remove();
  };
  const getValues = () => {
    const values = {};
    for (const [key, input] of inputs) values[key] = String(input.value ?? '');
    return values;
  };
  const runAction = async (callback) => {
    if (busy) return;
    setBusy(true);
    close();
    try {
      await callback?.();
    } finally {
      setBusy(false);
    }
  };
  runButton.addEventListener('click', () => void runAction(() => onRun?.(getValues())));
  modelButton.addEventListener('click', () => void runAction(onRunWithModel));
  cancelButton.addEventListener('click', close);
  host.appendChild(section);
  refreshRunState();
  (inputs.values().next().value || runButton).focus?.();
  return { close, getValues };
}
export function openProcedureRepairCard({ host, repair, onUpdate, onDismiss } = {}) {
  if (!host || typeof document === 'undefined' || !repair?.skillName || !repair?.procedure)
    return null;
  host.querySelector?.('[data-procedure-repair]')?.remove();
  const removed = Array.isArray(repair.removedLabels) ? repair.removedLabels : [];
  const added = Array.isArray(repair.addedLabels) ? repair.addedLabels : [];
  const stepNum = Number.isInteger(repair.replacedFromIndex)
    ? repair.replacedFromIndex + 1
    : Number.isInteger(repair.failedStepIndex)
      ? repair.failedStepIndex + 1
      : 1;
  const section = el(
    'section',
    {
      class: 'procedure-preview',
      'data-procedure-repair': 'true',
      role: 'dialog',
      'aria-label': 'Update saved fast path',
    },
    el('h2', { text: 'Update fast path?' }),
    pEl(
      `Skill "${repair.skillName}" recovered from "${repair.reason || 'drift'}" at step ${stepNum} (${repair.removedCount ?? removed.length} replaced, ${repair.addedCount ?? added.length} verified).`,
      'procedure-preview-origin'
    )
  );
  if (removed.length > 0 || added.length > 0) {
    const list = el('ul', { class: 'procedure-preview-steps' });
    if (removed.length > 0)
      list.appendChild(el('li', { text: `Replaced: ${removed.join(' -> ')}` }));
    if (added.length > 0) list.appendChild(el('li', { text: `Verified: ${added.join(' -> ')}` }));
    section.appendChild(list);
  }
  section.appendChild(
    pEl(
      'Replaces only the saved fast path steps (no input values or page text). Nothing changes until you click Update.',
      'procedure-preview-note'
    )
  );
  const updateButton = actionBtn('Update fast path', 'primary', null, {
    'data-procedure-repair-update': 'true',
  });
  const dismissButton = actionBtn('Dismiss', 'ghost', null, {
    'data-procedure-repair-dismiss': 'true',
  });
  section.appendChild(divEl('procedure-preview-actions', updateButton, dismissButton));
  const close = () => {
    if (typeof section.remove === 'function') section.remove();
  };
  let busy = false;
  updateButton.addEventListener('click', () => {
    if (busy) return;
    busy = true;
    updateButton.disabled = true;
    dismissButton.disabled = true;
    Promise.resolve(onUpdate?.(repair))
      .then((ok) => {
        if (ok !== false) close();
        else {
          busy = false;
          updateButton.disabled = false;
          dismissButton.disabled = false;
        }
      })
      .catch(() => {
        busy = false;
        updateButton.disabled = false;
        dismissButton.disabled = false;
      });
  });
  dismissButton.addEventListener('click', () => {
    close();
    onDismiss?.(repair);
  });
  host.appendChild(section);
  updateButton.focus?.();
  return { close };
}
