/** @fileoverview Inline dialog for saving one finished workflow as a custom */
/** @module ChatWorkflowSkillDialog */
import {
  MAX_WORKFLOW_DESCRIPTION_CHARS,
  MAX_WORKFLOW_INSTRUCTION_CHARS,
  containsWorkflowSecret,
} from './ChatWorkflowSkills.js';
import { el } from './ChatDom.js';
// prettier-ignore
export function openWorkflowSkillDialog({ host, draft, permissionPreview, procedurePreview = null, onSave, onRun } = {}) {
  if (!host || typeof document === 'undefined' || !draft) return null;
  host.querySelector?.('[data-workflow-skill-dialog]')?.remove();
  const section = el('section', {
    class: 'workflow-skill-dialog',
    'data-workflow-skill-dialog': 'true',
    role: 'dialog',
    'aria-label': 'Save workflow as skill',
  });
  section.appendChild(el('h2', { text: 'Save workflow as skill' }));
  const addLabeled = (labelText, field) => {
    section.appendChild(el('label', { class: 'workflow-skill-field' }, el('span', { text: labelText }), field));
    return field;
  };
  const nameInput = addLabeled('Name', el('input', { type: 'text', 'data-skill-name': 'true', maxlength: '64' }));
  nameInput.value = draft.name;
  const descriptionInput = addLabeled(
    'Description',
    el('input', {
      type: 'text',
      'data-skill-description': 'true',
      maxlength: String(MAX_WORKFLOW_DESCRIPTION_CHARS),
    })
  );
  descriptionInput.value = draft.description;
  const instructionsInput = addLabeled(
    'Instructions',
    el('textarea', {
      'data-skill-instructions': 'true',
      rows: '4',
      maxlength: String(MAX_WORKFLOW_INSTRUCTION_CHARS),
    })
  );
  instructionsInput.value = draft.instructions;
  let procedureToggle = null;
  if (procedurePreview) {
    const stepLabel = `${procedurePreview.stepCount} step${procedurePreview.stepCount === 1 ? '' : 's'}`;
    procedureToggle = el('input', {
      type: 'checkbox',
      'data-skill-include-procedure': 'true',
    });
    procedureToggle.checked = true;
    const stepList = el('ol', { class: 'workflow-skill-procedure-steps' });
    for (const step of procedurePreview.steps)
      stepList.appendChild(
        el('li', {
          text: `${step.tool} - ${step.label} (${step.riskClass} risk)${step.valueSlot ? ` - uses "${step.valueSlot.label}"` : ''}`,
        })
      );
    section.appendChild(
      el(
        'fieldset',
        { class: 'workflow-skill-procedure', 'data-skill-procedure': 'true' },
        el('legend', { text: 'Verified fast path' }),
        el('label', { class: 'workflow-skill-procedure-toggle' }, procedureToggle, el('span', { text: `Include verified fast path (${stepLabel})` })),
        el('p', {
          class: 'workflow-skill-capture-note',
          text: `Repeats the saved semantic steps on ${procedurePreview.origin}. It stores no input values, and high-risk steps still ask each time.`,
        }),
        stepList
      )
    );
  }
  const runInput = addLabeled(
    'Run input (optional, not saved)',
    el('input', {
      type: 'text',
      'data-skill-run-input': 'true',
      maxlength: String(MAX_WORKFLOW_INSTRUCTION_CHARS),
      placeholder: 'Extra text for this run only',
    })
  );
  section.appendChild(
    el('div', {
      class: 'workflow-skill-permissions',
      'data-skill-permissions': 'true',
      text: String(permissionPreview || ''),
    })
  );
  section.appendChild(
    el('p', {
      class: 'workflow-skill-capture-note',
      'data-skill-capture-note': 'true',
      text: procedurePreview
        ? 'The instruction text, tool names, and the verified fast path are saved. The fast path keeps semantic step labels only: no page text, input values, or approvals. Name and description are generated with URLs and credentials removed.'
        : 'The instruction text and tool names are saved. Name and description are generated with URLs and credentials removed. Page content, attachments, and approvals are not captured.',
    })
  );
  const secretWarning = el('p', {
    class: 'workflow-skill-error',
    'data-skill-secret-warning': 'true',
    text: 'This instruction looks like it contains a credential or secret. Remove it before saving; skills are stored as plain text.',
    hidden: 'hidden',
  });
  section.appendChild(secretWarning);
  const refreshSecretWarning = () => {
    secretWarning.hidden = containsWorkflowSecret(instructionsInput.value) ? false : 'hidden';
  };
  instructionsInput.addEventListener('input', refreshSecretWarning);
  refreshSecretWarning();
  const errorLine = el('p', {
    class: 'workflow-skill-error',
    'data-skill-error': 'true',
    hidden: 'hidden',
  });
  section.appendChild(errorLine);
  const saveButton = el('button', {
    type: 'button',
    class: 'ext-btn ext-btn--sm ext-btn--primary',
    'data-skill-save': 'true',
    text: 'Save',
  });
  const runButton = el('button', {
    type: 'button',
    class: 'ext-btn ext-btn--sm ext-btn--primary',
    'data-skill-save-run': 'true',
    text: 'Save & run',
  });
  const cancelButton = el('button', {
    type: 'button',
    class: 'ext-btn ext-btn--sm ext-btn--ghost',
    'data-skill-cancel': 'true',
    text: 'Cancel',
  });
  section.appendChild(el('div', { class: 'workflow-skill-actions' }, saveButton, runButton, cancelButton));
  let busy = false;
  const getDraft = () => ({
    name: String(nameInput.value || '').trim(),
    description: String(descriptionInput.value || '').trim(),
    instructions: String(instructionsInput.value || '').trim(),
    tools: Array.isArray(draft.tools) ? [...draft.tools] : [],
    includeProcedure: procedureToggle ? procedureToggle.checked === true : false,
  });
  const showError = (message) => {
    errorLine.textContent = String(message || '');
    errorLine.hidden = errorLine.textContent ? false : 'hidden';
  };
  const setBusy = (next) => {
    busy = next;
    for (const button of [saveButton, runButton, cancelButton]) button.disabled = next;
  };
  const close = () => {
    if (typeof section.remove === 'function') section.remove();
  };
  const submit = async (runAfter) => {
    if (busy) return;
    showError('');
    setBusy(true);
    try {
      const current = getDraft();
      const result = await onSave?.(current);
      if (!result || result.success !== true) {
        showError(result?.error || 'The skill could not be saved.');
        return;
      }
      close();
      if (runAfter) await onRun?.(current, result, String(runInput.value || '').trim());
    } catch (error) {
      showError(error?.message || 'The skill could not be saved.');
    } finally {
      setBusy(false);
    }
  };
  saveButton.addEventListener('click', () => void submit(false));
  runButton.addEventListener('click', () => void submit(true));
  cancelButton.addEventListener('click', close);
  host.appendChild(section);
  nameInput.focus?.();
  return { close, getDraft, showError };
}
