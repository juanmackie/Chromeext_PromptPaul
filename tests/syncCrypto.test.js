import { describe, expect, it } from 'vitest';
import {
  DEK_BYTES,
  IV_BYTES,
  KDF_ITERATIONS,
  PASSPHRASE_MAX,
  PASSPHRASE_MIN,
  SALT_BYTES,
  base64ToBytes,
  bytesToBase64,
  createDekCipher,
  createKeyEnvelope,
  createKeyEnvelopeWithDek,
  decryptJson,
  defaultSyncCrypto,
  encryptJson,
  unwrapDek,
} from '../src/sync/SyncCrypto.js';

const ITERATIONS = 1000;
const PASSPHRASE = 'correct horse battery staple';

describe('SyncCrypto', () => {
  it('exports the crypto constants', () => {
    expect(KDF_ITERATIONS).toBe(600000);
    expect(SALT_BYTES).toBe(16);
    expect(IV_BYTES).toBe(12);
    expect(DEK_BYTES).toBe(32);
    expect(PASSPHRASE_MIN).toBe(8);
    expect(PASSPHRASE_MAX).toBe(256);
  });

  it('round trips bytes through base64', () => {
    const bytes = new Uint8Array([0, 1, 2, 127, 128, 254, 255]);
    const encoded = bytesToBase64(bytes);
    expect(typeof encoded).toBe('string');
    expect(Array.from(base64ToBytes(encoded))).toEqual(Array.from(bytes));
    expect(bytesToBase64(new Uint8Array())).toBe('');
    expect(Array.from(base64ToBytes(''))).toEqual([]);
  });

  it('validates passphrase length', async () => {
    for (const passphrase of ['short', 'a'.repeat(257), null, 12345678]) {
      await expect(createKeyEnvelope(passphrase, { iterations: ITERATIONS })).rejects.toThrow(
        'Passphrase must be 8 to 256 characters.'
      );
    }
    const minEnvelope = await createKeyEnvelope('a'.repeat(8), { iterations: ITERATIONS });
    expect(minEnvelope.version).toBe(1);
    const maxEnvelope = await createKeyEnvelope('a'.repeat(256), { iterations: ITERATIONS });
    expect(maxEnvelope.version).toBe(1);
    await expect(unwrapDek('short', maxEnvelope)).rejects.toThrow(
      'Passphrase must be 8 to 256 characters.'
    );
  });

  it('creates random envelopes and unwraps the DEK', async () => {
    const first = await createKeyEnvelope(PASSPHRASE, { iterations: ITERATIONS });
    const second = await createKeyEnvelope(PASSPHRASE, { iterations: ITERATIONS });
    expect(first).toMatchObject({ version: 1, iterations: ITERATIONS });
    expect(base64ToBytes(first.salt).length).toBe(SALT_BYTES);
    expect(base64ToBytes(first.iv).length).toBe(IV_BYTES);
    expect(first.salt).not.toBe(second.salt);
    expect(first.iv).not.toBe(second.iv);
    expect(first.wrappedDek).not.toBe(second.wrappedDek);

    const dek = await unwrapDek(PASSPHRASE, first);
    expect(base64ToBytes(dek).length).toBe(DEK_BYTES);
    expect(await unwrapDek(PASSPHRASE, first)).toBe(dek);
    await expect(unwrapDek('wrong passphrase', first)).rejects.toThrow(
      'Incorrect sync passphrase.'
    );
    await expect(unwrapDek(PASSPHRASE, { ...first, wrappedDek: 'AAAA' })).rejects.toThrow(
      'Incorrect sync passphrase.'
    );
    await expect(unwrapDek(PASSPHRASE, { ...first, iv: second.iv })).rejects.toThrow(
      'Incorrect sync passphrase.'
    );
    await expect(unwrapDek(PASSPHRASE, null)).rejects.toThrow('Incorrect sync passphrase.');
  });

  it('encrypts and decrypts JSON values bound to key name and revision', async () => {
    const envelope = await createKeyEnvelope(PASSPHRASE, { iterations: ITERATIONS });
    const dek = await unwrapDek(PASSPHRASE, envelope);
    const values = [
      { a: 1, b: [true, null, 'x'] },
      'hello',
      42,
      null,
      [{ id: 'x' }],
      { unicode: 'héllo ✓' },
    ];
    for (const value of values) {
      const encrypted = await encryptJson(dek, 'instructions', 3, value);
      expect(base64ToBytes(encrypted.iv).length).toBe(IV_BYTES);
      expect(typeof encrypted.ct).toBe('string');
      await expect(decryptJson(dek, 'instructions', 3, encrypted)).resolves.toEqual(value);
    }

    const encryptedOne = await encryptJson(dek, 'instructions', 2, { x: 1 });
    const encryptedTwo = await encryptJson(dek, 'instructions', 2, { x: 1 });
    expect(encryptedOne.iv).not.toBe(encryptedTwo.iv);
    expect(encryptedOne.ct).not.toBe(encryptedTwo.ct);

    await expect(decryptJson(dek, 'instructions', 3, encryptedOne)).rejects.toThrow(
      'Incorrect sync passphrase.'
    );
    await expect(decryptJson(dek, 'profiles', 2, encryptedOne)).rejects.toThrow(
      'Incorrect sync passphrase.'
    );
    await expect(
      decryptJson(dek, 'instructions', 2, { ...encryptedOne, ct: encryptedTwo.ct })
    ).rejects.toThrow('Incorrect sync passphrase.');

    const otherEnvelope = await createKeyEnvelope('another passphrase', {
      iterations: ITERATIONS,
    });
    const otherDek = await unwrapDek('another passphrase', otherEnvelope);
    await expect(decryptJson(otherDek, 'instructions', 2, encryptedOne)).rejects.toThrow(
      'Incorrect sync passphrase.'
    );
    await expect(decryptJson(dek, 'instructions', 2, { iv: 'bad', ct: 'bad' })).rejects.toThrow(
      'Incorrect sync passphrase.'
    );
  });

  it('creates an envelope and DEK in one derivation matching unwrapDek', async () => {
    const { keyEnvelope, dek } = await createKeyEnvelopeWithDek(PASSPHRASE, {
      iterations: ITERATIONS,
    });
    expect(keyEnvelope).toMatchObject({ version: 1, iterations: ITERATIONS });
    expect(base64ToBytes(dek).length).toBe(DEK_BYTES);
    expect(await unwrapDek(PASSPHRASE, keyEnvelope)).toBe(dek);
    await expect(createKeyEnvelopeWithDek('short', { iterations: ITERATIONS })).rejects.toThrow(
      'Passphrase must be 8 to 256 characters.'
    );
    await expect(createKeyEnvelopeWithDek(PASSPHRASE, { iterations: 1 })).rejects.toThrow(
      'KDF iterations are out of range.'
    );
  });

  it('reuses a dek cipher with wire-compatible encrypt and decrypt', async () => {
    const { dek } = await createKeyEnvelopeWithDek(PASSPHRASE, { iterations: ITERATIONS });
    const cipher = createDekCipher(dek);
    const value = { z: 1, a: [true, null, 'x'] };
    const encrypted = await cipher.encryptJson('profiles', 4, value);
    await expect(decryptJson(dek, 'profiles', 4, encrypted)).resolves.toEqual(value);
    await expect(cipher.decryptJson('profiles', 4, encrypted)).resolves.toEqual(value);
    const external = await encryptJson(dek, 'instructions', 2, { ok: true });
    await expect(cipher.decryptJson('instructions', 2, external)).resolves.toEqual({ ok: true });
    await expect(cipher.decryptJson('instructions', 4, encrypted)).rejects.toThrow(
      'Incorrect sync passphrase.'
    );
    await expect(cipher.decryptJson('profiles', 6, encrypted)).rejects.toThrow(
      'Incorrect sync passphrase.'
    );
  });

  it('accepts injected subtle and exposes a frozen default object', async () => {
    const envelope = await createKeyEnvelope(PASSPHRASE, {
      iterations: ITERATIONS,
      subtle: globalThis.crypto.subtle,
    });
    const dek = await unwrapDek(PASSPHRASE, envelope, { subtle: globalThis.crypto.subtle });
    expect(typeof dek).toBe('string');
    const encrypted = await encryptJson(
      dek,
      'profiles',
      1,
      { ok: true },
      {
        subtle: globalThis.crypto.subtle,
      }
    );
    await expect(
      decryptJson(dek, 'profiles', 1, encrypted, { subtle: globalThis.crypto.subtle })
    ).resolves.toEqual({ ok: true });
    expect(Object.isFrozen(defaultSyncCrypto)).toBe(true);
    expect(Object.keys(defaultSyncCrypto).sort()).toEqual([
      'createKeyEnvelope',
      'decryptJson',
      'encryptJson',
      'unwrapDek',
    ]);
  });
});
