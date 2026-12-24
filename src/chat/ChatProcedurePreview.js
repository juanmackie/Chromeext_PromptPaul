/** @fileoverview Inline preview for a saved Act procedure: origin, semantic */
/** @module ChatProcedurePreview */
import { el } from './ChatDom.js';
// prettier-ignore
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
    el('p', {
      class: 'procedure-preview-origin',
      text: `${preview.stepCount} saved step${preview.stepCount === 1 ? '' : 's'} on ${preview.origin}.`,
    })
  );
  const stepList = el('ol', { class: 'procedure-preview-steps' });
  for (const step of preview.steps)
    stepList.appendChild(
      el('li', {
        text: `${step.tool} - ${step.label} (${step.riskClass} risk)${step.valueSlot ? ` - uses "${step.valueSlot.label}"` : ''}`,
      })
    );
  section.appendChild(stepList);
  const inputs = new Map();
  let hasSensitiveSlot = false;
  if (preview.slots.length > 0) {
    const slots = el('div', { class: 'procedure-preview-slots' });
    for (const slot of preview.slots) {
      if (slot.sensitive) {
        hasSensitiveSlot = true;
        slots.appendChild(
          el('p', {
            class: 'procedure-preview-note',
            text: `"${slot.label}" is sensitive and is never stored. This fast path cannot run it.`,
          })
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
      slots.appendChild(el('label', { class: 'procedure-preview-field' }, el('span', { text: slot.label }), input));
    }
    section.appendChild(slots);
  }
  section.appendChild(
    el('p', {
      class: 'procedure-preview-note',
      text: preview.hasHighRisk
        ? 'High-risk steps still ask for confirmation. Act is enabled for this run only; if a step cannot be verified, Paul continues from there.'
        : 'Each step keeps the normal Act policy checks and receipts. Act is enabled for this run only; if a step cannot be verified, Paul continues from there.',
    })
  );
  const runButton = el('button', {
    type: 'button',
    class: 'ext-btn ext-btn--sm ext-btn--primary',
    'data-procedure-run': 'true',
    text: 'Run fast path',
  });
  runButton.disabled = hasSensitiveSlot;
  const modelButton = el('button', {
    type: 'button',
    class: 'ext-btn ext-btn--sm ext-btn--ghost',
    'data-procedure-run-model': 'true',
    text: 'Run with Paul',
  });
  const cancelButton = el('button', {
    type: 'button',
    class: 'ext-btn ext-btn--sm ext-btn--ghost',
    'data-procedure-cancel': 'true',
    text: 'Cancel',
  });
  section.appendChild(el('div', { class: 'procedure-preview-actions' }, runButton, modelButton, cancelButton));
  let busy = false;
  const hasAllValues = () => [...inputs.values()].every((input) => String(input.value ?? '').trim() !== '');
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
  runButton.addEventListener('click', async () => {
    if (busy) return;
    setBusy(true);
    close();
    try {
      await onRun?.(getValues());
    } finally {
      setBusy(false);
    }
  });
  modelButton.addEventListener('click', async () => {
    if (busy) return;
    setBusy(true);
    close();
    try {
      await onRunWithModel?.();
    } finally {
      setBusy(false);
    }
  });
  cancelButton.addEventListener('click', close);
  host.appendChild(section);
  refreshRunState();
  (inputs.values().next().value || runButton).focus?.();
  return { close, getValues };
}
