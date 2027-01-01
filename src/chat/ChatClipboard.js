/** @fileoverview Copy-to-clipboard and rendered-markdown post-processing helpers. */
/** @module ChatClipboard */
import { loadingManager } from '../../loadingManager.js';
import { divEl, el, spanEl } from './ChatDom.js';
// highlight.js runs synchronously on the main thread; a ~540KB block takes about half a
// second. Typical snippets stay below these caps; oversized or over-budget blocks keep
// their plain text, wrapper, and copy button but lose token colors so large messages
// render and copy quickly.
export const MAX_HIGHLIGHT_BLOCK_CHARS = 64_000;
export const MAX_HIGHLIGHT_MESSAGE_CHARS = 200_000;
function flashCopyFeedback(
  target,
  message,
  { duration = 1500, stateClass = null, resetClasses = [] } = {}
) {
  const originalLabel = (target.dataset.copyLabel ||= target.textContent);
  if (target._copyResetTimer) clearTimeout(target._copyResetTimer);
  target.textContent = message;
  if (stateClass) target.classList.add(stateClass);
  target._copyResetTimer = setTimeout(() => {
    target.textContent = originalLabel;
    if (resetClasses.length) target.classList.remove(...resetClasses);
  }, duration);
}
function replaceWithClone(node) {
  const clone = node.cloneNode(true);
  if (node.parentNode) node.parentNode.replaceChild(clone, node);
  return clone;
}
export function attachCopyListeners(
  rawMessage,
  contentElement,
  copyIconElement,
  copyFormattedIconElement
) {
  const rawIcon = replaceWithClone(copyIconElement);
  const formattedIcon = replaceWithClone(copyFormattedIconElement);
  const flash = (button, message, stateClass) =>
    flashCopyFeedback(button, message, {
      duration: 1500,
      stateClass,
      resetClasses: ['copied', 'copy-error'],
    });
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
const EXPLICIT_LANGUAGE_CLASS = /(?:^|\s)(?:language|lang)-[\w-]*\w/i;
function hasExplicitLanguage(codeBlock) {
  const classNames = [codeBlock.className, codeBlock.parentElement?.className];
  return classNames.some(
    (className) => typeof className === 'string' && EXPLICIT_LANGUAGE_CLASS.test(className)
  );
}
export function postProcessRenderedContent(container) {
  if (!container) return;
  let remainingHighlightChars = MAX_HIGHLIGHT_MESSAGE_CHARS;
  container.querySelectorAll('pre code').forEach((codeBlock) => {
    if (
      typeof hljs !== 'undefined' &&
      !codeBlock.dataset.highlighted &&
      codeBlock.dataset.highlightSkipped !== 'yes' &&
      hasExplicitLanguage(codeBlock)
    ) {
      const codeChars = codeBlock.textContent.length;
      if (codeChars <= MAX_HIGHLIGHT_BLOCK_CHARS && codeChars <= remainingHighlightChars) {
        remainingHighlightChars -= codeChars;
        try {
          hljs.highlightElement(codeBlock);
        } catch (error) {
          console.warn('Failed to highlight code block:', error);
        }
      } else {
        // Mark skips so a repeated pass over the same DOM keeps the same budget outcome.
        codeBlock.dataset.highlightSkipped = 'yes';
      }
    }
    const pre = codeBlock.parentElement;
    if (pre.parentElement.classList.contains('code-block-wrapper')) return;
    const wrapper = divEl('code-block-wrapper');
    pre.parentNode.insertBefore(wrapper, pre);
    wrapper.appendChild(pre);
    const label = spanEl('Copy', 'copy-code-label');
    const copyBtn = el('button', { className: 'copy-code-btn' }, label);
    copyBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      try {
        await navigator.clipboard.writeText(codeBlock.textContent);
        flashCopyFeedback(label, 'Copied!', { duration: 2000 });
      } catch (err) {
        console.error('Failed to copy code block:', err);
        flashCopyFeedback(label, 'Error', { duration: 2000 });
      }
    });
    wrapper.appendChild(copyBtn);
  });
}
