/** @fileoverview Secret-value detection for task notes, checklists, and checkpoints. Matches literal secret values (API key prefixes, bearer tokens, credential assignments, card numbers) without matching ordinary topic words like token or payment.
 * @module secretValueFilter */
const SECRET_VALUE_PATTERNS = Object.freeze([
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/i,
  /\b(?:sk|pk|rk|ak)-[A-Za-z0-9_-]{8,}\b/i,
  /\bAIza[0-9A-Za-z_-]{8,}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{8,}\b/i,
  /\bxox[abposr]-[A-Za-z0-9-]{8,}\b/i,
  /\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]*/,
  /\b(?:password|passcode|passwd|pwd|secret|api[ _-]?key|access[ _-]?key|private[ _-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|token)\s*[:=]\s*["']?[^\s"',;]+/i,
  /\b(?:cvv|cvc)\s*[:=]\s*\d{3,4}\b/i,
  /\b(?:otp|2fa|pin)\s*[:=]\s*\d{4,8}\b/i,
  /\b(?:\d[ -]?){12,18}\d\b/,
  /\b(?:password|passcode|passwd|pin)\s+(?:is\s+)?(?=[A-Za-z0-9!@#$%^&*._-]*\d)[A-Za-z0-9!@#$%^&*._-]{4,}\b/i,
  /\b-----BEGIN [A-Z ]*PRIVATE KEY-----/i,
]);
export function containsSecretValue(value) {
  const text = String(value ?? '');
  return Boolean(text) && SECRET_VALUE_PATTERNS.some((pattern) => pattern.test(text));
}
