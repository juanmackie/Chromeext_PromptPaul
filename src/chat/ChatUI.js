/** @fileoverview Chat UI Module: message rendering, media previews, reasoning */
/** @module ChatUI */
import { loadingManager } from '../../loadingManager.js';
import { renderMarkdown } from '../utils/domSanitizer.js';
import { attachCopyListeners } from './ChatClipboard.js';
import { formatRunTiming } from './RunTimingSummary.js';
import {
  btn,
  detailsEl,
  divEl,
  el,
  isNearBottom,
  liEl,
  panelEl,
  scrollToBottom,
  setText,
  strongEl,
} from './ChatDom.js';
const UI_REFS = [
  'chatArea',
  'attachmentStrip',
  'attachmentThumbnail',
  'attachmentTitle',
  'attachmentDetails',
  'attachmentRemoveButton',
  'userInput',
  'sendButton',
  'clearButton',
];
const ATTACHMENT_REFS = UI_REFS.slice(1, 6);
const refId = (key) => key.replace(/[A-Z]/g, (ch) => `-${ch.toLowerCase()}`);
const MEDIA_PREVIEWS = {
  image: {
    title: 'Image Analysis',
    detail: 'Right-clicked image ready for analysis',
    alt: 'Image for analysis',
    style: 'max-width: 200px; max-height: 150px; border-radius: var(--ext-radius-sm);',
  },
  video: {
    title: 'Video Analysis',
    detail: 'Right-clicked video ready for analysis',
    alt: 'Video for analysis',
    controls: true,
    style: 'max-width: 200px; max-height: 150px; border-radius: var(--ext-radius-sm);',
  },
  audio: {
    title: 'Audio Analysis',
    detail: 'Right-clicked audio ready for analysis',
    controls: true,
    style: 'width: 200px;',
  },
};
function copyButton(id, label) {
  return btn(label, 'copy-action-button', null, { id, title: label, 'aria-label': label });
}
class ChatUI {
  initialize() {
    for (const key of UI_REFS) this[key] = document.getElementById(refId(key));
  }
  initializeAttachmentRefs() {
    for (const key of ATTACHMENT_REFS) this[key] = document.getElementById(refId(key));
  }
  ensureChatArea() {
    if (!this.chatArea) this.chatArea = document.getElementById('chat-area');
    return this.chatArea;
  }
  appendRunTiming(messageDiv, timing, completion = null) {
    if (!messageDiv || typeof document === 'undefined') return false;
    const text = formatRunTiming(timing, completion);
    if (!text) return false;
    messageDiv.querySelector?.('[data-run-timing]')?.remove();
    messageDiv.appendChild(panelEl('run-timing-summary', { runTiming: 'true' }, { text }));
    return true;
  }
  renderContextSources(messageDiv, requestIdentity) {
    if (!messageDiv || typeof document === 'undefined') return;
    const request = requestIdentity?.promptRequest || requestIdentity;
    const sources = Array.isArray(request?.contextSources) ? request.contextSources : [];
    if (sources.length === 0) return;
    const omitted = sources.filter((source) => source.omitted).length;
    const truncated = sources.filter((source) => source.truncated).length;
    const notes = [
      `${sources.length} source${sources.length === 1 ? '' : 's'}`,
      omitted ? `${omitted} omitted` : '',
      truncated ? `${truncated} truncated` : '',
    ].filter(Boolean);
    const list = el('ul');
    for (const source of sources) {
      const status = source.omitted
        ? 'omitted'
        : source.truncated
          ? `truncated to ${source.includedTokens} of ${source.originalTokens} est. tokens`
          : `${source.includedTokens} est. tokens`;
      list.appendChild(
        liEl(
          `${source.label} (${source.sourceKind}) - ${status}${source.url ? ` - ${source.url}` : ''}`
        )
      );
    }
    messageDiv.appendChild(
      detailsEl(`Context sent: ${notes.join(' \u00b7 ')}`, 'user-context-sources', null, list)
    );
  }
  addMessage(sender, message, requestIdentity) {
    if (!this.ensureChatArea()) {
      console.error('ChatUI: chat-area element not found');
      return { messageDiv: null, contentElement: null, uniqueIdString: '' };
    }
    const messageDiv = el('div', { className: 'message' });
    let contentElement = messageDiv;
    let uniqueIdString = '';
    if (sender === 'User') {
      messageDiv.className = 'message user-message';
      messageDiv.textContent = 'You: ' + message;
      messageDiv.dataset.prompt = message || '';
      if (requestIdentity) messageDiv.requestIdentity = requestIdentity;
      this.renderContextSources(messageDiv, requestIdentity);
    } else if (sender === 'System') {
      messageDiv.className = 'message system-message';
      messageDiv.textContent = 'System: ' + message;
    } else if (sender === 'LLM') {
      messageDiv.className = 'message llm-message';
      contentElement = panelEl('llm-content-area', {}, { html: renderMarkdown(message || '') });
      messageDiv.appendChild(contentElement);
      uniqueIdString = Date.now() + '_' + Math.random().toString(36).substring(2, 9);
      const rawIcon = copyButton(`copy-icon-${uniqueIdString}`, 'Copy As Raw text');
      const formattedIcon = copyButton(
        `copy-formatted-icon-${uniqueIdString}`,
        'Copy As Formatted Text'
      );
      messageDiv.appendChild(rawIcon);
      messageDiv.appendChild(formattedIcon);
      if (message) attachCopyListeners(message, contentElement, rawIcon, formattedIcon);
    } else messageDiv.textContent = message;
    this.chatArea.appendChild(messageDiv);
    this.trimExcessMessages();
    setTimeout(() => this.scrollToBottom(), 10);
    return { messageDiv, contentElement, uniqueIdString };
  }
  isNearBottom() {
    return isNearBottom(this.chatArea);
  }
  scrollToBottom() {
    scrollToBottom(this.chatArea);
  }
  moveMessageToEnd(messageDiv, { preserveViewport = false, wasNearBottom = null } = {}) {
    if (!this.chatArea || !messageDiv) return false;
    if (messageDiv.parentNode && messageDiv.parentNode !== this.chatArea) return false;
    const previousScrollTop = this.chatArea.scrollTop;
    const nearBottom = typeof wasNearBottom === 'boolean' ? wasNearBottom : this.isNearBottom();
    if (this.chatArea.lastElementChild === messageDiv) {
      if (nearBottom) this.scrollToBottom();
      return false;
    }
    const activeElement = document.activeElement;
    const hadFocusedDescendant = messageDiv.contains(activeElement);
    this.chatArea.appendChild(messageDiv);
    if (!preserveViewport || nearBottom) this.scrollToBottom();
    else this.chatArea.scrollTop = previousScrollTop;
    if (hadFocusedDescendant && document.activeElement !== activeElement)
      activeElement.focus?.({ preventScroll: true });
    return true;
  }
  ensureReasoningPanel(messageDiv) {
    if (!messageDiv) return null;
    const existing = messageDiv.querySelector('.reasoning-content');
    if (existing) return existing;
    const content = divEl('reasoning-content');
    const details = detailsEl('Thinking…', 'reasoning-section', { open: true }, content);
    messageDiv.insertBefore(details, messageDiv.firstChild);
    return content;
  }
  finalizeReasoningPanel(messageDiv, elapsedMs) {
    if (!messageDiv) return;
    const details = messageDiv.querySelector('.reasoning-section');
    if (!details || details.dataset.finalized === 'true') return;
    const summary = details.querySelector('.reasoning-summary');
    if (summary) {
      if (typeof elapsedMs === 'number' && elapsedMs >= 0)
        summary.textContent = `Thought for ${Math.max(1, Math.round(elapsedMs / 1000))}s`;
      else summary.textContent = 'Thought process';
    }
    details.open = false;
    details.dataset.finalized = 'true';
  }
  addLoadedContentMessage(sourceInfo, fullContent) {
    if (!this.ensureChatArea()) return null;
    const bodyDiv = panelEl('loaded-content-body', {}, { text: fullContent });
    const actions = divEl('loaded-content-actions');
    const header = divEl(
      'loaded-content-header',
      divEl('loaded-content-info', strongEl('Content loaded from: '), sourceInfo),
      actions
    );
    const container = divEl('message system-message loaded-content-container', header, bodyDiv);
    const copyBtn = btn('Copy', 'copy-content-btn', null, { title: 'Copy full content' });
    const expandBtn = btn('Expand', 'expand-toggle-btn');
    actions.appendChild(copyBtn);
    actions.appendChild(expandBtn);
    let isExpanded = false;
    expandBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      isExpanded = !isExpanded;
      bodyDiv.classList.toggle('expanded', isExpanded);
      expandBtn.textContent = isExpanded ? 'Collapse' : 'Expand';
      setTimeout(() => this.scrollToBottom(), 10);
    });
    const resetCopyBtn = (label, className = null) => {
      copyBtn.textContent = label;
      if (className) copyBtn.classList.add(className);
      setTimeout(() => {
        copyBtn.classList.remove('copied');
        copyBtn.textContent = 'Copy';
      }, 2000);
    };
    copyBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      navigator.clipboard
        .writeText(fullContent)
        .then(() => resetCopyBtn('Copied!', 'copied'))
        .catch((err) => {
          console.error('Failed to copy:', err);
          resetCopyBtn('Error');
        });
    });
    header.addEventListener('click', () => expandBtn.click());
    this.chatArea.appendChild(container);
    this.trimExcessMessages();
    setTimeout(() => this.scrollToBottom(), 10);
    return container;
  }
  renderMediaPreviewRows(mediaData) {
    const preview = MEDIA_PREVIEWS[mediaData.type];
    if (!preview) return null;
    return el(mediaData.type, {
      src: `data:${mediaData.mimeType};base64,${mediaData.base64}`,
      ...(preview.alt ? { alt: preview.alt } : {}),
      ...(preview.controls ? { controls: true } : {}),
      style: preview.style,
    });
  }
  addMediaPreview(mediaData) {
    if (!this.ensureChatArea()) return;
    const previewDiv = panelEl(
      'message system-message',
      {},
      {
        style:
          'background: var(--ext-muted); border-left: 4px solid var(--ext-primary); margin-bottom: 10px; color: var(--ext-muted-foreground);',
      }
    );
    const row = el('div', { style: 'display: flex; align-items: center; gap: 10px;' });
    const title = el('strong');
    const detail = el('small');
    const mediaRow = this.renderMediaPreviewRows(mediaData);
    if (mediaData.type === 'text') {
      title.textContent = `Document attached: ${mediaData.name || 'document'}`;
      const detailParts = [];
      if (Number.isFinite(mediaData.lineCount))
        detailParts.push(`${mediaData.lineCount} line${mediaData.lineCount === 1 ? '' : 's'}`);
      if (mediaData.truncated) detailParts.push('truncated to fit the context budget');
      detail.textContent = detailParts.length
        ? `${detailParts.join(', ')}: ready for analysis`
        : 'Ready for analysis';
    } else if (mediaRow) {
      row.appendChild(mediaRow);
      title.textContent = MEDIA_PREVIEWS[mediaData.type].title;
      detail.textContent = MEDIA_PREVIEWS[mediaData.type].detail;
    }
    row.appendChild(el('div', null, title, el('br'), detail));
    previewDiv.appendChild(row);
    this.chatArea.appendChild(previewDiv);
    this.trimExcessMessages();
    this.scrollToBottom();
  }
  setAttachmentPreview(mediaData, onRemove) {
    if (!this.attachmentStrip) this.initializeAttachmentRefs();
    if (!this.attachmentStrip) return;
    const label = mediaData?.name || 'Pasted image';
    const previewUrl =
      mediaData?.previewUrl ||
      (mediaData?.base64 && mediaData?.mimeType
        ? `data:${mediaData.mimeType};base64,${mediaData.base64}`
        : '');
    if (this.attachmentThumbnail)
      Object.assign(this.attachmentThumbnail, { src: previewUrl, alt: label });
    setText(this.attachmentTitle, label);
    setText(this.attachmentDetails, 'Add any prompt or question, then press Send');
    if (this.attachmentRemoveButton)
      this.attachmentRemoveButton.onclick = typeof onRemove === 'function' ? onRemove : null;
    this.attachmentStrip.hidden = false;
  }
  clearAttachmentPreview() {
    if (!this.attachmentStrip) this.initializeAttachmentRefs();
    if (!this.attachmentStrip) return;
    this.attachmentStrip.hidden = true;
    if (this.attachmentThumbnail)
      Object.assign(this.attachmentThumbnail, { src: '', alt: 'Pasted image preview' });
    setText(this.attachmentTitle, 'Image attached');
    setText(this.attachmentDetails, 'Ready to send');
    if (this.attachmentRemoveButton) this.attachmentRemoveButton.onclick = null;
  }
  static MAX_VISIBLE = 100;
  clearChat() {
    if (this.chatArea) this.chatArea.innerHTML = '';
    loadingManager.showToast('Chat history cleared', 'info');
  }
  trimExcessMessages(protectedMessage = this.currentStreamingMessageDiv) {
    if (!this.chatArea) return;
    let index = 0;
    while (this.chatArea.children.length > ChatUI.MAX_VISIBLE) {
      const candidate = this.chatArea.children[index];
      if (!candidate) break;
      if (candidate === protectedMessage) {
        index += 1;
        continue;
      }
      this.chatArea.removeChild(candidate);
    }
  }
}
const chatUI = new ChatUI();
export { chatUI, ChatUI };
