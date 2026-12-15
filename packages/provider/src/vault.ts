import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const LEGACY_DEV_MASTER_SECRET = 'dev-harness-v2-master-secret-change-in-prod';

/**
 * Loads or generates a per-installation random 32-byte master secret stored in `<dataDir>/.master.key` (mode 0600).
 * Falls back transparently when decrypting legacy secrets created under the old dev default.
 */
export function loadOrCreateMasterSecret(dataDir: string, envSecret?: string): {
  masterSecret: string;
  fallbackSecrets: string[];
} {
  if (envSecret && envSecret.trim()) {
    return {
      masterSecret: envSecret.trim(),
      fallbackSecrets: envSecret.trim() === LEGACY_DEV_MASTER_SECRET ? [] : [LEGACY_DEV_MASTER_SECRET],
    };
  }
  if (!dataDir || dataDir === ':memory:') {
    return { masterSecret: randomBytes(32).toString('hex'), fallbackSecrets: [LEGACY_DEV_MASTER_SECRET] };
  }
  const keyPath = path.join(dataDir, '.master.key');
  try {
    if (existsSync(keyPath)) {
      const existing = readFileSync(keyPath, 'utf8').trim();
      if (existing.length >= 32) {
        return { masterSecret: existing, fallbackSecrets: [LEGACY_DEV_MASTER_SECRET] };
      }
    }
    mkdirSync(dataDir, { recursive: true });
    const generated = randomBytes(32).toString('hex');
    writeFileSync(keyPath, `${generated}\n`, { encoding: 'utf8', mode: 0o600 });
    return { masterSecret: generated, fallbackSecrets: [LEGACY_DEV_MASTER_SECRET] };
  } catch {
    return { masterSecret: LEGACY_DEV_MASTER_SECRET, fallbackSecrets: [] };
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
      return this.decryptWithKey(this.key, iv, tag, data);
    } catch (primaryErr) {
      for (const fbKey of this.fallbackKeys) {
        try {
          return this.decryptWithKey(fbKey, iv, tag, data);
        } catch {
          // try next fallback
        }
      }
      throw primaryErr;
    }
  }
}
