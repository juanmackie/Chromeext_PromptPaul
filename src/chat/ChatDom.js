/** @fileoverview Shared DOM construction and extension-messaging helpers for the */
/** @module ChatDom */
import { friendlyRuntimeErrorMessage } from '../utils/runtimeErrors.js';
import { renderMarkdown } from '../utils/domSanitizer.js';
export function appendChild(parent, child) {
  if (child == null || child === false || child === true) return;
  if (Array.isArray(child)) {
    for (const entry of child) appendChild(parent, entry);
    return;
  }
  if (typeof child === 'object') {
    parent.appendChild(child);
    return;
  }
  const text = String(child);
  if (typeof document.createTextNode === 'function')
    parent.appendChild(document.createTextNode(text));
  else parent.textContent = text;
}
// prettier-ignore
export function applyProps(node, props) {
  if (!props) return node;
  for (const [key, value] of Object.entries(props)) {
    if (value == null || value === false) continue;
    if (key === 'text') node.textContent = value;
    else if (key === 'html') node.innerHTML = value;
    else if (key === 'class' || key === 'className') node.className = value;
    else if (key === 'dataset') {
      if (node.dataset) Object.assign(node.dataset, value);
      else {
        for (const [name, entry] of Object.entries(value)) node.setAttribute(`data-${name.replace(/[A-Z]/g, (ch) => `-${ch.toLowerCase()}`)}`, entry);
      }
    } else if (key === 'style') {
      if (typeof value === 'string') {
        if (node.style) node.style.cssText = value;
        else node.setAttribute('style', value);
      } else if (node.style) Object.assign(node.style, value);
    } else if (key === 'on') {
      for (const [type, listener] of Object.entries(value)) node.addEventListener(type, listener);
    } else if (key.startsWith('on') && typeof value === 'function') node[key] = value;
    else if (
      key === 'id' ||
      key === 'type' ||
      key === 'title' ||
      key === 'value' ||
      key === 'alt' ||
      key === 'src' ||
      key === 'href' ||
      key === 'disabled' ||
      key === 'hidden' ||
      key === 'open' ||
      key === 'controls' ||
      key === 'checked' ||
      key === 'placeholder' ||
      key === 'maxLength' ||
      key === 'tabIndex' ||
      key === 'rows'
    )
      node[key] = value;
    else if (key === 'for') node.htmlFor = value;
    else node.setAttribute(key, value);
  }
  return node;
}
export function el(tag, props = null, ...children) {
  const node = document.createElement(tag);
  applyProps(node, props);
  for (const child of children) appendChild(node, child);
  return node;
}
export const byId = (id) => document.getElementById(id);
export function setInputValue(input, value) {
  if (!input) return;
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
}
export function showChatArea(chatMainArea, oneoffInstructionArea) {
  chatMainArea?.classList.remove('hidden');
  oneoffInstructionArea?.classList.add('hidden');
}
export function showOneOffArea(chatMainArea, oneoffInstructionArea) {
  chatMainArea?.classList.add('hidden');
  oneoffInstructionArea?.classList.remove('hidden');
}
export const queryBackground = (message, fallback = null) =>
  new Promise((resolve) => {
    chrome.runtime.sendMessage(message, (response) => {
      if (chrome.runtime.lastError) resolve(fallback);
      else resolve(response ?? fallback);
    });
  });
export const requestBackground = (message) =>
  new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(message, (response) => {
      if (chrome.runtime.lastError)
        reject(new Error(friendlyRuntimeErrorMessage(chrome.runtime.lastError.message)));
      else resolve(response);
    });
  });
export const localStoreGet = (keys) =>
  new Promise((resolve, reject) => {
    chrome.storage.local.get(keys, (result) => {
      if (chrome.runtime.lastError) reject(chrome.runtime.lastError);
      else resolve(result || {});
    });
  });
export function callSafely(callback, ...args) {
  if (typeof callback !== 'function') return;
  try {
    callback(...args);
  } catch (_) {
    /* ignore */
  }
}
export function setText(node, text) {
  if (node) node.textContent = text;
  return node;
}
export function setHidden(node, hidden) {
  if (node) node.hidden = hidden;
  return node;
}
export function setDisabled(node, disabled) {
  if (node) node.disabled = disabled;
  return node;
}
export function qs(root, selector) {
  return root && typeof root.querySelector === 'function' ? root.querySelector(selector) : null;
}
export const btn = (text, className, onClick, extra = {}) =>
  el('button', {
    type: 'button',
    className,
    text,
    ...(onClick ? { on: { click: onClick } } : {}),
    ...extra,
  });
export const pEl = (text, className, extra = {}) => el('p', { className, text, ...extra });
export const strongEl = (text, extra = {}) => el('strong', { text, ...extra });
export const divEl = (className, ...children) => el('div', { className }, ...children);
export function renderMarkdownInto(element, markdown) {
  if (!element) return;
  const safeHtml = renderMarkdown(markdown);
  if (typeof DOMParser !== 'function') {
    element.textContent = String(markdown || '');
    return;
  }
  const parsed = new DOMParser().parseFromString(safeHtml, 'text/html');
  const fragment = document.createDocumentFragment();
  for (const node of parsed.body.childNodes) fragment.appendChild(document.importNode(node, true));
  element.replaceChildren(fragment);
}
export function formatUserMessageForDisplay(message) {
  const text = String(message || '');
  const firstLine = text.split(/\r?\n/)[0];
  const maxInlineLength = 240;
  if (firstLine.length <= maxInlineLength) return firstLine;
  return `${firstLine.slice(0, maxInlineLength)}…`;
}
