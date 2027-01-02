import { randomUUID } from 'node:crypto';
import { accessSync, constants, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync,
  renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { MEMORY_REFERENCE_ONLY, MemoryInputError, redactMemory } from '@harness/wiki';
import { sha256Hex } from '@harness/protocol';
import { resolveProjectIdentity } from './plugins/project-identity.js';

// Claude Code MEMORY.md bootstrap invariant (https://code.claude.com/docs/en/memory).
// Share the allowance across all indexes. Only the prompt view is bounded.
export const MAX_INDEX_LINES = 200;
export const MAX_INDEX_BYTES = 25 * 1024;

export type MemorySlot = 'soul' | 'user' | 'project' | 'daily';
export type MemoryLocation = { dataDir: string; workspaceDir?: string; projectId?: string; date?: string };
const today = () => new Date().toISOString().split('T')[0];
function validDate(date: string) {
  return /^\d{4}-\d\d-\d\d$/.test(date) && Number.isFinite(Date.parse(date)) &&
    new Date(date).toISOString().split('T')[0] === date;
}

export function memorySlot(value: unknown): MemorySlot {
  if (value === 'soul' || value === 'user' || value === 'project' || value === 'daily') return value;
  throw new MemoryInputError('未知记忆文件');
}

const stat = (file: string) => lstatSync(file, { throwIfNoEntry: false });

// Synchronous equivalent of safeResolveReal for SQLite savepoints. Check each existing
// component (including dangling links) before creating anything in a missing tail.
function contained(root: string, ...parts: string[]) {
  let current = realpathSync.native(root);
  for (const part of parts) {
    if (!/^[\w.-]+$/.test(part) || part === '.' || part === '..' || part.endsWith('.'))
      throw new MemoryInputError('无效记忆路径');
    const next = path.join(current, part);
    const info = stat(next);
    if (info && (info.isSymbolicLink() || path.relative(current, realpathSync.native(next)) !== part ||
        (!info.isDirectory() && (!info.isFile() || info.nlink !== 1))))
      throw new MemoryInputError('记忆文件必须是根目录内的普通文件');
    current = next;
  }
  return current;
}

export function validateWorkspaceDir(dir: string) {
  if (!path.isAbsolute(dir) || /(?:^|[\\/])\.\.(?:[\\/]|$)|\0|^[\\/]{2}/.test(dir))
    throw new MemoryInputError('需要本地工作区绝对路径');
}

function localRoot(dir?: string) {
  if (!dir) return;
  validateWorkspaceDir(dir);
  try {
    const root = realpathSync.native(dir);
    if (stat(root)?.isDirectory()) return root;
  } catch (error) {
    if (!unavailable(error)) throw error;
  }
}

function unavailable(error: unknown) {
  return ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'EROFS'].includes((error as NodeJS.ErrnoException).code ?? '');
}

function location(loc: MemoryLocation, slot: MemorySlot) {
  const { dataDir, workspaceDir, date = today() } = loc;
  if (dataDir === ':memory:') throw new MemoryInputError('当前服务器未配置持久化目录');
  if (!validDate(date)) throw new MemoryInputError('日期须为 YYYY-MM-DD');
  switch (memorySlot(slot)) {
    case 'soul': return contained(dataDir, 'memory', 'SOUL.md');
    case 'user': return contained(dataDir, 'memory', 'USER.md');
    case 'daily': return contained(dataDir, 'memory', 'daily', date + '.md');
    case 'project': {
      const root = localRoot(workspaceDir);
      if (root) {
        try {
          const file = contained(root, '.oagent', 'MEMORY.md');
          accessSync(stat(path.dirname(file)) ? path.dirname(file) : root, constants.W_OK);
          if (stat(file)) accessSync(file, constants.W_OK);
          return file;
        } catch (error) {
          if (!unavailable(error)) throw error;
        }
      }
      const id = loc.projectId ?? (workspaceDir ? resolveProjectIdentity(workspaceDir).projectId : 'default');
      return contained(dataDir, 'memory', 'projects', id, 'MEMORY.md');
    }
  }
}

function read(filePath: string) {
  const info = stat(filePath);
  if (info && (!info.isFile() || info.nlink !== 1)) throw new MemoryInputError('无效记忆文件');
  const data = info ? readFileSync(filePath) : Buffer.alloc(0);
  const content = data.toString('utf8');
  if (!data.equals(Buffer.from(content))) throw new Error('记忆文件不是有效 UTF-8');
  return { filePath, content, exists: !!info, bytes: data.length, updatedAt: info?.mtime.toISOString() ?? null };
}

export function readMemoryFile(loc: MemoryLocation, slot: MemorySlot) {
  return { slot, ...read(location(loc, slot)) };
}

