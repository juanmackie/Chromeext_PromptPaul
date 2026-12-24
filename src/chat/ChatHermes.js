/** @fileoverview Hermes approval card rendering for the side panel. */
/** @module ChatHermes */
import { el } from './ChatDom.js';
const DECISION_LABELS = {
  once: 'Allowed once',
  session: 'Allowed for this session',
  always: 'Always allowed',
  deny: 'Denied',
  stopped: 'Stopped',
  complete: 'Closed when the run completed',
  error: 'Closed because the run failed',
  aborted: 'Closed because the run stopped',
};
const CHOICE_BUTTONS = [
  ['once', 'Allow once', 'btn btn-primary btn-sm'],
  ['session', 'Allow this session', 'btn btn-outline-primary btn-sm'],
  ['always', 'Always allow', 'btn btn-outline-warning btn-sm'],
  ['deny', 'Deny', 'btn btn-outline-secondary btn-sm'],
];
// prettier-ignore
function findHermesApproval(chatArea, approvalId) {
  if (!chatArea || !approvalId) return null;
  return Array.from(chatArea.querySelectorAll('[data-hermes-approval]')).find((entry) => entry.dataset.hermesApproval === approvalId);
}
function settleCard(card, state) {
  if (!card) return null;
  card.dataset.decision = state;
  card.dataset.state = 'settled';
  card.setAttribute('aria-label', `Hermes approval: ${DECISION_LABELS[state] || state}`);
  card.querySelectorAll('button').forEach((button) => {
    button.disabled = true;
  });
  let status = card.querySelector('[data-hermes-approval-status]');
  if (!status) {
    status = el('span', {
      dataset: { hermesApprovalStatus: 'true' },
      className: 'text-muted',
    });
    card.appendChild(status);
  }
  status.textContent = DECISION_LABELS[state] || 'Hermes approval settled.';
  return card;
}
export function settleHermesApproval(chatArea, event) {
  return settleCard(findHermesApproval(chatArea, event?.approvalId), event?.choice || 'deny');
}
export function settleHermesApprovals(chatArea, state) {
  if (!chatArea || typeof chatArea.querySelectorAll !== 'function') return 0;
  let count = 0;
  chatArea.querySelectorAll('[data-hermes-approval]').forEach((card) => {
    if (card.dataset.state !== 'settled') {
      settleCard(card, state);
      count += 1;
    }
  });
  return count;
}
// prettier-ignore
export function renderHermesApproval(chatArea, event, onDecision, onStop) {
  if (!chatArea || !event?.approvalId) return null;
  const existing = findHermesApproval(chatArea, event.approvalId);
  if (existing) return existing;
  const buttons = [];
  const disableChoices = () => buttons.forEach((entry) => (entry.disabled = true));
  const controls = el('div', { className: 'page-action-confirmation-controls' });
  const choices = CHOICE_BUTTONS.filter(([choice]) => !Array.isArray(event.choices) || event.choices.length === 0 || event.choices.includes(choice));
  for (const [choice, label, className] of choices) {
    const button = el('button', {
      type: 'button',
      className,
      text: label,
      on: {
        click: () => {
          disableChoices();
          card.dataset.decision = choice;
          onDecision?.(choice);
        },
      },
    });
    buttons.push(button);
    controls.appendChild(button);
  }
  const stopButton = el('button', {
    type: 'button',
    className: 'btn btn-outline-danger btn-sm',
    text: 'Stop',
    on: {
      click: () => {
        disableChoices();
        stopButton.disabled = true;
        card.dataset.decision = 'stopped';
        onStop?.();
      },
    },
  });
  controls.appendChild(stopButton);
  const card = el(
    'div',
    {
      className: 'message system-message page-action-confirmation',
      dataset: { hermesApproval: event.approvalId },
      role: 'alertdialog',
      'aria-live': 'assertive',
    },
    el('strong', { text: 'Hermes approval needed' }),
    el('p', {
      text: String(event.summary || 'Hermes wants to run an approved operation.').slice(0, 800),
    }),
    controls
  );
  chatArea.appendChild(card);
  chatArea.scrollTop = chatArea.scrollHeight;
  return card;
}
