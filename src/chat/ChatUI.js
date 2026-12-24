/** @fileoverview Chat UI Module: message rendering, media previews, reasoning */
/** @module ChatUI */
import { loadingManager } from '../../loadingManager.js';
import { renderMarkdown } from '../utils/domSanitizer.js';
import { attachCopyListeners } from './ChatClipboard.js';
import { formatRunTiming } from './RunTimingSummary.js';
import { el } from './ChatDom.js';
// prettier-ignore
class ChatUI {
  constructor() {
    this.chatArea = null;
    this.attachmentStrip = null;
    this.attachmentThumbnail = null;
    this.attachmentTitle = null;
    this.attachmentDetails = null;
    this.attachmentRemoveButton = null;
    this.userInput = null;
    this.sendButton = null;
    this.clearButton = null;
    this.currentStreamingMessageDiv = null;
    this.currentStreamingContentElement = null;
    this.currentStreamingUniqueId = null;
  }
  initialize() {
    this.chatArea = document.getElementById('chat-area');
    this.attachmentStrip = document.getElementById('attachment-strip');
    this.attachmentThumbnail = document.getElementById('attachment-thumbnail');
    this.attachmentTitle = document.getElementById('attachment-title');
    this.attachmentDetails = document.getElementById('attachment-details');
    this.attachmentRemoveButton = document.getElementById('attachment-remove-button');
    this.userInput = document.getElementById('user-input');
    this.sendButton = document.getElementById('send-button');
    this.clearButton = document.getElementById('clear-button');
  }
  appendRunTiming(messageDiv, timing, completion = null) {
    if (!messageDiv || typeof document === 'undefined') return false;
    const text = formatRunTiming(timing, completion);
    if (!text) return false;
    if (typeof messageDiv.querySelector === 'function') {
      const existing = messageDiv.querySelector('[data-run-timing]');
      if (existing) existing.remove();
    }
    messageDiv.appendChild(el('div', { className: 'run-timing-summary', dataset: { runTiming: 'true' }, text }));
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
        el('li', {
          text: `${source.label} (${source.sourceKind}) - ${status}${source.url ? ` - ${source.url}` : ''}`,
        })
      );
    }
    messageDiv.appendChild(el('details', { className: 'user-context-sources' }, el('summary', { text: `Context sent: ${notes.join(' \u00b7 ')}` }), list));
  }
  addMessage(sender, message, requestIdentity) {
    if (!this.chatArea) this.chatArea = document.getElementById('chat-area');
    if (!this.chatArea) {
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
      contentElement = el('div', {
        className: 'llm-content-area',
        html: renderMarkdown(message || ''),
      });
      messageDiv.appendChild(contentElement);
      uniqueIdString = Date.now() + '_' + Math.random().toString(36).substring(2, 9);
      const copyIcon = el('button', {
        id: `copy-icon-${uniqueIdString}`,
        type: 'button',
        className: 'copy-action-button',
        title: 'Copy As Raw text',
        'aria-label': 'Copy As Raw text',
        text: 'Copy As Raw text',
      });
      const copyFormattedIcon = el('button', {
        id: `copy-formatted-icon-${uniqueIdString}`,
        type: 'button',
        className: 'copy-action-button',
        title: 'Copy As Formatted Text',
        'aria-label': 'Copy As Formatted Text',
        text: 'Copy As Formatted Text',
      });
      messageDiv.appendChild(copyIcon);
      messageDiv.appendChild(copyFormattedIcon);
      if (message) attachCopyListeners(message, contentElement, copyIcon, copyFormattedIcon);
    } else messageDiv.textContent = message;
    this.chatArea.appendChild(messageDiv);
    this.trimExcessMessages();
    setTimeout(() => {
      this.scrollToBottom();
    }, 10);
    return { messageDiv, contentElement, uniqueIdString };
  }
  isNearBottom() {
    if (!this.chatArea) return false;
    return this.chatArea.scrollHeight - this.chatArea.scrollTop - this.chatArea.clientHeight <= 40;
  }
  scrollToBottom() {
    if (!this.chatArea) return;
    const top = this.chatArea.scrollHeight;
    if (typeof this.chatArea.scrollTo === 'function') this.chatArea.scrollTo({ top, behavior: 'instant' });
    else this.chatArea.scrollTop = top;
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
    if (hadFocusedDescendant && document.activeElement !== activeElement) activeElement.focus?.({ preventScroll: true });
    return true;
  }
  ensureReasoningPanel(messageDiv) {
    if (!messageDiv) return null;
    const existing = messageDiv.querySelector('.reasoning-content');
    if (existing) return existing;
    const content = el('div', { className: 'reasoning-content' });
    const details = el(
      'details',
      { className: 'reasoning-section', open: true },
      el('summary', { className: 'reasoning-summary', text: 'Thinking…' }),
      content
    );
    messageDiv.insertBefore(details, messageDiv.firstChild);
    return content;
  }
  finalizeReasoningPanel(messageDiv, elapsedMs) {
    if (!messageDiv) return;
    const details = messageDiv.querySelector('.reasoning-section');
    if (!details || details.dataset.finalized === 'true') return;
    const summary = details.querySelector('.reasoning-summary');
    if (summary) {
      if (typeof elapsedMs === 'number' && elapsedMs >= 0) {
        const seconds = Math.max(1, Math.round(elapsedMs / 1000));
        summary.textContent = `Thought for ${seconds}s`;
      } else summary.textContent = 'Thought process';
    }
    details.open = false;
    details.dataset.finalized = 'true';
  }
  addLoadedContentMessage(sourceInfo, fullContent) {
    if (!this.chatArea) this.chatArea = document.getElementById('chat-area');
    if (!this.chatArea) return null;
    const bodyDiv = el('div', { className: 'loaded-content-body', text: fullContent });
    const actions = el('div', { className: 'loaded-content-actions' });
    const header = el(
      'div',
      { className: 'loaded-content-header' },
      el('div', { className: 'loaded-content-info' }, el('strong', { text: 'Content loaded from: ' }), sourceInfo),
      actions
    );
    const container = el('div', { className: 'message system-message loaded-content-container' }, header, bodyDiv);
    const copyBtn = el('button', {
      type: 'button',
      className: 'copy-content-btn',
      title: 'Copy full content',
      text: 'Copy',
    });
    const expandBtn = el('button', {
      type: 'button',
      className: 'expand-toggle-btn',
      text: 'Expand',
    });
    actions.appendChild(copyBtn);
    actions.appendChild(expandBtn);
    let isExpanded = false;
    expandBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      isExpanded = !isExpanded;
      if (isExpanded) {
        bodyDiv.classList.add('expanded');
        expandBtn.textContent = 'Collapse';
      } else {
        bodyDiv.classList.remove('expanded');
        expandBtn.textContent = 'Expand';
      }
      setTimeout(() => {
        this.scrollToBottom();
      }, 10);
    });
    copyBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      navigator.clipboard
        .writeText(fullContent)
        .then(() => {
          copyBtn.classList.add('copied');
          copyBtn.textContent = 'Copied!';
          setTimeout(() => {
            copyBtn.classList.remove('copied');
            copyBtn.textContent = 'Copy';
          }, 2000);
        })
        .catch((err) => {
          console.error('Failed to copy:', err);
          copyBtn.textContent = 'Error';
          setTimeout(() => {
            copyBtn.textContent = 'Copy';
          }, 2000);
        });
    });
    header.addEventListener('click', () => {
      expandBtn.click();
    });
    this.chatArea.appendChild(container);
    this.trimExcessMessages();
    setTimeout(() => {
      this.scrollToBottom();
    }, 10);
    return container;
  }
  addMediaPreview(mediaData) {
    if (!this.chatArea) this.chatArea = document.getElementById('chat-area');
    if (!this.chatArea) return;
    const previewDiv = el('div', {
      className: 'message system-message',
      style: 'background: var(--ext-muted); border-left: 4px solid var(--ext-primary); margin-bottom: 10px; color: var(--ext-muted-foreground);',
    });
    const row = el('div', { style: 'display: flex; align-items: center; gap: 10px;' });
    const title = el('strong');
    const detail = el('small');
    const mediaStyle = 'max-width: 200px; max-height: 150px; border-radius: var(--ext-radius-sm);';
    if (mediaData.type === 'image') {
      row.appendChild(
        el('img', {
          src: `data:${mediaData.mimeType};base64,${mediaData.base64}`,
          alt: 'Image for analysis',
          style: mediaStyle,
        })
      );
      title.textContent = 'Image Analysis';
      detail.textContent = 'Right-clicked image ready for analysis';
    } else if (mediaData.type === 'video') {
      row.appendChild(
        el('video', {
          src: `data:${mediaData.mimeType};base64,${mediaData.base64}`,
          alt: 'Video for analysis',
          controls: true,
          style: mediaStyle,
        })
      );
      title.textContent = 'Video Analysis';
      detail.textContent = 'Right-clicked video ready for analysis';
    } else if (mediaData.type === 'audio') {
      row.appendChild(
        el('audio', {
          src: `data:${mediaData.mimeType};base64,${mediaData.base64}`,
          controls: true,
          style: 'width: 200px;',
        })
      );
      title.textContent = 'Audio Analysis';
      detail.textContent = 'Right-clicked audio ready for analysis';
    } else if (mediaData.type === 'text') {
      title.textContent = `Document attached: ${mediaData.name || 'document'}`;
      const detailParts = [];
      if (Number.isFinite(mediaData.lineCount)) detailParts.push(`${mediaData.lineCount} line${mediaData.lineCount === 1 ? '' : 's'}`);
      if (mediaData.truncated) detailParts.push('truncated to fit the context budget');
      detail.textContent = detailParts.length ? `${detailParts.join(', ')}: ready for analysis` : 'Ready for analysis';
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
    const details = 'Add any prompt or question, then press Send';
    const previewUrl = mediaData?.previewUrl || (mediaData?.base64 && mediaData?.mimeType ? `data:${mediaData.mimeType};base64,${mediaData.base64}` : '');
    if (this.attachmentThumbnail) {
      this.attachmentThumbnail.src = previewUrl;
      this.attachmentThumbnail.alt = label;
    }
    if (this.attachmentTitle) this.attachmentTitle.textContent = label;
    if (this.attachmentDetails) this.attachmentDetails.textContent = details;
    if (this.attachmentRemoveButton) this.attachmentRemoveButton.onclick = typeof onRemove === 'function' ? onRemove : null;
    this.attachmentStrip.hidden = false;
  }
  initializeAttachmentRefs() {
    this.attachmentStrip = document.getElementById('attachment-strip');
    this.attachmentThumbnail = document.getElementById('attachment-thumbnail');
    this.attachmentTitle = document.getElementById('attachment-title');
    this.attachmentDetails = document.getElementById('attachment-details');
    this.attachmentRemoveButton = document.getElementById('attachment-remove-button');
  }
  clearAttachmentPreview() {
    if (!this.attachmentStrip) this.initializeAttachmentRefs();
    if (!this.attachmentStrip) return;
    this.attachmentStrip.hidden = true;
    if (this.attachmentThumbnail) {
      this.attachmentThumbnail.src = '';
      this.attachmentThumbnail.alt = 'Pasted image preview';
    }
    if (this.attachmentTitle) this.attachmentTitle.textContent = 'Image attached';
    if (this.attachmentDetails) this.attachmentDetails.textContent = 'Ready to send';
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
