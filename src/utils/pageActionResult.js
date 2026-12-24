/** @fileoverview Compact model-facing Act results, preserving internal snapshot evidence.
 * @module pageActionResult */
import { sanitizePageActionUrl } from './pageDom.js';
const EDITABLE_LIMIT = 32;
const EDITABLE_ATTRIBUTE_KEYS = 'role name type label placeholder title'.split(' ');
const MENU_ATTRIBUTE_KEYS =
  'role haspopup expanded disabled label name title text resultContext'.split(' ');
const ACTIONABLE_ATTRIBUTE_KEYS =
  'role haspopup expanded current selected disabled label name title text resultContext'.split(' ');
const ACTIONABLE_TAGS = 'a button input select textarea summary'.split(' ');
const ACTIONABLE_ROLES = 'button link option menuitem tab checkbox radio switch'.split(' ');
const DECISION_GUIDE =
  'MIND2WEB DECISION: Predict the next annotated step, not the shortest route to completion. ' +
  'For browsing, lower depth is the parent; open a relevant matching section parent or an “Open/Show … menu” control before its child link. ' +
  'For search, use an observed field only when its label accepts the requested entity. For input, ' +
  'follow the field label: a city/point-of-interest field gets the city; otherwise keep a task-supplied ' +
  'state as its USPS two-letter code.';
