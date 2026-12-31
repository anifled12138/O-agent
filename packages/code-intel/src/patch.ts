import { promises as fs } from 'node:fs';
import path from 'node:path';
import { diagnosticLine, nearestHunk, textFormat, replaceWorkspaceFile, type CapabilityExecutionContext } from '@harness/kernel';
import { sha256Hex } from '@harness/protocol';
import { exclusive, filePath, gitPath, readText, relativeFile } from './paths.js';

type Hunk = { start: number; before: string[]; after: string[]; origins: number[] };
type Change = { rel: string; source?: string; copy?: boolean; create: boolean; remove: boolean; hunks: Hunk[] };
type Plan = { file: string; rel: string; before?: Buffer; after?: Buffer; mode?: number };

function parse(diff: string) {
  if (typeof diff !== 'string' || diff.includes('\0')) throw Error('需要不含 NUL 的统一 diff');
  const raw = diff.split('\n');
  const lines = raw.map(line => line.replace(/\r$/, ''));
  if (lines.at(-1) === '') lines.pop(); // terminator, not a blank context line
  const changes: Change[] = [];
  const names = new Set<string>();
  let i = 0;
  const header = (prefix: string) => {
    const line = lines[i++];
    if (!line?.startsWith(prefix)) throw Error('缺少文件头 ' + prefix);
    return gitPath(line.slice(4).split('\t')[0]);
  };
  while (i < lines.length) {
    let mode = '', source: string | undefined, dest: string | undefined, copy = false;
    let pair = '';
    while (i < lines.length && !lines[i].startsWith('--- ')) {
      const meta = lines[i];
      if (meta.startsWith('diff --git ')) {
        if (pair) break;
        pair = meta.slice('diff --git '.length);
      } else if (/^(?:new file|deleted file) mode /.test(meta)) mode = meta;
      else if (/^(rename|copy) from /.test(meta)) {
        source = gitPath(meta.slice(meta.indexOf(' from ') + 6));
        copy = meta.startsWith('copy ');
      } else if (/^(rename|copy) to /.test(meta)) dest = gitPath(meta.slice(meta.indexOf(' to ') + 4));
      else if (!/^(?:index |old mode |new mode |(?:dis)?similarity index |$)/.test(meta)) throw Error('无效文件头 ' + meta);
      i++;
    }
    let from: string, to: string;
    if (lines[i]?.startsWith('--- ')) {
      from = header('--- ');
      to = header('+++ ');
    } else if (source && dest) {
      from = 'a/' + source;
      to = 'b/' + dest;
    } else if (mode && pair) {
      // Git omits both unified headers when creating/deleting an empty file.
      const split = /^("(?:\\.|[^"\\])*"|a\/.+?) ("(?:\\.|[^"\\])*"|b\/.+)$/.exec(pair);
      if (!split || gitPath(split[1]).slice(2) !== gitPath(split[2]).slice(2)) throw Error('Invalid empty file header');
      from = mode.startsWith('new') ? '/dev/null' : gitPath(split[1]);
      to = mode.startsWith('new') ? gitPath(split[2]) : '/dev/null';
    } else continue;
    const create = from === '/dev/null', remove = to === '/dev/null';
    const prefixes = (create || from.startsWith('a/')) && (remove || to.startsWith('b/'));
    const old = prefixes ? from.slice(2) : from;
    const next = prefixes ? to.slice(2) : to;
    if (create && remove) throw Error('无效补丁');
    const moving = !create && !remove && old !== next;
    if (moving && (old !== source || next !== dest)) throw Error('Missing matching rename/copy metadata');
    const rel = relativeFile(remove ? old : next);
    for (const name of moving ? [relativeFile(old), rel] : [rel]) {
      const key = process.platform === 'win32' ? name.toLowerCase() : name;
      if (names.has(key)) throw Error('重复路径 ' + name);
      names.add(key);
    }
    const hunks: Hunk[] = [];
    while (lines[i]?.startsWith('@@')) {
      const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(lines[i++]);
      if (!m) throw Error('无效区块头 ' + rel);
      const before: string[] = [], after: string[] = [], origins: number[] = [];
      let replaceAt = 0;
      const a = Number(m[2] ?? 1), b = Number(m[4] ?? 1);
      if ((!a && !b) || (a && !Number(m[1])) || (b && !Number(m[3]))) throw Error('无效区块行号');
      while (before.length < a || after.length < b) {
        const ending = raw[i]?.endsWith('\r') ? '\r\n' : '\n';
        const line = lines[i++];
        if (line === undefined || (line !== '' && !/^[ +\-]/.test(line))) throw Error('区块行数错误 ' + rel);
        const noEol = lines[i] === '\\ No newline at end of file';
        if (noEol) i++;
        const text = line.slice(1) + (noEol ? '' : ending);
        if (line[0] === '+') origins.push(replaceAt++);
        else {
          if (line[0] !== '-') {
            origins.push(before.length);
            replaceAt = before.length + 1;
          }
          before.push(text);
        }
        if (line[0] !== '-') after.push(text);
      }
      if (before.length !== a || after.length !== b) throw Error('区块行数错误 ' + rel);
      hunks.push({start:Number(m[1]) - (a ? 1 : 0), before, after, origins});
    }
    if (!hunks.length && !create && !remove && !moving) throw Error('缺少区块 ' + rel);
    changes.push({rel,create,remove,hunks,source:moving ? relativeFile(old) : undefined,copy});
  }
  if (!changes.length) throw Error('空补丁');
  return changes;
}

