/**
 * @fileoverview Observable page-change signals for Act progress detection.
 * @module ActPageSignals
 */
import { buildIndexedPageRegions, diffPageActionSnapshots } from '../utils/pageActionScopeDiff.js';
import { hasObservedPageScrollMovement } from './ActScrollState.js';
import { makeActSnapshotStateKey } from './ActWorkingMemory.js';
export const pageFocusIdentity = (snapshot) => {
  const focused =
    snapshot?.focusedElement ||
    (Array.isArray(snapshot?.elements)
      ? snapshot.elements.find((element) => element?.focused === true)
      : null);
  const rawKey = String(focused?.elementKey || '');
  const separator = rawKey.lastIndexOf(':');
  const focusedKey =
    separator > 0 && /^(?:page|frames)-[^:]+$/u.test(rawKey.slice(0, separator))
      ? rawKey.slice(separator + 1)
      : rawKey;
  return {
    focusedIndex: Number.isInteger(focused?.index) ? focused.index : null,
    focusedLabel: String(focused?.label || focused?.name || '').trim(),
    focusedKey,
  };
};
export const pageRegionSignature = (snapshot) => {
  if (!snapshot) return '';
  const regions =
    Array.isArray(snapshot.regions) && snapshot.regions.length > 0
      ? snapshot.regions
      : buildIndexedPageRegions(snapshot);
  return JSON.stringify(
    regions.map((region) => ({
      id: String(region?.id || ''),
      indices: Array.isArray(region?.indices) ? region.indices : [],
      elementCount: Number(region?.elementCount) || 0,
    }))
  );
};
const EMPTY_SIGNALS = {
  fingerprintChanged: false,
  urlChanged: false,
  scopeChanged: false,
  focusChanged: false,
  scrollChanged: false,
  stateChanged: false,
};
const changedValue = (a, b) => Boolean(a && b && a !== b);
export const pageChangeSignals = (previousSnapshot, nextSnapshot, scopeDiff = null) => {
  if (!previousSnapshot || !nextSnapshot) return EMPTY_SIGNALS;
  const previousFocus = pageFocusIdentity(previousSnapshot);
  const nextFocus = pageFocusIdentity(nextSnapshot);
  const diff = scopeDiff || diffPageActionSnapshots(previousSnapshot, nextSnapshot);
  return {
    fingerprintChanged: changedValue(previousSnapshot.fingerprint, nextSnapshot.fingerprint),
    urlChanged: changedValue(previousSnapshot.url, nextSnapshot.url),
    scopeChanged:
      Number(diff?.changedCount || 0) > 0 ||
      pageRegionSignature(previousSnapshot) !== pageRegionSignature(nextSnapshot),
    focusChanged:
      previousFocus.focusedIndex !== nextFocus.focusedIndex ||
      previousFocus.focusedLabel !== nextFocus.focusedLabel ||
      previousFocus.focusedKey !== nextFocus.focusedKey,
    scrollChanged: hasObservedPageScrollMovement(previousSnapshot, nextSnapshot),
    stateChanged: changedValue(
      makeActSnapshotStateKey(previousSnapshot),
      makeActSnapshotStateKey(nextSnapshot)
    ),
  };
};
export const hasObservedPageChange = (signals) =>
  Boolean(signals && Object.values(signals).some(Boolean));
const ALERT_TEXT_MAX_CHARS = 200;
const BENIGN_ALERT_PATTERN =
  /\b(?:0|no|zero)\s+(?:errors?|warnings?|failures?|failed|issues?)\b|\b(?:errors?|warnings?|failures?|failed)\s*:\s*0\b|\bwithout\s+(?:errors?|warnings?|failures?)\b/giu;
