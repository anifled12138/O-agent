import { createRequire } from 'node:module';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import { expect, it } from 'vitest';

const { newer, download } = createRequire(import.meta.url)('../update.cjs');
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
