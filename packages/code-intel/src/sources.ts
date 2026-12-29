import { promises as fs } from 'node:fs';
import path from 'node:path';
import { IGNORED_DIRS } from '@harness/kernel';

const languages: Record<string,string> = {
  '.ts':'typescript', '.tsx':'typescriptreact', '.js':'javascript', '.jsx':'javascriptreact',
  '.mjs':'javascript', '.mts':'typescript', '.py':'python', '.go':'go', '.rs':'rust',
};

export const language = (file:string) => languages[path.extname(file).toLowerCase()];
export const family = (id:string) => /^(java|type)script/.test(id) ? 'typescript' : id;

export async function sourceFiles(root:string, limit:number) {
  const queue = [''];
  const files:string[] = [];
  let i = 0;
  for (; i < queue.length && i < 500; i++) {
    for (const entry of await fs.readdir(path.join(root,queue[i]),{withFileTypes:true})) {
      if (entry.name.startsWith('.') || IGNORED_DIRS.has(entry.name) || entry.isSymbolicLink()) continue;
      const rel = path.posix.join(queue[i],entry.name);
      if (entry.isDirectory() && !['vendor','venv','target'].includes(entry.name)) queue.push(rel);
      if (entry.isFile() && language(rel)) {
        if (files.length === limit) return {files,truncated:true};
        files.push(rel);
      }
    }
  }
  return {files,truncated:i < queue.length};
}
