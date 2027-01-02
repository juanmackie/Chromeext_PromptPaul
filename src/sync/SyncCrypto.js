/** @fileoverview WebCrypto envelope, DEK wrapping, and value encryption helpers.
 * @module SyncCrypto */

export const KDF_ITERATIONS = 600000;
export const MIN_KDF_ITERATIONS = 1000;
export const MAX_KDF_ITERATIONS = 2000000;
export const SALT_BYTES = 16;
export const IV_BYTES = 12;
export const DEK_BYTES = 32;
export const PASSPHRASE_MIN = 8;
export const PASSPHRASE_MAX = 256;

const PASSPHRASE_LENGTH_ERROR = 'Passphrase must be 8 to 256 characters.';
const DECRYPT_ERROR = 'Incorrect sync passphrase.';
const DEK_AAD = 'ppSync.v1.dek';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function bytesToBase64(bytes) {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (typeof data.toBase64 === 'function') return data.toBase64();
  let binary = '';
  const chunkSize = 0x1000;
  for (let offset = 0; offset < data.length; offset += chunkSize) {
    const chunk = data.subarray(offset, offset + chunkSize);
    binary += String.fromCharCode.apply(null, chunk);
  }
  return btoa(binary);
}

export function base64ToBytes(text) {
  if (typeof text !== 'string') throw new Error('Invalid base64 value.');
  if (typeof Uint8Array.fromBase64 === 'function') return Uint8Array.fromBase64(text);
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

function randomBytes(length) {
  const bytes = new Uint8Array(length);
  globalThis.crypto.getRandomValues(bytes);
  return bytes;
}

function resolveSubtle(subtle) {
  const resolved = subtle || globalThis.crypto?.subtle;
  if (!resolved) throw new Error('Web Crypto is not available.');
  return resolved;
}

function validatePassphrase(passphrase) {
  if (
    typeof passphrase !== 'string' ||
    passphrase.length < PASSPHRASE_MIN ||
    passphrase.length > PASSPHRASE_MAX
  ) {
    throw new Error(PASSPHRASE_LENGTH_ERROR);
  }
}

async function deriveKek(passphrase, salt, iterations, subtle) {
  const baseKey = await subtle.importKey('raw', textEncoder.encode(passphrase), 'PBKDF2', false, [
    'deriveKey',
  ]);
  return subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt,
      iterations,
      hash: 'SHA-256',
    },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

export async function createKeyEnvelopeWithDek(
  passphrase,
  { iterations = KDF_ITERATIONS, subtle = globalThis.crypto?.subtle } = {}
) {
  validatePassphrase(passphrase);
  if (
    !Number.isInteger(iterations) ||
    iterations < MIN_KDF_ITERATIONS ||
    iterations > MAX_KDF_ITERATIONS
  ) {
    throw new Error('KDF iterations are out of range.');
  }
  const cryptoSubtle = resolveSubtle(subtle);
  const salt = randomBytes(SALT_BYTES);
  const iv = randomBytes(IV_BYTES);
  const dek = randomBytes(DEK_BYTES);
  const kek = await deriveKek(passphrase, salt, iterations, cryptoSubtle);
  const wrappedDek = new Uint8Array(
    await cryptoSubtle.encrypt(
      {
        name: 'AES-GCM',
        iv,
        additionalData: textEncoder.encode(DEK_AAD),
      },
      kek,
      dek
    )
  );
  return {
    keyEnvelope: {
      version: 1,
      salt: bytesToBase64(salt),
      iterations,
      iv: bytesToBase64(iv),
      wrappedDek: bytesToBase64(wrappedDek),
    },
    dek: bytesToBase64(dek),
  };
}

export async function createKeyEnvelope(passphrase, options = {}) {
  const { keyEnvelope } = await createKeyEnvelopeWithDek(passphrase, options);
  return keyEnvelope;
}

export async function unwrapDek(
  passphrase,
  keyEnvelope,
  { subtle = globalThis.crypto?.subtle } = {}
) {
  validatePassphrase(passphrase);
  try {
    if (!keyEnvelope || typeof keyEnvelope !== 'object' || keyEnvelope.version !== 1) {
      throw new Error('Invalid envelope.');
    }
    const { iterations } = keyEnvelope;
    if (
      !Number.isInteger(iterations) ||
      iterations < MIN_KDF_ITERATIONS ||
      iterations > MAX_KDF_ITERATIONS
    ) {
      throw new Error('Invalid iterations.');
    }
    const salt = base64ToBytes(keyEnvelope.salt);
    const iv = base64ToBytes(keyEnvelope.iv);
    const wrappedDek = base64ToBytes(keyEnvelope.wrappedDek);
    const cryptoSubtle = resolveSubtle(subtle);
    const kek = await deriveKek(passphrase, salt, iterations, cryptoSubtle);
    const dek = new Uint8Array(
      await cryptoSubtle.decrypt(
        {
          name: 'AES-GCM',
          iv,
          additionalData: textEncoder.encode(DEK_AAD),
        },
        kek,
        wrappedDek
      )
    );
    if (dek.length !== DEK_BYTES) throw new Error('Invalid DEK.');
    return bytesToBase64(dek);
  } catch (error) {
    throw new Error(DECRYPT_ERROR, { cause: error });
  }
}

export async function encryptJson(
  dekBase64,
  keyName,
  rev,
  value,
  { subtle = globalThis.crypto?.subtle } = {}
) {
  const cryptoSubtle = resolveSubtle(subtle);
  const dekKey = await cryptoSubtle.importKey(
    'raw',
    base64ToBytes(dekBase64),
    { name: 'AES-GCM' },
    false,
    ['encrypt']
  );
  const iv = randomBytes(IV_BYTES);
  const additionalData = textEncoder.encode(`ppSync.v1|${keyName}|${rev}`);
  const plaintext = textEncoder.encode(JSON.stringify(value));
  const ciphertext = new Uint8Array(
    await cryptoSubtle.encrypt({ name: 'AES-GCM', iv, additionalData }, dekKey, plaintext)
  );
  return { iv: bytesToBase64(iv), ct: bytesToBase64(ciphertext) };
}

export async function decryptJson(
  dekBase64,
  keyName,
  rev,
  encrypted,
  { subtle = globalThis.crypto?.subtle } = {}
) {
  try {
    if (!encrypted || typeof encrypted !== 'object') throw new Error('Invalid ciphertext.');
    const cryptoSubtle = resolveSubtle(subtle);
    const dekKey = await cryptoSubtle.importKey(
      'raw',
      base64ToBytes(dekBase64),
      { name: 'AES-GCM' },
      false,
      ['decrypt']
    );
    const iv = base64ToBytes(encrypted.iv);
    const ciphertext = base64ToBytes(encrypted.ct);
    const additionalData = textEncoder.encode(`ppSync.v1|${keyName}|${rev}`);
    const plaintext = await cryptoSubtle.decrypt(
      { name: 'AES-GCM', iv, additionalData },
      dekKey,
      ciphertext
    );
    return JSON.parse(textDecoder.decode(plaintext));
  } catch (error) {
    throw new Error(DECRYPT_ERROR, { cause: error });
  }
}

export function createDekCipher(dekBase64, { subtle = globalThis.crypto?.subtle } = {}) {
  let keyPromise = null;

  function loadKey() {
    if (!keyPromise) {
      keyPromise = (async () => {
        const cryptoSubtle = resolveSubtle(subtle);
        const key = await cryptoSubtle.importKey(
          'raw',
          base64ToBytes(dekBase64),
          { name: 'AES-GCM' },
          false,
          ['encrypt', 'decrypt']
        );
        return { cryptoSubtle, key };
      })();
    }
    return keyPromise;
  }

  return {
    async encryptJson(keyName, rev, value) {
      const { cryptoSubtle, key } = await loadKey();
      const iv = randomBytes(IV_BYTES);
      const additionalData = textEncoder.encode(`ppSync.v1|${keyName}|${rev}`);
      const plaintext = textEncoder.encode(JSON.stringify(value));
      const ciphertext = new Uint8Array(
        await cryptoSubtle.encrypt({ name: 'AES-GCM', iv, additionalData }, key, plaintext)
      );
      return { iv: bytesToBase64(iv), ct: bytesToBase64(ciphertext) };
    },
    async decryptJson(keyName, rev, encrypted) {
      try {
        if (!encrypted || typeof encrypted !== 'object') throw new Error('Invalid ciphertext.');
        const { cryptoSubtle, key } = await loadKey();
        const iv = base64ToBytes(encrypted.iv);
        const ciphertext = base64ToBytes(encrypted.ct);
        const additionalData = textEncoder.encode(`ppSync.v1|${keyName}|${rev}`);
        const plaintext = await cryptoSubtle.decrypt(
          { name: 'AES-GCM', iv, additionalData },
          key,
          ciphertext
        );
        return JSON.parse(textDecoder.decode(plaintext));
      } catch (error) {
        throw new Error(DECRYPT_ERROR, { cause: error });
      }
    },
  };
}

export const defaultSyncCrypto = Object.freeze({
  createKeyEnvelope,
  unwrapDek,
  encryptJson,
  decryptJson,
});
