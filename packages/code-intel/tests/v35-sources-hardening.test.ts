import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { sourceFiles } from '../src/sources.js';

async function workspace(paths: string[]) {
  const root = await mkdtemp(join(tmpdir(), 'v35-sources-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  for (const name of paths) {
    const file = join(root, name);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, '');
  }
  return root;
}

it('skips mixed-case ignored directories, hidden entries and directory links', async () => {
  const ignored = ['Dist', 'Build', 'Node_Modules', 'Vendor', 'Venv', 'Target', '.hidden'];
  const sources = ['src/app.ts', 'src/main.go', 'src/main.rs', 'src/task.py', 'src/view.tsx'];
  const root = await workspace([...sources, '.secret.ts', ...ignored.map(dir => dir + '/skip.ts')]);
  await symlink(join(root, '.hidden'), join(root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');

  expect((await sourceFiles(root)).files).toEqual(sources);
});

it('sorts across directory levels and maps only recognized language families', async () => {
  const root = await workspace([
    'z.tsx', 'src/app.ts', 'lib/util.js', 'main.rs', 'a/run.py', 'cmd/main.go', 'README.md', 'Makefile',
  ]);
  const { files, projects } = await sourceFiles(root);
  expect(files).toEqual(['a/run.py', 'cmd/main.go', 'lib/util.js', 'main.rs', 'src/app.ts', 'z.tsx']);
  expect(projects).toEqual(new Map([
    ['typescript', 'z.tsx'],
    ['python', 'a/run.py'],
    ['go', 'cmd/main.go'],
    ['rust', 'main.rs'],
  ]));
});

it('limits discovery to the directly targeted source file', async () => {
  const root = await workspace(['src/app.ts', 'src/other.py']);
  expect(await sourceFiles(root, 'src/app.ts')).toEqual({
    files: ['src/app.ts'],
    projects: new Map([['typescript', 'src/app.ts']]),
  });
});
