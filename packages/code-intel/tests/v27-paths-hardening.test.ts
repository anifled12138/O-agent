import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { filePath, gitPath, readText, relativeFile } from '../src/paths.js';

it.each([
  ['./src/index.ts', 'src/index.ts'],
  ['.\\src\\index.ts', 'src/index.ts'],
  ['././a/b.ts', 'a/b.ts'],
  ['.\\./.github/workflows/check.yml', '.github/workflows/check.yml'],
])('normalizes leading current-directory segments in %j', (input, expected) => {
  expect(relativeFile(input)).toBe(expected);
});

it.each([
  '', '.', './', '././', 'src/./a.ts', 'src//a.ts', 'src/index.ts/', './/a.ts',
  '../a.ts', './../a.ts', '.\\..\\a.ts', './src/../a.ts', './.git/HEAD', '.git',
  './src/.GiT. /config', '/a.ts', '\\\\server\\share\\a.ts', 'C:/foo.ts',
  './a:stream', 'a\0b.ts', 'a\rb.ts', 'a\nb.ts',
])('rejects invalid workspace path %j', input => {
  expect(() => relativeFile(input)).toThrow();
});

it.runIf(process.platform === 'win32')('rejects trailing dots and spaces in Windows segments', () => {
  expect(() => relativeFile('./src./a.ts')).toThrow();
  expect(() => relativeFile('./src/a.ts ')).toThrow();
});

it('decodes octal UTF-8 bytes and standard Git escapes', () => {
  expect(gitPath('"src/\\344\\270\\255\\346\\226\\207\\040\\360\\237\\232\\200.ts"')).toBe('src/中文 🚀.ts');
  expect(gitPath('"\\a\\b\\t\\n\\v\\f\\r\\\\\\""')).toBe('\x07\b\t\n\v\f\r\\"');
});

it.each(['"', '"unclosed', '"\\q"', '"\\12"', '"\\400"'])('rejects malformed Git path %j', raw => {
  expect(() => gitPath(raw)).toThrow(/Invalid/);
});

describe('workspace files', () => {
  it('resolves normalized paths and reads the original text', async ({ onTestFinished }) => {
    const root = await mkdtemp(join(tmpdir(), 'v27-paths-'));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    await mkdir(join(root, 'src'));
    const file = join(root, 'src', 'index.ts');
    const source = 'export const name = "中文";\r\n';
    await writeFile(file, source);
    const expected = await realpath(file);
    for (const rel of ['src/index.ts', './src/index.ts', '.\\src\\index.ts']) {
      expect(await filePath(root, rel)).toBe(expected);
      expect(await readText(root, rel)).toBe(source);
    }
  });

  it('refuses links even when the target is inside the workspace', async ({ onTestFinished }) => {
    const root = await mkdtemp(join(tmpdir(), 'v27-links-'));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const src = join(root, 'src');
    await mkdir(src);
    await writeFile(join(src, 'index.ts'), 'export {};');
    await symlink(src, join(root, 'alias'), process.platform === 'win32' ? 'junction' : 'dir');
    await expect(filePath(root, './alias/index.ts')).rejects.toThrow(/符号链接/);
    await expect(readText(root, '.\\alias\\index.ts')).rejects.toThrow(/符号链接/);
  });

  it('refuses to read NUL-containing files as text', async ({ onTestFinished }) => {
    const root = await mkdtemp(join(tmpdir(), 'v27-binary-'));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    await writeFile(join(root, 'binary'), 'a\0b');
    await expect(readText(root, './binary')).rejects.toThrow(/二进制/);
  });
});
