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
