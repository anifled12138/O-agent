import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const LEGACY_DEV_MASTER_SECRET = 'dev-harness-v2-master-secret-change-in-prod';

// The enc:v1 wire format fixes the GCM nonce at 96 bits and the tag at 128 bits.
const IV_BYTES = 12;
const TAG_BYTES = 16;

function decodeBase64(value: string): Buffer {
  const decoded = Buffer.from(value, 'base64');
  // Node's decoder tolerates invalid characters and padding. Require the exact v1 encoding.
  if (decoded.toString('base64') !== value) throw new Error('Corrupted encrypted secret payload');
  return decoded;
}

function readMasterKey(keyPath: string): string {
  const stat = lstatSync(keyPath, { bigint: true });
  if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('Expected a regular master key file');
  // Check the opened file too, including on Windows where O_NOFOLLOW is unavailable.
  const fd = openSync(keyPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino) {
      throw new Error('Master key file changed while opening');
    }
    return readFileSync(fd, 'utf8').trim();
  } finally {
    closeSync(fd);
  }
}

/**
 * Loads or generates a per-installation random 32-byte master secret stored in `<dataDir>/.master.key` (mode 0600).
 * Falls back transparently when decrypting legacy secrets created under the old dev default.
 */
export function loadOrCreateMasterSecret(
  dataDir: string,
  envSecret?: string,
  extraFallbackEnv = process.env.HARNESS_FALLBACK_MASTER_SECRETS,
): {
  masterSecret: string;
  fallbackSecrets: string[];
} {
  const extraFallbacks = (extraFallbackEnv ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const withFallbacks = (masterSecret: string, defaults: string[]) => ({
    masterSecret,
    fallbackSecrets: Array.from(new Set([...extraFallbacks, ...defaults])).filter((s) => s && s !== masterSecret),
  });
  if (envSecret && envSecret.trim()) {
    const primary = envSecret.trim();
    return withFallbacks(primary, primary === LEGACY_DEV_MASTER_SECRET ? [] : [LEGACY_DEV_MASTER_SECRET]);
  }
  if (!dataDir || dataDir === ':memory:') {
    return withFallbacks(randomBytes(32).toString('hex'), [LEGACY_DEV_MASTER_SECRET]);
  }
  const keyPath = path.join(dataDir, '.master.key');
  try {
    mkdirSync(dataDir, { recursive: true });
    const generated = randomBytes(32).toString('hex');
    let created = false;
    try {
      // Exclusive creation protects an existing key, including concurrent first starts.
      writeFileSync(keyPath, generated + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx', flush: true });
      created = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    const stored = readMasterKey(keyPath);
    // Retain the legacy key length check. Never replace a damaged key on startup.
    if (stored.length < 32 || (created && stored !== generated)) {
      throw new Error('Invalid or unverified master key');
    }
    return withFallbacks(stored, [LEGACY_DEV_MASTER_SECRET]);
  } catch (cause) {
    throw new Error(`Unable to persist or read master key at ${keyPath}`, { cause });
  }
}

/**
 * AES-256-GCM encrypted vault for API keys and capability secrets.
 * Secrets are never persisted in plaintext and never logged.
 */
export class SecretVault {
  private readonly key: Buffer;
  private readonly fallbackKeys: Buffer[];

  constructor(masterSecret: string, fallbackSecrets: string[] = []) {
    if (!masterSecret || !masterSecret.trim()) throw new Error('Master secret must not be empty');
    this.key = scryptSync(masterSecret, 'agent-harness-v2-salt', 32);
    this.fallbackKeys = Array.from(new Set(fallbackSecrets.filter((s) => s && s !== masterSecret)))
      .map((s) => scryptSync(s, 'agent-harness-v2-salt', 32));
  }

  encrypt(plaintext: string): string {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv, { authTagLength: TAG_BYTES });
    const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `enc:v1:${iv.toString('base64')}:${tag.toString('base64')}:${encrypted.toString('base64')}`;
  }

  private decryptWithKey(key: Buffer, iv: Buffer, tag: Buffer, data: Buffer): string {
    const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES });
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  }

  decrypt(ciphertext: string): string {
    return this.decryptDetailed(ciphertext).plaintext;
  }

  /**
   * Decrypts a ciphertext and reports whether it required a fallback master secret.
   */
  decryptDetailed(ciphertext: string): { plaintext: string; usedFallback: boolean } {
    if (!ciphertext.startsWith('enc:v1:')) {
      throw new Error('Invalid encrypted secret format');
    }
    const parts = ciphertext.split(':');
    if (parts.length !== 5) {
      throw new Error('Corrupted encrypted secret payload');
    }
    const iv = decodeBase64(parts[2]);
    const tag = decodeBase64(parts[3]);
    if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) {
      throw new Error('Corrupted encrypted secret payload');
    }
    const data = decodeBase64(parts[4]);
    try {
      return { plaintext: this.decryptWithKey(this.key, iv, tag, data), usedFallback: false };
    } catch (primaryErr) {
      for (const fbKey of this.fallbackKeys) {
        try {
          return { plaintext: this.decryptWithKey(fbKey, iv, tag, data), usedFallback: true };
        } catch {
          // try next fallback
        }
      }
      throw primaryErr;
    }
  }

  /**
   * Re-encrypts a secret with the primary key if it was encrypted using a fallback key (or when force=true).
   */
  reencrypt(ciphertext: string, force = false): { ciphertext: string; changed: boolean } {
    const { plaintext, usedFallback } = this.decryptDetailed(ciphertext);
    if (!usedFallback && !force) {
      return { ciphertext, changed: false };
    }
    const next = this.encrypt(plaintext);
    const verified = this.decryptDetailed(next);
    if (verified.usedFallback || verified.plaintext !== plaintext) {
      throw new Error('Secret re-encryption verification failed');
    }
    return { ciphertext: next, changed: true };
  }
}
