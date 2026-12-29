import { promises as fs } from 'node:fs';
import path from 'node:path';
import { replaceWorkspaceFile, type CapabilityExecutionContext } from '@harness/kernel';
import { sha256Hex } from '@harness/protocol';
import { exclusive, filePath, readText, relativeFile } from './paths.js';

type Hunk = { start: number; before: string[]; after: string[] };
type Change = { rel: string; create: boolean; remove: boolean; hunks: Hunk[] };
type Plan = { file: string; rel: string; before?: Buffer; after?: Buffer; mode?: number };

function parse(diff: string) {
  if (typeof diff !== 'string' || Buffer.byteLength(diff) > 2_000_000 || diff.includes('\0')) throw Error('需要不超过 2 MB 的统一 diff');
  const lines = diff.replaceAll('\r\n','\n').split('\n');
  const changes: Change[] = [];
  const names = new Set<string>();
  let i = 0;
  const header = (prefix: string) => {
    const line = lines[i++];
    if (!line?.startsWith(prefix)) throw Error('缺少文件头 ' + prefix);
    return line.slice(4).split('\t')[0];
  };
  while (i < lines.length) {
    if (/^(?:diff --git |index |new file mode |deleted file mode |$)/.test(lines[i])) { i++; continue; }
    const from = header('--- '), to = header('+++ ');
    const create = from === '/dev/null', remove = to === '/dev/null';
    const prefixes = (create || from.startsWith('a/')) && (remove || to.startsWith('b/'));
    const old = prefixes ? from.slice(2) : from;
    const next = prefixes ? to.slice(2) : to;
    if ((!create && !remove && old !== next) || (create && remove)) throw Error('不支持重命名或无效补丁');
    const rel = relativeFile(remove ? old : next);
    const key = process.platform === 'win32' ? rel.toLowerCase() : rel;
    if (names.has(key) || names.size >= 100) throw Error('重复路径或文件过多 ' + rel);
    names.add(key);
    const hunks: Hunk[] = [];
    while (lines[i]?.startsWith('@@')) {
      const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(lines[i++]);
      if (!m) throw Error('无效区块头 ' + rel);
      const before: string[] = [], after: string[] = [];
      const a = Number(m[2] ?? 1), b = Number(m[4] ?? 1);
      if ((!a && !b) || (a && !Number(m[1])) || (b && !Number(m[3]))) throw Error('无效区块行号');
      while (before.length < a || after.length < b) {
        const line = lines[i++];
        if (!line || !/^[ +\-]/.test(line)) throw Error('区块行数错误 ' + rel);
        const noEol = lines[i] === '\\ No newline at end of file';
        if (noEol) i++;
        const text = line.slice(1) + (noEol ? '' : '\n');
        if (line[0] !== '+') before.push(text);
        if (line[0] !== '-') after.push(text);
      }
      if (before.length !== a || after.length !== b) throw Error('区块行数错误 ' + rel);
      hunks.push({start:Number(m[1]) - (a ? 1 : 0), before, after});
    }
    if (!hunks.length) throw Error('缺少区块 ' + rel);
    changes.push({rel,create,remove,hunks});
  }
  if (!changes.length) throw Error('空补丁');
  return changes;
}

