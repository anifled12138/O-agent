import { createRequire } from 'node:module';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import { expect, it } from 'vitest';

const { newer, download, verifyUpdateBundle, checkOfflineUpdate } = createRequire(import.meta.url)('../update.cjs');
it('compares stable versions numerically and rejects corrupt installer payloads', async () => {
  expect(newer('2.10.0', '2.9.9')).toBe(true);
  expect(newer('2.0.0', '2.0.0')).toBe(false);
  expect(newer('1.9.9', '2.0.0')).toBe(false);
  expect(() => newer('2.x.0', '2.0.0')).toThrow();
  const dir = await mkdtemp(path.join(os.tmpdir(), 'o-agent-update-'));
  try {
    const digest = createHash('sha256').update('fixture').digest('hex');
    await expect(download(new Response('bad'), path.join(dir, 'bad'), digest)).rejects.toThrow();
    const file = path.join(dir, 'ok');
    await download(new Response('fixture'), file, digest);
    expect(await readFile(file, 'utf8')).toBe('fixture');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('verifies offline installer bytes and strictly increasing stable versions', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'o-agent-offline-'));
  try {
    const file = path.join(dir, 'setup.exe');
    const bytes = Buffer.from([0, 255, 127, 3]);
    await writeFile(file, bytes);
    const sha256 = createHash('sha256').update(bytes).digest('hex').toUpperCase();
    const manifest = { version: '2.10.0', sha256 };
    await expect(verifyUpdateBundle(file, manifest, '2.9.9')).resolves.toBe('2.10.0');
    for (const version of ['2.9.9', '1.9.9', '2.10.0-beta', '02.11.0', 'invalid']) {
      await expect(verifyUpdateBundle(file, { ...manifest, version }, '2.9.9')).rejects.toThrow();
    }
    await expect(verifyUpdateBundle(file, { ...manifest, sha256: 'abc' }, '2.9.9')).rejects.toThrow();
    await writeFile(path.join(dir, 'windows-update.json'), JSON.stringify(manifest));
    const notices: string[] = [];
    const dialog = {
      showOpenDialog: async () => ({ canceled: false, filePaths: [file] }),
      showMessageBox: ({ message }: { message: string }) => notices.push(message),
    };
    const app = { getVersion: () => '2.9.9' };
    await checkOfflineUpdate(app, dialog);
    expect(notices[0]).toContain('2.10.0');
    await writeFile(file, 'tampered');
    await expect(checkOfflineUpdate(app, dialog)).rejects.toThrow(/SHA-256/);
    expect(notices).toHaveLength(1);
    expect(await readFile(file, 'utf8')).toBe('tampered');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