const ALERT_SIGNAL_PATTERN =
  /\berrors?\b|\bfailed\b|\bfailures?\b|\bwarnings?\b|\binvalid\b|\bincorrect\b|\bexpired\b|\bdenied\b|\bnot\s+found\b|\boffline\b|\bdisconnected\b|\bare\s+you\s+sure\b|\btry\s+again\b|\bwent\s+wrong\b|\bis\s+required\b|\bunable\s+to\b|\b(?:cannot|can['\u2019]t)\b/iu;
const ELEMENT_ALERT_FIELDS = [
  'label',
  'text',
  'ariaLabel',
  'heading',
  'name',
  'title',
  'placeholder',
  'error',
];
const ELEMENT_SIGNATURE_FIELDS = ['role', 'tag', 'type', ...ELEMENT_ALERT_FIELDS];
const normalizeAlertWhitespace = (value) =>
  String(value ?? '')
    .replace(/\s+/gu, ' ')
    .trim();
const normalizeAlertKey = (value) => normalizeAlertWhitespace(value).toLowerCase();
const strippedAlertText = (value) =>
  normalizeAlertWhitespace(normalizeAlertWhitespace(value).replace(BENIGN_ALERT_PATTERN, ' '));
const matchAlertText = (value) => {
  const text = strippedAlertText(value);
  if (!text || !ALERT_SIGNAL_PATTERN.test(text)) return '';
  return text.slice(0, ALERT_TEXT_MAX_CHARS).trim();
};
const elementSignature = (element) =>
  JSON.stringify(
    ELEMENT_SIGNATURE_FIELDS.map((field) =>
      element && typeof element[field] === 'string' ? normalizeAlertKey(element[field]) : ''
    )
  );
const newlyPresentElements = (previousElements, nextElements) => {
  const remaining = new Map();
  for (const element of Array.isArray(previousElements) ? previousElements : []) {
    const signature = elementSignature(element);
    remaining.set(signature, (remaining.get(signature) || 0) + 1);
  }
  const added = [];
  for (const element of Array.isArray(nextElements) ? nextElements : []) {
    const signature = elementSignature(element);
    const count = remaining.get(signature) || 0;
    if (count > 0) remaining.set(signature, count - 1);
    else added.push(element);
  }
  return added;
};
const itemAlertText = (item) => {
  if (typeof item === 'string') return item;
  if (!item || typeof item !== 'object' || item.sensitive === true) return '';
  for (const field of ['text', 'label', 'message', 'title', 'content', 'heading', 'ariaLabel']) {
    if (typeof item[field] === 'string' && item[field].trim()) return item[field];
  }
  return '';
};
const newListAlertText = (previousItems, nextItems) => {
  const remaining = new Map();
  for (const item of Array.isArray(previousItems) ? previousItems : []) {
    const key = normalizeAlertKey(itemAlertText(item));
    if (key) remaining.set(key, (remaining.get(key) || 0) + 1);
  }
  for (const item of Array.isArray(nextItems) ? nextItems : []) {
    if (!item || item.sensitive === true) continue;
    const raw = itemAlertText(item);
    const key = normalizeAlertKey(raw);
    if (!key) continue;
    const count = remaining.get(key) || 0;
    if (count > 0) {
      remaining.set(key, count - 1);
      continue;
    }
    const matched = matchAlertText(raw);
    if (matched) return matched;
  }
  return '';
};
const textSegments = (value) =>
  String(value ?? '')
    .split(/(?:\r?\n)+/u)
    .flatMap((line) => normalizeAlertWhitespace(line).split(/(?<=[.!?])\s+/u))
    .map(normalizeAlertWhitespace)
    .filter(Boolean);
const newTextAlertText = (previousText, nextText) => {
  if (typeof nextText !== 'string' || !nextText.trim()) return '';
  const remaining = new Map();
  for (const segment of textSegments(previousText)) {
    const key = normalizeAlertKey(segment);
    remaining.set(key, (remaining.get(key) || 0) + 1);
  }
  for (const segment of textSegments(nextText)) {
    const key = normalizeAlertKey(segment);
    const count = remaining.get(key) || 0;
    if (count > 0) {
      remaining.set(key, count - 1);
      continue;
    }
    const matched = matchAlertText(segment);
    if (matched) return matched;
  }
  return '';
};
const elementAlertText = (element) => {
  if (!element || typeof element !== 'object' || element.sensitive === true) return '';
  for (const field of ELEMENT_ALERT_FIELDS) {
    if (typeof element[field] !== 'string' || !element[field].trim()) continue;
    const matched = matchAlertText(element[field]);
    if (matched) return matched;
  }
  return '';
};
export const detectUnexpectedPageAlert = (previousSnapshot, nextSnapshot) => {
  if (!previousSnapshot || !nextSnapshot) return { detected: false, text: '' };
  let matched = '';
  for (const element of newlyPresentElements(previousSnapshot.elements, nextSnapshot.elements)) {
    matched = elementAlertText(element);
    if (matched) break;
  }
  if (!matched)
    matched =
      newListAlertText(previousSnapshot.alerts, nextSnapshot.alerts) ||
      newListAlertText(previousSnapshot.dialogs, nextSnapshot.dialogs) ||
      newListAlertText(previousSnapshot.formNotices, nextSnapshot.formNotices) ||
      newTextAlertText(previousSnapshot.pageText, nextSnapshot.pageText) ||
      (typeof previousSnapshot.content === 'string'
        ? newTextAlertText(previousSnapshot.content, nextSnapshot.content)
        : '');
  return matched ? { detected: true, text: matched } : { detected: false, text: '' };
};