function transform(change: Change, text: string) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const source: string[] = text.replaceAll('\r\n','\n').match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const out: string[] = [];
  let cursor = 0, drift = 0;
  for (const [number, { start, before, after }] of change.hunks.entries()) {
    let index = start + drift;
    const matches = (n: number) => n >= cursor && n + before.length <= source.length &&
      before.every((s,k) => s === source[n+k]);
    if (!matches(index)) {
      const location = `${change.rel} hunk ${number + 1} (expected start line ${start + 1})`;
      const mismatch = (reason: string) => {
        const expected = before[0]?.replace(/\n$/, '').slice(0, 72) ?? '<insertion>';
        const nearby = source.slice(Math.max(0, start - 1), start + 2);
        const actual = nearby.length ? nearby.map(line => line.replace(/\n$/, '').slice(0, 46)).join('\n') : '<EOF>';
        return Error(`${reason} ${location}: expected: ${expected}\nactual: ${actual}`);
      };
      if (!before.length) throw mismatch('插入行号越界');
      let found = -1;
      for (let n = cursor; n <= source.length - before.length; n++) {
        if (!matches(n)) continue;
        if (found >= 0) throw Error(`区块匹配不唯一 ${location}: matches at lines ${found + 1}, ${n + 1}`);
        found = n;
      }
      if (found < 0) throw mismatch('找不到匹配区块');
      index = found;
      drift = index - start;
    }
    out.push(source.slice(cursor,index).join(''), after.join(''));
    cursor = index + before.length;
  }
  const result = out.join('') + source.slice(cursor).join('');
  if (change.remove && result) throw Error('删除补丁未覆盖全部内容 ' + change.rel);
  return result.replaceAll('\n',eol);
}

async function commit(plan: Plan, reverse: boolean) {
  const original = reverse ? plan.after : plan.before;
  const data = reverse ? plan.before : plan.after;
  await replaceWorkspaceFile(plan.file, data, original && sha256Hex(original));
  if (reverse && original === undefined && plan.mode !== undefined) await fs.chmod(plan.file, plan.mode);
}

export async function applyPatch(root: string, diff: string,
  ctx: Pick<CapabilityExecutionContext,'onAccess'|'signal'> = {}) {
  return exclusive(root, async () => {
    const plans: Plan[] = [];
    let total = 0;
    for (const change of parse(diff)) {
      ctx.signal?.throwIfAborted();
      const { rel, create, remove } = change;
      const file = await filePath(root, rel);
      ctx.onAccess?.('read', rel);
      const stat = await fs.stat(file).catch(e => { if (e.code !== 'ENOENT') throw e; });
      if (create === Boolean(stat)) throw Error('文件存在状态不匹配 ' + rel);
      if ((total += stat?.size ?? 0) > 32 * 1024 * 1024) throw Error('补丁涉及的原文件总量超过 32 MiB');
      const text = create ? '' : await readText(root, rel);
      const result = transform(change,text);
      plans.push({file,rel,before:create ? undefined : Buffer.from(text),
        after:remove ? undefined : Buffer.from(result),mode:stat?.mode});
    }
    const done: Plan[] = [], folders: string[] = [];
    try {
      for (const plan of plans) {
        ctx.signal?.throwIfAborted();
        let parent = await fs.realpath(root);
        for (const part of plan.rel.split('/').slice(0,-1)) {
          parent = path.join(parent,part);
          try {
            await fs.mkdir(parent);
            folders.push(parent);
          } catch (e) {
            if ((e as NodeJS.ErrnoException).code !== 'EEXIST' || !(await fs.lstat(parent)).isDirectory()) throw e;
          }
        }
        if (await filePath(root,plan.rel) !== plan.file) throw Error('目标已变化');
        ctx.onAccess?.('write',plan.rel);
        await commit(plan,false);
        done.push(plan);
      }
      for (const p of done) {
        ctx.signal?.throwIfAborted();
        const bytes = await fs.readFile(p.file).catch(e => { if (e.code !== 'ENOENT') throw e; });
        if (p.after ? !bytes?.equals(p.after) : bytes) throw Error('补丁写入校验失败 ' + p.rel);
      }
      return { files:plans.map(p => ({relPath:p.rel, status:!p.after ? 'deleted' : !p.before ? 'added' : 'modified'})) };
    } catch (error) {
      const failed: unknown[] = [];
      for (const p of done.reverse()) {
        try {
          if (await filePath(root,p.rel) !== p.file) throw Error('回滚目标已变化');
          await commit(p,true);
        } catch (e) { failed.push(e); }
      }
      for (const folder of folders.reverse()) {
        try { await fs.rmdir(folder); } catch (e) { failed.push(e); }
      }
      if (failed.length) throw new AggregateError([error,...failed],'补丁回滚不完整，请检查工作区');
      throw error;
    }
  });
}
