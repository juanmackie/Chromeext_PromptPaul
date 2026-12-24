// loadingManager.js - Loading states, toasts, and button loading states
const TOAST_ICONS = Object.freeze({ success: '✓', error: '✕', warning: '⚠', info: 'ℹ' });
export class LoadingManager {
  constructor() {
    this.toastContainer = null;
    this.init();
  }
  init() {
    this.toastContainer = document.querySelector('.ext-toast-container');
    if (this.toastContainer) return;
    this.toastContainer = document.createElement('div');
    this.toastContainer.className = 'ext-toast-container';
    document.body.appendChild(this.toastContainer);
  }
  setButtonLoading(button, isLoading = true) {
    if (typeof button === 'string') button = document.querySelector(button);
    if (!button) return;
    button.classList.toggle('button-loading', isLoading);
    button.disabled = isLoading;
    if (isLoading) {
      if (!button.dataset.originalText) button.dataset.originalText = button.textContent;
    } else if (button.dataset.originalText) {
      button.textContent = button.dataset.originalText;
      delete button.dataset.originalText;
    }
  }
  showToast(message, type = 'info', duration = 5000, options = {}) {
    const toast = document.createElement('div');
    toast.className = `ext-toast ${type}`;
    const icon = document.createElement('span');
    icon.className = 'toast-icon';
    icon.textContent = TOAST_ICONS[type] || TOAST_ICONS.info;
    const content = document.createElement('span');
    content.textContent = message;
    toast.append(icon, content);
    if (options.closable !== false) {
      const closeBtn = document.createElement('button');
      closeBtn.className = 'toast-close';
      closeBtn.innerHTML = '×';
      closeBtn.onclick = () => this.hideToast(toast);
      toast.appendChild(closeBtn);
    }
    this.toastContainer.appendChild(toast);
    if (duration > 0) setTimeout(() => this.hideToast(toast), duration);
    return toast;
  }
  hideToast(toast) {
    if (!toast?.parentElement) return;
    toast.classList.add('fade-out');
    setTimeout(() => toast.parentElement?.removeChild(toast), 300);
  }
}
export const loadingManager = new LoadingManager();
window.showToast = (message, type, duration, options) =>
  loadingManager.showToast(message, type, duration, options);
window.setButtonLoading = (button, isLoading) => loadingManager.setButtonLoading(button, isLoading);
