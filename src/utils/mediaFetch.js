/**
 * @fileoverview Safe public-media URL validation and bounded response reads.
 * @module mediaFetch
 */

import { isValidHttpUrl } from './validation.js';

export const MAX_MEDIA_BYTES = 20 * 1024 * 1024;
export const MEDIA_FETCH_TIMEOUT_MS = 30_000;

function parseIpv4Octets(host) {
  const parts = String(host || '').split('.');
  if (parts.length !== 4) return null;
  const octets = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/u.test(part)) return null;
    const value = Number(part);
    if (!Number.isInteger(value) || value < 0 || value > 255) return null;
    octets.push(value);
  }
  return octets;
}

function isPrivateIpv4Octets(octets) {
  const [first, second, third] = octets;
  return (
    first === 0 ||
    first === 10 ||
    first === 127 ||
    (first === 100 && second >= 64 && second <= 127) ||
    (first === 169 && second === 254) ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 0 && (third === 0 || third === 2)) ||
    (first === 192 && second === 168) ||
    (first === 198 && (second === 18 || second === 19)) ||
    (first === 198 && second === 51 && third === 100) ||
    (first === 203 && second === 0 && third === 113) ||
    first >= 224
  );
}

function parseIpv6Groups(rawHost) {
  let host = String(rawHost || '').toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  const zone = host.indexOf('%');
  if (zone !== -1) host = host.slice(0, zone);
  let embeddedIpv4 = null;
  if (host.includes('.')) {
    const lastColon = host.lastIndexOf(':');
    if (lastColon === -1) return null;
    const v4 = parseIpv4Octets(host.slice(lastColon + 1));
    if (!v4) return null;
    embeddedIpv4 = v4;
    const high = ((v4[0] << 8) | v4[1]).toString(16);
    const low = ((v4[2] << 8) | v4[3]).toString(16);
    host = `${host.slice(0, lastColon)}:${high}:${low}`;
  }
  const parts = host.split('::');
  if (parts.length > 2) return null;
  const parseGroups = (items) => {
    const values = [];
    for (const item of items) {
      if (!/^[0-9a-f]{1,4}$/u.test(item)) return null;
      values.push(parseInt(item, 16));
    }
    return values;
  };
  const left = parseGroups(parts[0] ? parts[0].split(':') : []);
  const right = parseGroups(parts.length === 2 && parts[1] ? parts[1].split(':') : []);
  if (!left || !right) return null;
  let groups;
  if (parts.length === 1) {
    if (left.length !== 8) return null;
    groups = left;
  } else {
    if (left.length + right.length > 7) return null;
    groups = [...left, ...Array(8 - left.length - right.length).fill(0), ...right];
  }
  return { groups, embeddedIpv4 };
}

function ipv4OctetsFromGroups(highGroup, lowGroup) {
  return [highGroup >> 8, highGroup & 0xff, lowGroup >> 8, lowGroup & 0xff];
}

function isPrivateIpv6(rawHost) {
  const parsed = parseIpv6Groups(rawHost);
  if (!parsed) return true;
  const { groups, embeddedIpv4 } = parsed;
  const first = groups[0];
  if (groups.every((group) => group === 0)) return true;
  if (groups.slice(0, 7).every((group) => group === 0) && groups[7] === 1) return true;
  if ((first & 0xfe00) === 0xfc00) return true;
  if ((first & 0xfe00) === 0xfe00) return true;
  if ((first & 0xff00) === 0xff00) return true;
  if (first === 0 && groups.slice(1, 5).every((group) => group === 0)) {
    if (groups[5] === 0xffff)
      return isPrivateIpv4Octets(ipv4OctetsFromGroups(groups[6], groups[7]));
    if (embeddedIpv4) return isPrivateIpv4Octets(embeddedIpv4);
    return true;
  }
  if (
    first === 0x0064 &&
    groups[1] === 0xff9b &&
    groups.slice(2, 6).every((group) => group === 0)
  ) {
    if (isPrivateIpv4Octets(ipv4OctetsFromGroups(groups[6], groups[7]))) return true;
  }
  if (first === 0x2002) {
    if (isPrivateIpv4Octets(ipv4OctetsFromGroups(groups[1], groups[2]))) return true;
  }
  if (first === 0x2001 && groups[1] === 0x0db8) return true;
  if (first === 0x2001 && groups[1] === 0x0002 && groups[2] === 0) return true;
  if (first === 0x3fff && (groups[1] & 0xf000) === 0) return true;
  if (first === 0x0100 && groups.slice(1, 4).every((group) => group === 0)) return true;
  return false;
}

/**
 * Check whether a URL hostname is local, private, or otherwise non-public.
 * Host classification only; URL validity and length limits stay with callers.
 * @param {unknown} hostname
 * @returns {boolean}
 */
export function isPrivateHostname(hostname) {
  let host = String(hostname || '')
    .toLowerCase()
    .replace(/\.$/u, '');
  if (!host) return true;
  if (host.startsWith('[') || host.endsWith(']')) {
    if (!(host.startsWith('[') && host.endsWith(']'))) return true;
    return isPrivateIpv6(host.slice(1, -1));
  }
  if (host.includes(':')) return isPrivateIpv6(host);
  const octets = parseIpv4Octets(host);
  if (octets) return isPrivateIpv4Octets(octets);
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.home.arpa')
  ) {
    return true;
  }
  // Single-label hosts resolve on local networks, not the public DNS root.
  return !host.includes('.');
}

/**
 * Check whether a media URL is an HTTP(S) URL on a non-private host.
 * @param {unknown} url - Candidate URL.
 * @returns {boolean}
 */
export function isSafePublicHttpUrl(url) {
  if (!isValidHttpUrl(url)) return false;
  try {
    return !isPrivateHostname(new URL(url).hostname);
  } catch (_) {
    return false;
  }
}

/**
 * Read a media response without retaining more than the configured byte limit.
 * @param {object} response - Fetch response-like object.
 * @returns {Promise<Blob>}
 */
export async function readMediaBlob(response) {
  const contentType = (response.headers.get('content-type') || '').split(';', 1)[0].trim();
  if (
    contentType &&
    !/^(?:image|video|audio)\//i.test(contentType) &&
    contentType !== 'application/octet-stream'
  ) {
    throw new Error('Unsupported media content type.');
  }

  const contentLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(contentLength) && contentLength > MAX_MEDIA_BYTES) {
    throw new Error('Media file is too large.');
  }

  const reader = response.body?.getReader?.();
  if (!reader) {
    const blob = await response.blob();
    if (blob.size > MAX_MEDIA_BYTES) throw new Error('Media file is too large.');
    return blob;
  }

  const chunks = [];
  let totalBytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > MAX_MEDIA_BYTES) {
        await reader.cancel?.();
        throw new Error('Media file is too large.');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock?.();
  }
  return new Blob(chunks, { type: contentType });
}
