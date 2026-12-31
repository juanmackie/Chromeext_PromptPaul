/**
 * @fileoverview Bounded tool_complete event summaries for page tools.
 * @module ToolCompleteEvent
 */
import {
  isPageActionName,
  isPageManualInterventionActionName,
  isPageTabActionName,
  isPageUserInputActionName,
} from '../utils/pageActionPolicy.js';
import { containsSecretValue } from '../utils/secretValueFilter.js';

export const PAGE_TOOL_COMPLETE_RESULT_MAX_BYTES = 512;
const MAX_CODE_CHARS = 64;
const MAX_TEXT_CHARS = 160;
const MAX_TOKEN_CHARS = 64;
const textEncoder = new TextEncoder();

export function isPageToolName(value) {
  const name = String(value || '');
  return (
    isPageActionName(name) ||
    isPageTabActionName(name) ||
    isPageUserInputActionName(name) ||
    isPageManualInterventionActionName(name) ||
    name === 'page_record_note' ||
    name === 'page_update_plan'
  );
}

function boundedText(value, maxChars) {
  if (typeof value !== 'string') return '';
  const text = value.replace(/\s+/g, ' ').trim();
  if (!text) return '';
  if (containsSecretValue(text)) return '[redacted]';
  return text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text;
}

function boundedToken(value, maxChars = MAX_TOKEN_CHARS) {
  if (typeof value !== 'string') return '';
  const token = value.trim();
  if (!token || !/^[A-Za-z0-9_.:-]+$/.test(token)) return '';
  return token.length > maxChars ? token.slice(0, maxChars) : token;
}

function summarizeReceipt(receipt) {
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) return null;
  const summary = {};
  const disposition = boundedToken(receipt.disposition, 32);
  if (disposition) summary.disposition = disposition;
  const actionName = boundedToken(receipt.actionName, 64);
  if (actionName) summary.actionName = actionName;
  const evidence = receipt.evidence;
  if (evidence && typeof evidence === 'object' && !Array.isArray(evidence)) {
    const safeEvidence = {};
    for (const [key, maxChars] of [
      ['kind', 64],
      ['code', 64],
      ['scope', 32],
    ]) {
      const value = boundedToken(evidence[key], maxChars);
      if (value) safeEvidence[key] = value;
    }
    for (const key of ['matched', 'changed', 'pageEffectObserved']) {
      if (typeof evidence[key] === 'boolean') safeEvidence[key] = evidence[key];
    }
    if (Object.keys(safeEvidence).length) summary.evidence = safeEvidence;
  }
  return Object.keys(summary).length ? summary : null;
}

function summarizeOutcome(outcome) {
  if (!outcome || typeof outcome !== 'object' || Array.isArray(outcome)) return null;
  const summary = {};
  for (const [key, maxChars] of [
    ['status', 24],
    ['reason', 64],
  ]) {
    const value = boundedToken(outcome[key], maxChars);
    if (value) summary[key] = value;
  }
  if (['approval', 'answer', 'manual'].includes(outcome.waiting)) summary.waiting = outcome.waiting;
  for (const key of ['taskComplete', 'unverified', 'notDelivered', 'verified', 'declined']) {
    if (typeof outcome[key] === 'boolean') summary[key] = outcome[key];
  }
  for (const key of ['completedSteps', 'blockedSteps', 'remainingSteps']) {
    const value = Number(outcome[key]);
    if (outcome[key] !== undefined && Number.isFinite(value)) {
      summary[key] = Math.min(1_000, Math.max(0, Math.floor(value)));
    }
  }
  return Object.keys(summary).length ? summary : null;
}

const summaryBytes = (summary) => textEncoder.encode(JSON.stringify(summary)).byteLength;

function limitSummarySize(summary) {
  let bytes = summaryBytes(summary);
  while (bytes > PAGE_TOOL_COMPLETE_RESULT_MAX_BYTES) {
    let trimmed = false;
    for (const key of ['notice', 'message', 'error', 'code', 'summary']) {
      const value = summary[key];
      if (typeof value !== 'string' || !value) continue;
      const excess = bytes - PAGE_TOOL_COMPLETE_RESULT_MAX_BYTES;
      const keep = Math.max(0, value.length - Math.ceil(excess / 2) - 1);
      if (keep <= 0) delete summary[key];
      else summary[key] = value.slice(0, keep);
      trimmed = true;
      bytes = summaryBytes(summary);
      if (bytes <= PAGE_TOOL_COMPLETE_RESULT_MAX_BYTES) break;
    }
    if (!trimmed) break;
  }
  for (const key of ['outcome', 'receipt', 'disposition', 'ok', 'actionReceipt']) {
    if (bytes <= PAGE_TOOL_COMPLETE_RESULT_MAX_BYTES) break;
    if (key in summary) {
      delete summary[key];
      bytes = summaryBytes(summary);
    }
  }
  return summary;
}

/** Summarizes a Hermes server tool completion with the shared byte and secret bounds. */
export function summarizeHermesServerToolResult(result) {
  const safe = result && typeof result === 'object' && !Array.isArray(result) ? result : {};
  const summary = {};
  summary.success = typeof safe.success === 'boolean' ? safe.success : true;
  const text = boundedText(safe.summary, MAX_TEXT_CHARS);
  if (text) summary.summary = text;
  return limitSummarySize(summary);
}

export function summarizePageToolResult(result) {
  const outer = result && typeof result === 'object' && !Array.isArray(result) ? result : {};
  const inner =
    outer.result && typeof outer.result === 'object' && !Array.isArray(outer.result)
      ? outer.result
      : outer;
  const summary = {};
  if (typeof outer.success === 'boolean') summary.success = outer.success;
  else if (typeof inner.success === 'boolean') summary.success = inner.success;
  else summary.success = true;
  if (typeof inner.ok === 'boolean') summary.ok = inner.ok;
  for (const key of ['error', 'code', 'message', 'notice']) {
    const text = boundedText(inner[key], key === 'code' ? MAX_CODE_CHARS : MAX_TEXT_CHARS);
    if (text) summary[key] = text;
  }
  const actionReceipt = summarizeReceipt(inner.actionReceipt);
  if (actionReceipt) summary.actionReceipt = actionReceipt;
  const receipt = summarizeReceipt(inner.receipt);
  if (receipt) summary.receipt = receipt;
  const disposition = boundedToken(inner.disposition, 32);
  if (disposition) summary.disposition = disposition;
  const outcome = summarizeOutcome(inner.outcome);
  if (outcome) summary.outcome = outcome;
  return limitSummarySize(summary);
}

export function buildToolCompleteEvent(toolCall, result) {
  return {
    type: 'tool_complete',
    toolCall,
    result: isPageToolName(toolCall?.function?.name) ? summarizePageToolResult(result) : result,
  };
}
