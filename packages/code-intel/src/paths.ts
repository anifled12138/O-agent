import { promises as fs } from 'node:fs';
import path from 'node:path';
import { safeResolveReal } from '@harness/kernel';

export function relativeFile(value: unknown): string {
  if (typeof value !== 'string' || !value || /[:\0\r\n]/.test(value)) throw Error('需要工作区相对路径');
  const rel = value.replaceAll('\\', '/');
  if (rel.split('/').some(p => !p || p === '.' || p === '..' || /^\.git[ .]*$/i.test(p)
    || (process.platform === 'win32' && /[ .]$/.test(p)))) throw Error('无效工作区路径 ' + value);
  return rel;
}

export async function filePath(root: string, rel: string) {
  const resolved = await safeResolveReal(root, relativeFile(rel));
  const base = await fs.realpath(root);
  if (path.relative(resolved, path.resolve(base, rel))) throw Error('不支持符号链接 ' + rel);
  const stat = await fs.lstat(resolved).catch(e => {
    if (e.code !== 'ENOENT') throw e;
  });
  if (stat && !stat.isFile()) throw Error('需要普通文件 ' + rel);
  return resolved;
}

export async function readText(root: string, rel: string) {
  const file = await filePath(root, rel);
  if ((await fs.stat(file)).size > 4 * 1024 * 1024) throw Error('文件超过 4 MiB ' + rel);
  const bytes = await fs.readFile(file);
  if (bytes.includes(0)) throw Error('不支持二进制文件 ' + rel);
  return new TextDecoder('utf-8', {fatal:true, ignoreBOM:true}).decode(bytes);
}

const writers = new Map<string, Promise<void>>();
export async function exclusive<T>(root: string, job: () => Promise<T>) {
  const real = await fs.realpath(root);
  const key = process.platform === 'win32' ? real.toLowerCase() : real;
  const prior = writers.get(key);
  let release!: () => void;
  const current = new Promise<void>(resolve => { release = resolve; });
  writers.set(key, current);
  await prior;
  try { return await job(); }
  finally {
    release();
    if (writers.get(key) === current) writers.delete(key);
  }
}