function instructions(loc: MemoryLocation) {
  const root = localRoot(loc.workspaceDir);
  return root ? ['AGENTS.md', 'CLAUDE.md'].map(name => contained(root, name)).filter(f => stat(f)?.isFile()) : [];
}

export function listMemoryFiles(loc: MemoryLocation) {
  const daily = readMemoryFile(loc, 'daily');
  const dir = path.dirname(daily.filePath);
  const dates = stat(dir) ? readdirSync(dir, { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.md'))
    .map(entry => path.parse(entry.name).name).filter(validDate).sort().reverse() : [];
  return { soul: readMemoryFile(loc, 'soul'), user: readMemoryFile(loc, 'user'), project: readMemoryFile(loc, 'project'),
    instructions: instructions(loc).map(read), daily, dates };
}

type Snapshot = ReturnType<typeof readMemoryFile>;

function replace(before: Snapshot, content: string) {
  const { filePath, slot } = before;
  if (Buffer.from(content).toString('utf8') !== content) throw new MemoryInputError('无效 UTF-8 文本');
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temp = path.join(dir, randomUUID() + '.tmp');
  try {
    writeFileSync(temp, content, { flag: 'wx', mode: 0o600, flush: true });
    if (read(temp).content !== content) throw new Error('记忆文件写入校验失败');
    const current = read(filePath);
    if (current.exists !== before.exists || current.content !== before.content ||
        path.relative(dir, realpathSync.native(dir)) !== '')
      throw new Error('记忆文件已被外部修改');
    renameSync(temp, filePath);
    const saved = read(filePath);
    if (!saved.exists || saved.content !== content) throw new Error('记忆文件回读失败');
    return { slot, ...saved };
  } finally {
    rmSync(temp, { force: true });
  }
}

export function writeMemoryFile(loc: MemoryLocation, slot: MemorySlot, content: string) {
  return replace(readMemoryFile(loc, slot), content);
}

export function appendEntry(before: Snapshot, heading: string, content: string) {
  const entry = redactMemory('## ' + heading.replace(/[\r\n]+/g, ' ') + ' (' + new Date().toISOString() + ')\n\n' + content);
  return replace(before, before.content + (before.content ? '\n\n' : '') + entry + '\n');
}

export function rollbackEntry(before: Snapshot, saved: Snapshot) {
  if (before.exists) replace(saved, before.content);
  else {
    if (read(saved.filePath).content !== saved.content) throw new Error('文件已被修改，无法回滚');
    rmSync(saved.filePath);
    if (stat(saved.filePath)) throw new Error('记忆回滚失败');
  }
}

export function appendDailyMemory(loc: MemoryLocation, summary: string, facts: string[] = [], checkpoint?: string) {
  const before = readMemoryFile(loc, 'daily');
  const marker = checkpoint && '<!-- checkpoint ' + sha256Hex(checkpoint) + ' -->';
  if (marker && before.content.includes(marker)) return before;
  return appendEntry(before, '[压缩前记忆落盘]', [summary, ...facts.map(f => '- ' + f), marker].filter(Boolean).join('\n'));
}

export function readPersonalFiles(loc: MemoryLocation) {
  return [readMemoryFile(loc, 'soul'), readMemoryFile(loc, 'user')];
}

export function buildMarkdownMemoryPrefix(loc: MemoryLocation, personal = readPersonalFiles(loc)) {
  const files = [...personal, readMemoryFile(loc, 'project')].filter(f => f.content.trim());
  const refs = instructions(loc).map(file => '工作区指令文件：' + file);
  if (!files.length && !refs.length) return;
  let lines = MAX_INDEX_LINES;
  let bytes = MAX_INDEX_BYTES;
  const blocks = files.map(({ content, filePath }) => {
    const clean = redactMemory(content).replace(/\r\n?/g, '\n');
    const view: string[] = [];
    for (const line of clean.split('\n')) {
      if (!lines || !bytes) break;
      const separator = view.length ? 1 : 0;
      const size = Buffer.byteLength(line) + separator;
      if (size > bytes) {
        // Decode only whole UTF-8 code points at the byte boundary.
        const buffer = Buffer.from(line);
        let end = bytes - separator;
        while ((buffer[end] & 0xc0) === 0x80) end--;
        view.push(buffer.toString('utf8', 0, end));
        bytes = 0;
        break;
      }
      view.push(line);
      bytes -= size;
      lines--;
    }
    const shown = view.join('\n');
    return '### ' + path.basename(filePath) + '\n' + shown + (shown === clean ? '' :
      '\n完整内容见 ' + filePath + '，可在授权范围内用 read_file 读取，已索引条目可用 recall_memory 查询。');
  });
  return ['## ' + MEMORY_REFERENCE_ONLY, ...blocks, ...refs, MEMORY_REFERENCE_ONLY].join('\n');
}
