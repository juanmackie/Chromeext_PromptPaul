/** @fileoverview Shared DOM construction, scrolling, and extension-messaging helpers for the */
/** @module ChatDom */
import { friendlyRuntimeErrorMessage } from '../utils/runtimeErrors.js';
import { renderMarkdown } from '../utils/domSanitizer.js';
const DIRECT_PROPS = new Set(
  'id type title value alt src href disabled hidden open controls checked placeholder maxLength tabIndex rows'.split(
    ' '
  )
);
function runtimeLastError() {
  try {
    return (typeof chrome !== 'undefined' && chrome.runtime?.lastError) || null;
  } catch (_) {
    return null;
  }
}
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
export const refId = (key) => key.replace(/[A-Z]/g, (ch) => `-${ch.toLowerCase()}`);
function applyDataset(node, value) {
  if (node.dataset) Object.assign(node.dataset, value);
  else
    for (const [name, entry] of Object.entries(value))
      node.setAttribute(`data-${refId(name)}`, entry);
}
function applyStyle(node, value) {
  if (typeof value === 'string') {
    if (node.style) node.style.cssText = value;
    else node.setAttribute('style', value);
  } else if (node.style) Object.assign(node.style, value);
}
function applyListeners(node, value) {
  for (const [type, listener] of Object.entries(value)) node.addEventListener(type, listener);
}
const setNodeProp = (prop) => (node, value) => {
  node[prop] = value;
};
const PROP_SETTERS = {
  text: setNodeProp('textContent'),
  html: setNodeProp('innerHTML'),
  class: setNodeProp('className'),
  className: setNodeProp('className'),
  for: setNodeProp('htmlFor'),
  dataset: applyDataset,
  style: applyStyle,
  on: applyListeners,
};
function applyProps(node, props) {
  if (!props) return node;
  for (const [key, value] of Object.entries(props)) {
    if (value == null || value === false) continue;
    if (PROP_SETTERS[key]) PROP_SETTERS[key](node, value);
    else if (key.startsWith('on') && typeof value === 'function') node[key] = value;
    else if (DIRECT_PROPS.has(key)) node[key] = value;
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
export const cardEl = (className, dataset, ...children) =>
  el('div', { className, dataset }, ...children);
export const panelEl = (className, dataset, props, ...children) =>
  el('div', { className, dataset, ...props }, ...children);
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
      if (runtimeLastError()) resolve(fallback);
      else resolve(response ?? fallback);
    });
  });
export const requestBackground = (message) =>
  new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(message, (response) => {
      const error = runtimeLastError();
      if (error) reject(new Error(friendlyRuntimeErrorMessage(error.message)));
      else resolve(response);
    });
  });
export const localStoreGet = (keys) =>
  new Promise((resolve, reject) => {
    chrome.storage.local.get(keys, (result) => {
      const error = runtimeLastError();
      if (error) reject(error);
      else resolve(result || {});
    });
  });
export function chromeStorageGet(area, keys, fallback = {}) {
  return new Promise((resolve) => {
    try {
      const storage = typeof chrome === 'undefined' ? null : chrome.storage?.[area];
      if (!storage?.get) {
        resolve(fallback);
        return;
      }
      storage.get(keys, (result) => resolve(runtimeLastError() ? fallback : result || {}));
    } catch (_) {
      resolve(fallback);
    }
  });
}
export function chromeStorageSet(area, entries) {
  return new Promise((resolve, reject) => {
    try {
      const storage = typeof chrome === 'undefined' ? null : chrome.storage?.[area];
      if (!storage?.set) {
        resolve();
        return;
      }
      storage.set(entries, () => {
        const error = runtimeLastError();
        if (error) reject(new Error(error.message || 'Storage write failed.'));
        else resolve();
      });
    } catch (error) {
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}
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
export function setTextHidden(node, text, hidden = !text) {
  if (!node) return node;
  node.textContent = text;
  node.hidden = Boolean(hidden);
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
const BTN_VARIANTS = {
  primary: 'ext-btn ext-btn--sm ext-btn--primary',
  ghost: 'ext-btn ext-btn--sm ext-btn--ghost',
  outline: 'ext-btn ext-btn--sm ext-btn--outline',
  'bs-primary': 'btn btn-primary btn-sm',
  'bs-outline-primary': 'btn btn-outline-primary btn-sm',
  'bs-outline-secondary': 'btn btn-outline-secondary btn-sm',
  'bs-outline-danger': 'btn btn-outline-danger btn-sm',
  'bs-outline-warning': 'btn btn-outline-warning btn-sm',
};
export const actionBtn = (text, variant, onClick, extra = {}) =>
  btn(text, BTN_VARIANTS[variant] || variant, onClick, extra);
export const pEl = (text, className, extra = {}) => el('p', { className, text, ...extra });
export const spanEl = (text, className, extra = {}) => el('span', { className, text, ...extra });
export const strongEl = (text, extra = {}) => el('strong', { text, ...extra });
const summaryEl = (text, className = null) => el('summary', { className, text });
export const detailsEl = (summaryText, className, props, ...children) =>
  el('details', { className, ...props }, summaryEl(summaryText), ...children);
export const liEl = (text, dataset = null) => el('li', { dataset, text });
export const divEl = (className, ...children) => el('div', { className }, ...children);
export function isNearBottom(element, threshold = 40) {
  if (!element) return false;
  return element.scrollHeight - element.scrollTop - (element.clientHeight || 0) <= threshold;
}
export function scrollToBottom(element) {
  if (!element) return;
  const top = element.scrollHeight;
  if (typeof element.scrollTo === 'function') element.scrollTo({ top, behavior: 'instant' });
  else element.scrollTop = top;
}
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
