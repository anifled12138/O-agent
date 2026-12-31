import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { Microkernel } from '../src/index.js';
import { createWorkspaceSearchPlugin, globToRegExp } from '../src/plugins/workspace-search.js';

describe('globToRegExp', () => {
  it.each([
    {
      pattern: '**/*.{ts,tsx}',
      yes: ['a.ts', 'src/b.tsx', 'src/deep/c.ts'],
      no: ['a.js', 'a.ts.bak'],
    },
    {
      pattern: '{src,packages}/**/*.{js,mjs}',
      yes: ['src/a.js', 'packages/x/b.mjs'],
      no: ['apps/a.js', 'src/a.cjs'],
    },
    {
      pattern: '{*.ts,*.tsx,?.js}',
      yes: ['a.ts', 'view.tsx', 'x.js'],
      no: ['dir/a.ts', 'xx.js', 'aXts', '/.js'],
    },
    {
      pattern: 'a/**/b.ts',
      yes: ['a/b.ts', 'a/x/b.ts', 'a/x/y/b.ts'],
      no: ['a/xb.ts', 'a/foo-b.ts', 'a/x/xb.ts'],
    },
    {
      pattern: 'src/**',
      yes: ['src/a.ts', 'src/sub/b.ts'],
      no: ['src2/a.ts'],
    },
    {
      pattern: 'src\\**\\*.{ts,tsx}',
      yes: ['src/a.ts', 'src/sub/b.tsx'],
      no: ['other/src/a.ts', 'src/a.js'],
    },
  ])('matches only the expected paths for $pattern', ({ pattern, yes, no }) => {
    const regex = globToRegExp(pattern);
    for (const file of yes) expect(file).toMatch(regex);
    for (const file of no) expect(file).not.toMatch(regex);
  });

  it.each(['{foo', '{foo,bar', 'foo}', '{single}', '{foo,{a,b}}'])('keeps %s literal', pattern => {
    const regex = globToRegExp(pattern);
    expect(pattern).toMatch(regex);
    expect('foo').not.toMatch(regex);
    expect('{foo,a}').not.toMatch(regex);
  });
});

it('filters workspace files and grep hits consistently through the kernel', async () => {
  const workspaceDir = await fs.mkdtemp(path.join(tmpdir(), 'o-v18-search-'));
  const kernel = new Microkernel('test');
  try {
    for (const name of [
      'root.ts', 'src/a.ts', 'src/deep/b.tsx', 'src/a.js', 'src/readme.md',
      'other/src/a.ts', 'a/b.ts', 'a/xb.ts', 'a/foo-b.ts', 'a/x/b.ts',
    ]) {
      const file = path.join(workspaceDir, name);
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, 'needle\n');
    }
    await kernel.mountPlugin(createWorkspaceSearchPlugin());
    const lease = kernel.acquireLease();
    const ctx = { runtimeId: 'rt', taskId: 'task', nodeId: 'n', toolCallId: 'c', workspaceDir, sessionId: 'one' };
    try {
      for (const [pattern, expected] of [
        ['src\\**\\*.{ts,tsx}', ['src/a.ts', 'src/deep/b.tsx']],
        ['a/**/b.ts', ['a/b.ts', 'a/x/b.ts']],
        ['*.{js,md}', ['src/a.js', 'src/readme.md']],
        ['**/*.{ts,tsx}', [
          'root.ts', 'src/a.ts', 'src/deep/b.tsx', 'other/src/a.ts',
          'a/b.ts', 'a/xb.ts', 'a/foo-b.ts', 'a/x/b.ts',
        ]],
      ] as const) {
        const glob = await lease.invoke('glob_files', { pattern }, ctx);
        const grep = await lease.invoke('grep_search', { query: 'needle', filePattern: pattern }, ctx);
        for (const result of [glob, grep]) {
          expect(result.output, pattern).toMatchObject({
            totalCount: expected.length, count: expected.length, truncated: false, readErrors: [],
            matches: expect.arrayContaining(expected.map(path => expect.objectContaining({ path }))),
          });
        }
        expect(grep.output).toMatchObject({ scannedFiles: expected.length });
      }
    } finally {
      await lease.release();
    }
  } finally {
    await kernel.shutdown();
    await fs.rm(workspaceDir, { recursive: true, force: true });
  }
});
