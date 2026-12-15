import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';

/**
 * AES-256-GCM encrypted vault for API keys and capability secrets.
 * Secrets are never persisted in plaintext and never logged.
 */
export class SecretVault {
  private readonly key: Buffer;

  constructor(masterSecret: string) {
    this.key = scryptSync(masterSecret, 'agent-harness-v2-salt', 32);
  }

  encrypt(plaintext: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `enc:v1:${iv.toString('base64')}:${tag.toString('base64')}:${encrypted.toString('base64')}`;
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
    const decipher = createDecipheriv('aes-256-gcm', this.key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  }
}
