/**
 * @fileoverview Minimal DOM element stub for chat UI modules that build nodes
 * with `document.createElement`. It supports only the operations those modules
 * use: attributes, children, listeners, text, value, disabled, focus, remove,
 * and attribute/tag querySelector. The project has no DOM test dependency.
 * @module fakeDom
 */

export class FakeElement {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.attributes = {};
    this.listeners = {};
    this.textContent = '';
    this.value = '';
    this.checked = false;
    this.disabled = false;
    this.hidden = false;
    this.parent = null;
  }

  setAttribute(name, value) {
    this.attributes[name] = String(value);
  }

  appendChild(child) {
    child.parent = this;
    this.children.push(child);
    return child;
  }

  append(...children) {
    for (const child of children) this.appendChild(child);
  }

  addEventListener(type, listener) {
    (this.listeners[type] ||= []).push(listener);
  }

  dispatch(type) {
    for (const listener of this.listeners[type] || []) listener({ type });
  }

  async click() {
    for (const listener of this.listeners.click || []) await listener({ type: 'click' });
  }

  remove() {
    if (!this.parent) return;
    this.parent.children = this.parent.children.filter((child) => child !== this);
    this.parent = null;
  }

  focus() {
    fakeDocument.activeElement = this;
  }

  querySelector(selector) {
    const matches = (element) => {
      if (selector.startsWith('[') && selector.endsWith(']')) {
        return element.attributes[selector.slice(1, -1)] !== undefined;
      }
      return element.tagName === selector.toUpperCase();
    };
    const walk = (element) => {
      for (const child of element.children) {
        if (matches(child)) return child;
        const found = walk(child);
        if (found) return found;
      }
      return null;
    };
    return walk(this);
  }

  text() {
    return [this.textContent, ...this.children.map((child) => child.text())]
      .filter(Boolean)
      .join(' ');
  }
}

export const fakeDocument = {
  activeElement: null,
  createElement: (tag) => new FakeElement(tag),
};

/**
 * First descendant carrying the given attribute, whatever its value.
 * @param {FakeElement} root
 * @param {string} name
 * @returns {FakeElement|null}
 */
export function findByAttribute(root, name) {
  return root.querySelector(`[${name}]`);
}
