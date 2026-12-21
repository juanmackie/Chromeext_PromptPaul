/**
 * @fileoverview Inline dialog for saving one finished workflow as a custom
 * skill. It edits only the name, description, and instruction text; the tool
 * list is a read-only permission preview. Nothing is captured from the page,
 * the conversation context, or earlier approvals, and credential-shaped text
 * is warned about and refused at save time.
 * @module ChatWorkflowSkillDialog
 */

import {
  MAX_WORKFLOW_DESCRIPTION_CHARS,
  MAX_WORKFLOW_INSTRUCTION_CHARS,
  containsWorkflowSecret,
} from './ChatWorkflowSkills.js';

function makeField(documentRef, tag, attributes = {}) {
  const element = documentRef.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) {
    if (name === 'text') element.textContent = value;
    else element.setAttribute(name, value);
  }
  return element;
}

/**
 * Open the save-as-skill dialog inside `host`.
 * @param {object} options
 * @param {HTMLElement} options.host Element that receives the dialog.
 * @param {{name:string,description:string,instructions:string,tools:Array<string>}} options.draft
 * @param {string} options.permissionPreview
 * @param {object|null} [options.procedurePreview] Value-free fast-path summary.
 * @param {(draft:object) => Promise<{success:boolean,error?:string,name?:string}>} options.onSave
 * @param {(draft:object, saved:object, runInput:string) => Promise<void>} [options.onRun] Called after a successful save.
 * @returns {{close:Function,getDraft:Function,showError:Function}|null}
 */
export function openWorkflowSkillDialog({
  host,
  draft,
  permissionPreview,
  procedurePreview = null,
  onSave,
  onRun,
} = {}) {
  if (!host || typeof document === 'undefined' || !draft) return null;
  host.querySelector?.('[data-workflow-skill-dialog]')?.remove();

  const section = makeField(document, 'section', {
    class: 'workflow-skill-dialog',
    'data-workflow-skill-dialog': 'true',
    role: 'dialog',
    'aria-label': 'Save workflow as skill',
  });
  section.appendChild(makeField(document, 'h2', { text: 'Save workflow as skill' }));

  const addLabeled = (labelText, field) => {
    const label = makeField(document, 'label', { class: 'workflow-skill-field' });
    label.appendChild(makeField(document, 'span', { text: labelText }));
    label.appendChild(field);
    section.appendChild(label);
    return field;
  };

  const nameInput = addLabeled(
    'Name',
    makeField(document, 'input', {
      type: 'text',
      'data-skill-name': 'true',
      maxlength: '64',
    })
  );
  nameInput.value = draft.name;
  const descriptionInput = addLabeled(
    'Description',
    makeField(document, 'input', {
      type: 'text',
      'data-skill-description': 'true',
      maxlength: String(MAX_WORKFLOW_DESCRIPTION_CHARS),
    })
  );
  descriptionInput.value = draft.description;
  const instructionsInput = addLabeled(
    'Instructions',
    makeField(document, 'textarea', {
      'data-skill-instructions': 'true',
      rows: '4',
      maxlength: String(MAX_WORKFLOW_INSTRUCTION_CHARS),
    })
  );
  instructionsInput.value = draft.instructions;

  let procedureToggle = null;
  if (procedurePreview) {
    const box = makeField(document, 'fieldset', {
      class: 'workflow-skill-procedure',
      'data-skill-procedure': 'true',
    });
    box.appendChild(makeField(document, 'legend', { text: 'Verified fast path' }));
    const toggleLabel = makeField(document, 'label', {
      class: 'workflow-skill-procedure-toggle',
    });
    procedureToggle = makeField(document, 'input', {
      type: 'checkbox',
      'data-skill-include-procedure': 'true',
    });
    procedureToggle.checked = true;
    toggleLabel.appendChild(procedureToggle);
    toggleLabel.appendChild(
      makeField(document, 'span', {
        text: `Include verified fast path (${procedurePreview.stepCount} step${procedurePreview.stepCount === 1 ? '' : 's'})`,
      })
    );
    box.appendChild(toggleLabel);
    box.appendChild(
      makeField(document, 'p', {
        class: 'workflow-skill-capture-note',
        text: `Repeats the saved semantic steps on ${procedurePreview.origin}. It stores no input values, and high-risk steps still ask each time.`,
      })
    );
    const stepList = makeField(document, 'ol', { class: 'workflow-skill-procedure-steps' });
    for (const step of procedurePreview.steps) {
      stepList.appendChild(
        makeField(document, 'li', {
          text: `${step.tool} - ${step.label} (${step.riskClass} risk)${
            step.valueSlot ? ` - uses "${step.valueSlot.label}"` : ''
          }`,
        })
      );
    }
    box.appendChild(stepList);
    section.appendChild(box);
  }

  // Per-run text is deliberately separate from the saved instructions: the
  // skill already carries its own instructions, so reusing them as the user
  // message would send the same instruction twice. It is never persisted.
  const runInput = addLabeled(
    'Run input (optional, not saved)',
    makeField(document, 'input', {
      type: 'text',
      'data-skill-run-input': 'true',
      maxlength: String(MAX_WORKFLOW_INSTRUCTION_CHARS),
      placeholder: 'Extra text for this run only',
    })
  );

  const permissions = makeField(document, 'div', {
    class: 'workflow-skill-permissions',
    'data-skill-permissions': 'true',
    text: String(permissionPreview || ''),
  });
  section.appendChild(permissions);
  section.appendChild(
    makeField(document, 'p', {
      class: 'workflow-skill-capture-note',
      'data-skill-capture-note': 'true',
      text: procedurePreview
        ? 'The instruction text, tool names, and the verified fast path are saved. The fast path keeps semantic step labels only: no page text, input values, or approvals. Name and description are generated with URLs and credentials removed.'
        : 'The instruction text and tool names are saved. Name and description are generated with URLs and credentials removed. Page content, attachments, and approvals are not captured.',
    })
  );
  const secretWarning = makeField(document, 'p', {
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

  const errorLine = makeField(document, 'p', {
    class: 'workflow-skill-error',
    'data-skill-error': 'true',
    hidden: 'hidden',
  });
  section.appendChild(errorLine);

  const actions = makeField(document, 'div', { class: 'workflow-skill-actions' });
  const saveButton = makeField(document, 'button', {
    type: 'button',
    class: 'ext-btn ext-btn--sm ext-btn--primary',
    'data-skill-save': 'true',
    text: 'Save',
  });
  const runButton = makeField(document, 'button', {
    type: 'button',
    class: 'ext-btn ext-btn--sm ext-btn--primary',
    'data-skill-save-run': 'true',
    text: 'Save & run',
  });
  const cancelButton = makeField(document, 'button', {
    type: 'button',
    class: 'ext-btn ext-btn--sm ext-btn--ghost',
    'data-skill-cancel': 'true',
    text: 'Cancel',
  });
  actions.append(saveButton, runButton, cancelButton);
  section.appendChild(actions);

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