function transform(change: Change, text: string) {
  const { bom, body, mixed, eol } = textFormat(text);
  const source: string[] = body.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const out: string[] = [];
  let cursor = 0, drift = 0;
  for (const [number, { start, before, after, origins }] of change.hunks.entries()) {
    let index = start + drift;
    const location = `${change.rel} hunk ${number + 1} (expected start line ${start + 1})`;
    const signed = bom && start === 0 && before[0]?.startsWith(bom);
    if (signed) before[0] = before[0].slice(bom.length);
    const last = signed ? Math.min(0, source.length - before.length) : source.length - before.length;
    const normalize = (line: string) => line.replace(/\r\n$/, '\n');
    const exact = (n: number) => before.every((line, k) => line === source[n + k]);
    // An exact match at the declared position is authoritative. Relocation
    // and EOL fallback must each be unique, even at the declared position.
    if (index < cursor || index > last || !exact(index)) {
      if (!before.length) throw Error('插入行号越界 ' + location);
      const hits: number[] = [];
      for (let n = cursor; n <= last; n++) if (exact(n)) hits.push(n);
      if (!hits.length) {
        const wanted = before.map(normalize);
        // Consumed lines still count toward global normalized ambiguity.
        for (let n = 0; n <= last; n++) {
          if (wanted.every((line, k) => line === normalize(source[n + k]))) hits.push(n);
        }
      }
      if (hits.length > 1) throw Error(`区块匹配不唯一 (Ambiguous) ${location}: matches at lines ${hits.map(n => n + 1).join(', ')}`);
      if (!hits.length || hits[0] < cursor) {
        const { label, snippet } = nearestHunk(source, before.join(''), index);
        const expected = diagnosticLine(before[0]);
        throw Error(`找不到匹配区块 ${location}: expected: ${expected}\nactual: ${snippet}\n${label}`);
      }
      index = hits[0];
      drift = index - start;
    }
    out.push(source.slice(cursor,index).join(''));
    for (const [k, value] of after.entries()) {
      const anchor = source[index + origins[k]] ?? source[index - 1];
      const ending = mixed && anchor?.endsWith('\n') ? (anchor.endsWith('\r\n') ? '\r\n' : '\n') : eol;
      const line = bom && index === 0 && k === 0 ? value.replace(/^\uFEFF/, '') : value;
      out.push(ending ? line.replace(/\r?\n$/, ending) : line);
    }
    cursor = index + before.length;
  }
  const result = out.join('') + source.slice(cursor).join('');
  if (change.remove && result) throw Error('删除补丁未覆盖全部内容 ' + change.rel);
  return bom + result;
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
    for (const change of parse(diff)) {
      ctx.signal?.throwIfAborted();
      const { rel, create, remove } = change;
      const file = await filePath(root, rel);
      ctx.onAccess?.('read', rel);
      const stat = await fs.stat(file).catch(e => { if (e.code !== 'ENOENT') throw e; });
      if ((create || !!change.source) === Boolean(stat)) throw Error('文件存在状态不匹配 ' + rel);
      const text = create ? '' : await readText(root, change.source ?? rel);
      if (change.source) {
        ctx.onAccess?.('read', change.source);
        const old = await filePath(root, change.source);
        if (!change.copy) plans.push({ file: old, rel: change.source, before: Buffer.from(text), mode: (await fs.stat(old)).mode });
      }
      const result = transform(change,text);
      plans.push({file,rel,before:create || change.source ? undefined : Buffer.from(text),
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
