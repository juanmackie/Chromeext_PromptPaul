/** @fileoverview Lightweight YAML frontmatter subset parser and serializer for Agent Skills metadata: scalars, inline arrays, block arrays, and maps.
 * @module skillFrontmatter */
export const normalizeLineEndings = (value) => value.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
export function parseFrontmatter(text) {
  const result = {};
  const lines = normalizeLineEndings(text).split('\n');
  let index = 0;
  while (index < lines.length) {
    const rawLine = lines[index];
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      index += 1;
      continue;
    }
    if (countIndent(rawLine) !== 0) {
      throw new Error(`Invalid frontmatter at line ${index + 1}: unexpected indentation`);
    }
    const fieldMatch = rawLine.match(/^([A-Za-z0-9][A-Za-z0-9_-]*):(?:\s*(.*))?$/);
    if (!fieldMatch) {
      throw new Error(`Invalid frontmatter at line ${index + 1}: expected 'key: value'`);
    }
    const key = fieldMatch[1];
    const rawValue = typeof fieldMatch[2] === 'string' ? fieldMatch[2] : '';
    if (rawValue !== '') {
      result[key] = parseValue(rawValue);
      index += 1;
      continue;
    }
    const nestedLines = [];
    let nextIndex = index + 1;
    while (nextIndex < lines.length) {
      const line = lines[nextIndex];
      const trimmedLine = line.trim();
      if (!trimmedLine) {
        nestedLines.push(line);
        nextIndex += 1;
        continue;
      }
      if (countIndent(line) < 2) break;
      nestedLines.push(line.slice(2));
      nextIndex += 1;
    }
    const nested = { lines: nestedLines, nextIndex };
    if (key === 'metadata') {
      result[key] =
        tryParseMetadataJson(nested.lines) ?? parseMetadataBlock(nested.lines, index + 1);
    } else if (
      nested.lines.length > 0 &&
      nested.lines.every((line) => line.trim().startsWith('- '))
    ) {
      result[key] = nested.lines.map((line) => parseScalar(line.trim().slice(2)));
    } else if (nested.lines.length > 0) {
      result[key] = nested.lines
        .map((line) => line.trim())
        .join('\n')
        .trim();
    } else {
      result[key] = '';
    }
    index = nested.nextIndex;
  }
  return result;
}
function parseValue(rawValue) {
  const trimmed = rawValue.trim();
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) return parseInlineArray(trimmed);
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    for (const candidate of [trimmed, trimmed.replace(/'/g, '"')]) {
      try {
        return JSON.parse(candidate);
        // eslint-disable-next-line no-empty
      } catch (_) {}
    }
  }
  return parseScalar(trimmed);
}
function parseInlineArray(value) {
  const inner = value.slice(1, -1).trim();
  if (!inner) return [];
  const items = [];
  let current = '';
  let quote = null;
  let escaped = false;
  for (const character of inner) {
    if (escaped) {
      current += character;
      escaped = false;
    } else if (character === '\\') {
      escaped = true;
      current += character;
    } else if ((character === '"' || character === "'") && !quote) {
      quote = character;
      current += character;
    } else if (quote && character === quote) {
      quote = null;
      current += character;
    } else if (!quote && character === ',') {
      items.push(parseScalar(current));
      current = '';
    } else {
      current += character;
    }
  }
  if (current.trim() !== '') items.push(parseScalar(current));
  return items;
}
function parseScalar(rawValue) {
  const trimmed = rawValue.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    const value = trimmed.slice(1, -1);
    if (trimmed[0] === "'") return value.replace(/''/g, "'");
    return value
      .replace(/\\"/g, '"')
      .replace(/\\n/g, '\n')
      .replace(/\\r/g, '\r')
      .replace(/\\t/g, '\t')
      .replace(/\\\\/g, '\\');
  }
  return trimmed;
}
function tryParseMetadataJson(lines) {
  if (!lines || lines.length === 0) return null;
  const joined = lines.join('\n').trim();
  if (!joined.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(joined);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch (_) {
    return null;
  }
}
function parseMetadataBlock(lines, baseLineNumber) {
  const metadata = {};
  for (let index = 0; index < lines.length; index += 1) {
    const trimmed = lines[index].trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const match = trimmed.match(/^([^:#][^:]*):\s*(.*)$/);
    if (!match) throw new Error(`Invalid metadata entry at line ${baseLineNumber + index + 1}`);
    const key = match[1];
    const rawVal = match[2];
    if (rawVal && (rawVal.trim().startsWith('{') || rawVal.trim().startsWith('['))) {
      try {
        metadata[key] = JSON.parse(rawVal.trim());
        continue;
        // eslint-disable-next-line no-empty
      } catch (_) {}
    }
    metadata[key] = parseScalar(rawVal);
  }
  return metadata;
}
function countIndent(line) {
  let count = 0;
  while (count < line.length && line[count] === ' ') count += 1;
  return count;
}
export function formatYamlString(value) {
  const escaped = String(value)
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\t/g, '\\t');
  return `"${escaped}"`;
}
