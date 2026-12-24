/** @fileoverview Copy-to-clipboard and rendered-markdown post-processing helpers */
/** @module ChatClipboard */
import { loadingManager } from '../../loadingManager.js';
import { el } from './ChatDom.js';
function replaceWithClone(node) {
  const clone = node.cloneNode(true);
  if (node.parentNode) node.parentNode.replaceChild(clone, node);
  return clone;
}
// prettier-ignore
export function attachCopyListeners(rawMessage, contentElement, copyIconElement, copyFormattedIconElement) {
  const rawIcon = replaceWithClone(copyIconElement);
  const formattedIcon = replaceWithClone(copyFormattedIconElement);
  const flash = (button, message, stateClass) => {
    const originalLabel = (button.dataset.copyLabel ||= button.textContent);
    if (button._copyResetTimer) clearTimeout(button._copyResetTimer);
    button.textContent = message;
    button.classList.add(stateClass);
    button._copyResetTimer = setTimeout(() => {
      button.textContent = originalLabel;
      button.classList.remove('copied', 'copy-error');
    }, 1500);
  };
  rawIcon.addEventListener('click', async (event) => {
    event.stopPropagation();
    try {
      await navigator.clipboard.writeText(rawMessage);
      flash(rawIcon, 'Copied!', 'copied');
      loadingManager.showToast('Copied raw text to clipboard', 'success');
    } catch (err) {
      console.error('Failed to copy raw text: ', err);
      flash(rawIcon, 'Copy failed', 'copy-error');
      loadingManager.showToast('Error copying raw text.', 'error');
    }
  });
  formattedIcon.addEventListener('click', async (event) => {
    event.stopPropagation();
    const htmlContent = contentElement.innerHTML;
    try {
      await navigator.clipboard.write([
        new ClipboardItem({
          'text/html': new Blob([htmlContent], { type: 'text/html' }),
          'text/plain': new Blob([rawMessage], { type: 'text/plain' }),
        }),
      ]);
      flash(formattedIcon, 'Copied!', 'copied');
      loadingManager.showToast('Copied formatted text to clipboard', 'success');
    } catch (err) {
      console.error('Failed to copy formatted text: ', err);
      try {
        await navigator.clipboard.writeText(rawMessage);
        flash(formattedIcon, 'Copied!', 'copied');
        loadingManager.showToast('Copied (plain text fallback) to clipboard', 'success');
      } catch (errFallback) {
        console.error('Failed to copy plain text fallback: ', errFallback);
        flash(formattedIcon, 'Copy failed', 'copy-error');
        loadingManager.showToast('Error copying text.', 'error');
      }
    }
  });
}
export function postProcessRenderedContent(container) {
  if (!container) return;
  container.querySelectorAll('pre code').forEach((codeBlock) => {
    if (typeof hljs !== 'undefined' && !codeBlock.dataset.highlighted) {
      try {
        hljs.highlightElement(codeBlock);
      } catch (error) {
        console.warn('Failed to highlight code block:', error);
      }
    }
    const pre = codeBlock.parentElement;
    if (pre.parentElement.classList.contains('code-block-wrapper')) return;
    const wrapper = el('div', { className: 'code-block-wrapper' });
    pre.parentNode.insertBefore(wrapper, pre);
    wrapper.appendChild(pre);
    const label = el('span', { className: 'copy-code-label', text: 'Copy' });
    const copyBtn = el('button', { className: 'copy-code-btn' }, label);
    copyBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      try {
        await navigator.clipboard.writeText(codeBlock.textContent);
        label.textContent = 'Copied!';
      } catch (err) {
        console.error('Failed to copy code block:', err);
        label.textContent = 'Error';
      }
      setTimeout(() => {
        label.textContent = 'Copy';
      }, 2000);
    });
    wrapper.appendChild(copyBtn);
  });
}