const isMalformedMind2WebControl = (element) => {
  const value = String(element?.value || '');
  return /<[^>]+>\s*(?:Image is not internal|Cannot convert SVG to code)/iu.test(value);
};
const tagOf = (element) => String(element?.tag || '').toLowerCase();
const roleOf = (element) => String(element?.role || '').toLowerCase();
const normalizedLabel = (element) =>
  String(element?.label || element?.text || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
const isUnusableControl = (element) =>
  element?.sensitive === true || isMalformedMind2WebControl(element);
function omitInternalDomId(element) {
  if (!element || typeof element !== 'object' || Array.isArray(element)) return element;
  return Object.fromEntries(Object.entries(element).filter(([key]) => key !== 'domId'));
}
function compactResult(result) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return result;
  const compact = { ...result };
  if (result.snapshot) {
    const snapshot = result.snapshot;
    const links = (Array.isArray(snapshot.elements) ? snapshot.elements : [])
      .filter((element) => typeof element?.href === 'string')
      .slice(0, 32)
      .map((element) => ({
        index: element.index,
        label: String(element.label || element.text || 'link').slice(0, 120),
        href: sanitizePageActionUrl(element.href),
        opensNewTab: String(element.target || '').toLowerCase() === '_blank',
      }))
      .filter((link) => /^https?:\/\//i.test(link.href));
    compact.snapshot = {
      snapshotId: snapshot.snapshotId,
      url: snapshot.url,
      title: snapshot.title,
      header: snapshot.header,
      content: snapshot.content,
      readableContent: snapshot.readableContent,
      scroll: snapshot.scroll,
      scrollContainers: snapshot.scrollContainers,
      formNotices: snapshot.formNotices,
      routeChanged: snapshot.routeChanged,
      regions: snapshot.regions?.map(({ id, elementCount }) => ({ id, elementCount })),
      focusedElement: omitInternalDomId(snapshot.focusedElement),
      truncated: snapshot.truncated,
      links,
    };
  }
  if (Array.isArray(result.results)) compact.results = result.results.map(compactResult);
  return compact;
}
const compactEnvelope = (result) =>
  result?.result ? { ...result, result: compactResult(result.result) } : compactResult(result);
export const serializePageActionResult = (result) =>
  typeof result === 'string' ? result : JSON.stringify(compactEnvelope(result));
function describeMind2WebControl(element, keys, outlineDepths) {
  const attributes = keys
    .map((key) => {
      const rawValue = element?.[key];
      if (typeof rawValue === 'boolean') return `${key}=${rawValue}`;
      const value = String(rawValue || '')
        // eslint-disable-next-line no-control-regex
        .replace(/[\u0000-\u001f\u007f]/gu, ' ')
        .replace(/\s+/gu, ' ')
        .trim()
        .slice(0, 96);
      return value ? `${key}=${JSON.stringify(value)}` : '';
    })
    .filter(Boolean)
    .join(' ');
  const outlineDepth = outlineDepths.get(Number(element.index));
  const depthAttribute = Number.isInteger(outlineDepth) ? `depth=${outlineDepth}` : '';
  const serializedAttributes = [attributes, depthAttribute].filter(Boolean).join(' ');
  return `[${Number(element.index)}] <${String(element.tag || 'input').toLowerCase()}${
    serializedAttributes ? ` ${serializedAttributes}` : ''
  }>`.slice(0, 320);
}
export function serializeMind2WebPageActionResult(result) {
  if (typeof result === 'string') return result;
  const serialized = compactEnvelope(result);
  const sourceSnapshot = result?.result?.snapshot || result?.snapshot;
  const modelSnapshot = serialized?.result?.snapshot || serialized?.snapshot;
  if (!sourceSnapshot || !modelSnapshot || !Array.isArray(sourceSnapshot.elements)) {
    return JSON.stringify(serialized);
  }
  const editable = sourceSnapshot.elements.filter((element) => {
    const tag = tagOf(element);
    return (
      !isUnusableControl(element) &&
      (['input', 'textarea', 'select'].includes(tag) || element?.editable === true)
    );
  });
  const actionable = sourceSnapshot.elements.filter(
    (element) =>
      !isUnusableControl(element) &&
      (ACTIONABLE_TAGS.includes(tagOf(element)) || ACTIONABLE_ROLES.includes(roleOf(element)))
  );
  if (editable.length === 0 && actionable.length === 0) return JSON.stringify(serialized);
  const linkControls = actionable.filter((element) => tagOf(element) === 'a');
  const sectionAndMenuControls = actionable.filter((element) => {
    const label = String(element?.label || element?.text || '').trim();
    const normalized = normalizedLabel(element);
    const index = Number(element.index);
    const matchingChild =
      tagOf(element) === 'button' &&
      normalized.length > 2 &&
      linkControls.some(
        (link) =>
          Number(link.index) > index &&
          Number(link.index) <= index + 12 &&
          normalizedLabel(link).includes(normalized)
      );
    return (
      matchingChild ||
      Boolean(element?.haspopup) ||
      element?.expanded === false ||
      /^(open|show)\b.*\b(menu|navigation)\b/iu.test(label)
    );
  });
  const sectionAndMenuIndexes = new Set(sectionAndMenuControls.map((element) => element.index));
  const remainingActionable = actionable.filter(
    (element) => !sectionAndMenuIndexes.has(element.index)
  );
  const malformedIndexes = new Set(
    sourceSnapshot.elements
      .filter(isMalformedMind2WebControl)
      .map((element) => Number(element.index))
  );
  const cleanOutline = String(sourceSnapshot.content || '')
    .split('\n')
    .filter((line) => {
      const match = /^\s*\[(\d+)\] </u.exec(line);
      return !match || !malformedIndexes.has(Number(match[1]));
    });
  const outlineDepths = new Map();
  for (const line of cleanOutline) {
    const match = /^(\s*)\[(\d+)\] </u.exec(line);
    if (match) outlineDepths.set(Number(match[2]), Math.floor(match[1].length / 2));
  }
  const editableLines = editable
    .slice(0, EDITABLE_LIMIT)
    .map((element) => describeMind2WebControl(element, EDITABLE_ATTRIBUTE_KEYS, outlineDepths));
  const sectionAndMenuLines = sectionAndMenuControls
    .slice(0, EDITABLE_LIMIT)
    .map((element) => describeMind2WebControl(element, MENU_ATTRIBUTE_KEYS, outlineDepths));
  const actionableLines = remainingActionable
    .slice(0, 64)
    .map((element) => describeMind2WebControl(element, ACTIONABLE_ATTRIBUTE_KEYS, outlineDepths));
  const sections = [
    [
      editableLines,
      editable.length,
      'EDITABLE CONTROLS (observed; indexes match the page outline):',
      'editable controls',
    ],
    [
      sectionAndMenuLines,
      sectionAndMenuControls.length,
      'MENU AND MATCHING SECTION PARENTS (check these before leaf links when browsing):',
      'menu/section parents',
    ],
    [
      actionableLines,
      actionable.length,
      'ACTIONABLE CONTROLS (observed; indexes match the page outline):',
      'actionable controls',
    ],
  ];
  const inventory = [
    ...sections.flatMap(([lines, total, heading, omittedLabel]) => {
      if (!lines.length) return [];
      const omitted =
        total > lines.length
          ? [`At least ${total - lines.length} more ${omittedLabel} were omitted.`]
          : [];
      return [heading, ...lines, ...omitted, ''];
    }),
    'FULL PAGE OUTLINE:',
    cleanOutline.join('\n'),
  ].join('\n');
  const inventoryLimit = 32_000 - DECISION_GUIDE.length - 2;
  modelSnapshot.content = `${inventory.slice(0, inventoryLimit).trimEnd()}\n\n${DECISION_GUIDE}`;
  return JSON.stringify(serialized);
}
