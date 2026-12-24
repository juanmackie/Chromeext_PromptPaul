/** @fileoverview Options UI for background-owned, bounded Act site policies. @module OptionsPageActions */
import * as policy from '../utils/pageActionSitePolicies.js';
import { escapeHtml } from '../utils/domSanitizer.js';
import { watchLocalStorageChanges } from './OptionsDom.js';
export function setupPageActionSitePolicies({ list, form, originInput, ruleInput, notify }) {
  let revision = 0;
  const showError = (error) => notify(error.message || 'Site policies could not be saved.', true);
  const update = async (origin, rule) => {
    const response = await chrome.runtime.sendMessage({
      action: 'setPageActionSitePolicy',
      origin,
      policy: rule,
    });
    if (!response?.success) throw new Error(response?.error || 'The site policy was not saved.');
    revision += 1;
    render(response.policies);
    notify(
      'New blocks and removed allowances apply to active runs; new allowances and removed blocks apply to new runs. High-risk actions always require approval.'
    );
  };
  const render = (policies = {}) => {
    list.replaceChildren();
    const normalized = policy.normalizePageActionSitePolicies(policies);
    if (!normalized.valid) {
      list.textContent =
        'Site policies could not be loaded. Restore a valid backup to repair them.';
      throw new Error(normalized.error);
    }
    const entries = Object.entries(normalized.value);
    if (!entries.length) {
      list.textContent = 'No site policies. Default approvals apply.';
      return;
    }
    list.innerHTML = entries
      .map(([origin, rule]) => {
        const attr = escapeHtml(origin);
        const label = rule === 'block' ? 'Blocked' : 'Allow low-risk actions';
        const block =
          rule !== 'block'
            ? ` <button class="btn btn-outline-secondary btn-sm" type="button" data-origin="${attr}" data-policy="block" aria-label="Block ${attr}">Block</button>`
            : '';
        return `<div class="d-flex gap-2 flex-wrap align-items-center mb-2"><span class="text-break mw-100">${attr} — ${label}</span>${block} <button class="btn btn-outline-secondary btn-sm" type="button" data-origin="${attr}" aria-label="Remove ${attr}">Remove</button></div>`;
      })
      .join('');
  };
  const refresh = async () => {
    const current = ++revision;
    const stored = await chrome.storage.local.get([policy.PAGE_ACTION_SITE_POLICY_KEY]);
    if (current === revision) render(stored[policy.PAGE_ACTION_SITE_POLICY_KEY] || {});
  };
  list.addEventListener('click', (event) => {
    const button = event.target.closest?.('button[data-origin]');
    if (!button) return;
    button.disabled = true;
    void update(button.dataset.origin, button.dataset.policy || null)
      .catch(showError)
      .finally(() => {
        button.disabled = false;
      });
  });
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const origin = policy.normalizePageActionOrigin(originInput.value.trim());
    if (!origin) {
      showError(new Error('Enter a HTTP(S) origin without a path, query or credentials.'));
      originInput.focus();
      return;
    }
    const button = form.querySelector('button[type="submit"]');
    button.disabled = true;
    void update(origin, ruleInput.value)
      .then(() => (originInput.value = ''))
      .catch(showError)
      .finally(() => {
        button.disabled = false;
      });
  });
  watchLocalStorageChanges(
    [policy.PAGE_ACTION_SITE_POLICY_KEY],
    () => void refresh().catch(showError)
  );
  void refresh().catch(showError);
}
