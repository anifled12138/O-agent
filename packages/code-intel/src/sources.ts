import { promises as fs } from 'node:fs';
import path from 'node:path';
import { IGNORED_DIRS, safeResolveReal } from '@harness/kernel';

const languages: Record<string,string> = {
  '.ts':'typescript', '.tsx':'typescriptreact', '.js':'javascript', '.jsx':'javascriptreact',
  '.cjs':'javascript', '.cts':'typescript', '.mjs':'javascript', '.mts':'typescript', '.py':'python', '.go':'go', '.rs':'rust',
};

export const language = (file:string) => languages[path.extname(file).toLowerCase()];
export const family = (id:string) => /^(java|type)script/.test(id) ? 'typescript' : id;

const manifests = new Map([
  ['package.json', 'typescript'], ['tsconfig.json', 'typescript'], ['jsconfig.json', 'typescript'],
  ['Cargo.toml', 'rust'], ['go.mod', 'go'], ['pyproject.toml', 'python'], ['requirements.txt', 'python'],
]);

export async function sourceFiles(root: string, start = '.', signal?: AbortSignal) {
  const base = await fs.realpath(root);
  const first = await safeResolveReal(root, start);
  const queue = [first];
  const files: string[] = [];
  const projects = new Map<string, string | undefined>();
  const visited = new Set<string>();
  function add(file: string) {
    const rel = path.relative(base, file).split(path.sep).join('/');
    const lang = language(rel);
    if (!lang) return;
    const id = family(lang);
    files.push(rel);
    if (!projects.get(id)) projects.set(id, rel);
  }
  if ((await fs.stat(first)).isFile()) {
    add(first);
    return { files, projects };
  }
  for (const dir of queue) {
    signal?.throwIfAborted();
    const real = await fs.realpath(dir);
    const key = process.platform === 'win32' ? real.toLowerCase() : real;
    if (visited.has(key)) continue;
    visited.add(key);
    for (const entry of await fs.readdir(real, { withFileTypes: true })) {
      const lowerName = entry.name.toLowerCase();
      if (entry.name.startsWith('.') || IGNORED_DIRS.has(lowerName) || entry.isSymbolicLink()) continue;
      const file = path.join(real, entry.name);
      if (entry.isDirectory() && !['vendor','venv','target'].includes(lowerName)) queue.push(file);
      if (entry.isFile()) {
        const id = manifests.get(entry.name);
        if (id && !projects.has(id)) projects.set(id, undefined);
        add(file);
      }
    }
  }
  files.sort();
  return { files, projects };
}
