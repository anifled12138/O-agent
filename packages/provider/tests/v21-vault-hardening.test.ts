import { createCipheriv, randomBytes, scryptSync } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadOrCreateMasterSecret, SecretVault } from '../src/vault.js';

vi.mock('node:crypto', { spy: true });
vi.mock('node:fs', { spy: true });

afterEach(() => vi.clearAllMocks());

describe('enc:v1', () => {
  const vault = new SecretVault('current');
  const corrupted = 'Corrupted encrypted secret payload';

  it.each(['api-key', '', '密钥🔑 日本語 한글'])('round-trips %j', (plaintext) => {
    const encrypted = vault.encrypt(plaintext);
    expect(vault.decryptDetailed(encrypted)).toEqual({ plaintext, usedFallback: false });
    expect(vault.reencrypt(encrypted)).toEqual({ ciphertext: encrypted, changed: false });
  });

  it('reads the original v1 format and rotates it for a primary-only reader', () => {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', scryptSync('previous', 'agent-harness-v2-salt', 32), iv);
    const data = Buffer.concat([cipher.update('legacy'), cipher.final()]);
    const original = ['enc', 'v1', ...[iv, cipher.getAuthTag(), data].map((b) => b.toString('base64'))].join(':');
    vi.mocked(scryptSync).mockClear();
    const rotating = new SecretVault('current', ['', 'previous', 'current', 'previous']);
    expect(scryptSync).toHaveBeenCalledTimes(2);
    expect(rotating.decryptDetailed(original)).toEqual({ plaintext: 'legacy', usedFallback: true });
    const rotated = rotating.reencrypt(original);
    expect(rotated.changed).toBe(true);
    expect(vault.decrypt(rotated.ciphertext)).toBe('legacy');
  });

  it.each(['', '   ', '\t\n'])('rejects blank primary secret %j', (secret) => {
    expect(() => new SecretVault(secret)).toThrow('Master secret must not be empty');
  });

  it.each([0, 4, 12])('rejects a genuine tag truncated to %i bytes', (length) => {
    const parts = vault.encrypt('secret').split(':');
    parts[3] = Buffer.from(parts[3], 'base64').subarray(0, length).toString('base64');
    expect(() => vault.decrypt(parts.join(':'))).toThrow(corrupted);
  });

  it.each([0, 8, 16])('rejects a %i-byte IV', (length) => {
    const parts = vault.encrypt('secret').split(':');
    parts[2] = randomBytes(length).toString('base64');
    expect(() => vault.decrypt(parts.join(':'))).toThrow(corrupted);
  });

  it.each([2, 3, 4])('rejects malformed base64 in field %i', (index) => {
    const parts = vault.encrypt('secret').split(':');
    parts[index] += '!';
    expect(() => vault.decrypt(parts.join(':'))).toThrow(corrupted);
  });

  it('rejects a modified ciphertext byte', () => {
    const parts = vault.encrypt('secret').split(':');
    const data = Buffer.from(parts[4], 'base64');
    data[0] ^= 1;
    parts[4] = data.toString('base64');
    expect(() => vault.decrypt(parts.join(':'))).toThrow();
  });
});

describe('master key storage', () => {
  let root: string;
  let dir: string;
  let keyPath: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'v21-vault-'));
    dir = join(root, 'data');
    mkdirSync(dir);
    keyPath = join(dir, '.master.key');
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('persists the key and decrypts after reopening', () => {
    const first = loadOrCreateMasterSecret(dir).masterSecret;
    expect(readFileSync(keyPath, 'utf8').trim()).toBe(first);
    const encrypted = new SecretVault(first).encrypt('saved');
    const reopened = loadOrCreateMasterSecret(dir).masterSecret;
    expect(reopened).toBe(first);
    expect(new SecretVault(reopened).decrypt(encrypted)).toBe('saved');
  });

  it('rejects a link before reading and preserves the external target', () => {
    const externalDir = join(root, 'external');
    mkdirSync(externalDir);
    const target = join(externalDir, 'key');
    const content = randomBytes(32).toString('hex');
    writeFileSync(target, content);
    try {
      symlinkSync(target, keyPath, 'file');
    } catch (error) {
      if (process.platform !== 'win32' || (error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
      symlinkSync(externalDir, keyPath, 'junction');
    }
    vi.mocked(readFileSync).mockClear();
    expect(() => loadOrCreateMasterSecret(dir)).toThrow(/master key/);
    expect(readFileSync).not.toHaveBeenCalled();
    expect(lstatSync(keyPath).isSymbolicLink()).toBe(true);
    expect(readFileSync(target, 'utf8')).toBe(content);
  });

  it('rejects a directory without replacing it', () => {
    mkdirSync(keyPath);
    expect(() => loadOrCreateMasterSecret(dir)).toThrow(/master key/);
    expect(lstatSync(keyPath).isDirectory()).toBe(true);
  });

  it('leaves a short key intact', () => {
    writeFileSync(keyPath, 'short\n');
    expect(() => loadOrCreateMasterSecret(dir)).toThrow(/master key/);
    expect(readFileSync(keyPath, 'utf8')).toBe('short\n');
  });
});
