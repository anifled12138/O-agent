import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const LEGACY_DEV_MASTER_SECRET = 'dev-harness-v2-master-secret-change-in-prod';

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
    const stored = readFileSync(keyPath, 'utf8').trim();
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
    this.key = scryptSync(masterSecret, 'agent-harness-v2-salt', 32);
    this.fallbackKeys = fallbackSecrets
      .filter((s) => s && s !== masterSecret)
      .map((s) => scryptSync(s, 'agent-harness-v2-salt', 32));
  }

  encrypt(plaintext: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `enc:v1:${iv.toString('base64')}:${tag.toString('base64')}:${encrypted.toString('base64')}`;
  }

  private decryptWithKey(key: Buffer, iv: Buffer, tag: Buffer, data: Buffer): string {
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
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
    const iv = Buffer.from(parts[2], 'base64');
    const tag = Buffer.from(parts[3], 'base64');
    const data = Buffer.from(parts[4], 'base64');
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
