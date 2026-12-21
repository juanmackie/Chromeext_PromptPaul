/**
 * @fileoverview Inline preview for a saved Act procedure. It shows the origin,
 * the semantic steps, and one input per value slot, then lets the user run the
 * fast path or fall back to a normal model run. It never receives raw page text
 * or a stored value: slot values live only in the input fields until the run
 * starts.
 * @module ChatProcedurePreview
 */

function makeElement(documentRef, tag, attributes = {}) {
  const element = documentRef.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) {
    if (name === 'text') element.textContent = value;
    else element.setAttribute(name, value);
  }
  return element;
}

/**
 * Open the fast-path preview inside `host`.
 * @param {object} options
 * @param {HTMLElement} options.host Element that receives the card.
 * @param {{
 *   origin: string,
 *   stepCount: number,
 *   hasHighRisk: boolean,
 *   slots: Array<{key: string, label: string, sensitive: boolean}>,
 *   steps: Array<{index: number, tool: string, label: string, riskClass: string, valueSlot: object|null}>,
 * }} options.preview Value-free summary from the Act procedure codec.
 * @param {(values: object) => Promise<void>} [options.onRun] Run only the saved steps.
 * @param {() => Promise<void>} [options.onRunWithModel] Run the skill with the model.
 * @returns {{close: Function, getValues: Function}|null}
 */
export function openProcedurePreview({ host, preview, onRun, onRunWithModel } = {}) {
  if (!host || typeof document === 'undefined' || !preview) return null;
  host.querySelector?.('[data-procedure-preview]')?.remove();

  const section = makeElement(document, 'section', {
    class: 'procedure-preview',
    'data-procedure-preview': 'true',
    role: 'dialog',
    'aria-label': 'Verified fast path preview',
  });
  section.appendChild(makeElement(document, 'h2', { text: 'Verified fast path' }));
  section.appendChild(
    makeElement(document, 'p', {
      class: 'procedure-preview-origin',
      text: `${preview.stepCount} saved step${preview.stepCount === 1 ? '' : 's'} on ${preview.origin}.`,
    })
  );

  const stepList = makeElement(document, 'ol', { class: 'procedure-preview-steps' });
  for (const step of preview.steps) {
    stepList.appendChild(
      makeElement(document, 'li', {
        text: `${step.tool} - ${step.label} (${step.riskClass} risk)${
          step.valueSlot ? ` - uses "${step.valueSlot.label}"` : ''
        }`,
      })
    );
  }
  section.appendChild(stepList);

  const inputs = new Map();
  let hasSensitiveSlot = false;
  if (preview.slots.length > 0) {
    const slots = makeElement(document, 'div', { class: 'procedure-preview-slots' });
    for (const slot of preview.slots) {
      if (slot.sensitive) {
        hasSensitiveSlot = true;
        slots.appendChild(
          makeElement(document, 'p', {
            class: 'procedure-preview-note',
            text: `"${slot.label}" is sensitive and is never stored. This fast path cannot run it.`,
          })
        );
        continue;
      }
      const label = makeElement(document, 'label', { class: 'procedure-preview-field' });
      label.appendChild(makeElement(document, 'span', { text: slot.label }));
      const input = makeElement(document, 'input', {
        type: 'text',
        maxlength: '2000',
        autocomplete: 'off',
        spellcheck: 'false',
        'data-procedure-slot': slot.key,
      });
      label.appendChild(input);
      inputs.set(slot.key, input);
      slots.appendChild(label);
    }
    section.appendChild(slots);
  }

  section.appendChild(
    makeElement(document, 'p', {
      class: 'procedure-preview-note',
      text: preview.hasHighRisk
        ? 'High-risk steps still ask for confirmation. Act is enabled for this run only; if a step cannot be verified, Paul continues from there.'
        : 'Each step keeps the normal Act policy checks and receipts. Act is enabled for this run only; if a step cannot be verified, Paul continues from there.',
    })
  );

  const actions = makeElement(document, 'div', { class: 'procedure-preview-actions' });
  const runButton = makeElement(document, 'button', {
    type: 'button',
    class: 'ext-btn ext-btn--sm ext-btn--primary',
    'data-procedure-run': 'true',
    text: 'Run fast path',
  });
  runButton.disabled = hasSensitiveSlot;
  const modelButton = makeElement(document, 'button', {
    type: 'button',
    class: 'ext-btn ext-btn--sm ext-btn--ghost',
    'data-procedure-run-model': 'true',
    text: 'Run with Paul',
  });
  const cancelButton = makeElement(document, 'button', {
    type: 'button',
    class: 'ext-btn ext-btn--sm ext-btn--ghost',
    'data-procedure-cancel': 'true',
    text: 'Cancel',
  });
  actions.append(runButton, modelButton, cancelButton);
  section.appendChild(actions);

  let busy = false;
  // Every stored slot is required by at least one step, and the Act executor
  // rejects an empty input, so an empty field would only start a doomed run.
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
  // A dialog takes focus. The first slot is the next thing to fill; without
  // slots the primary action is.
  (inputs.values().next().value || runButton).focus?.();
  return { close, getValues };
}
