import { linkSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { safeResolve, safeResolveReal } from '@harness/kernel';
import { newId, sha256Hex, type EvolutionInboxItem } from '@harness/protocol';
import { classifyEvolutionProposal, isPermissionAdjacentInstruction, MemoryInputError, redactMemory } from '@harness/wiki';
import { readMemoryFile, rollbackEntry, validateWorkspaceDir, writeMemoryFile } from './memory-files.js';
import { computeWorkspaceHash, resolveProjectIdentity } from './plugins/project-identity.js';
import type { HarnessStore } from './store.js';

type Options = { store: HarnessStore; dataDir: string; workspaceDir?: string };
type Workspace = Required<Options> & ReturnType<typeof resolveProjectIdentity> & { workspaceHash: string; root: string };
type Report = {
  skipped: boolean; reason?: string; prunedStaleMemories: number; promotedBullets: number;
  withdrawnSkills: { rel: string; undoId: string }[];
  crystallizedSkills: string[]; reconciledArchived: number; memoryFilePath?: string;
};
type Rollback = () => void;
const start = '<!-- oa:auto-dream:start -->';
const end = '<!-- oa:auto-dream:end -->';
const stat = (file: string) => lstatSync(file, { throwIfNoEntry: false });

function atomic<T>(store: HarnessStore, work: (rollback: Rollback[]) => T) {
  const rollback: Rollback[] = [];
  try {
    return store.memory.transaction(() => work(rollback));
  } catch (error) {
    const failures = [error];
    for (const undo of rollback.reverse()) {
      try { undo(); } catch (failure) { failures.push(failure); }
    }
    if (failures.length > 1) throw new AggregateError(failures, 'Dream rollback failed');
    throw error;
  }
}

function decide(w: Workspace, target: string, action: 'pruned_stale' | 'crystallized_skill', details: object,
  kind = action === 'pruned_stale' ? 'memory' : 'skill') {
  const db = w.store.getRawDb();
  const id = newId('decision');
  const reason = JSON.stringify(details);
  db.prepare('UPDATE evolution_decisions SET reversible=0 WHERE target_id=? AND target_kind=? AND workspace_hash=? AND reversible=1')
    .run(target, kind, w.workspaceHash);
  db.prepare(`INSERT INTO evolution_decisions
    (id,workspace_hash,target_id,target_kind,action,reason,automated,reversible,created_at)
    VALUES(?,?,?,?,?,?,1,1,?)`).run(id, w.workspaceHash, target, kind, action, reason, new Date().toISOString());
  if (!db.prepare(`SELECT id FROM evolution_decisions WHERE id=? AND target_id=? AND action=? AND reason=?
      AND workspace_hash=? AND reversible=1 AND automated=1`).get(id, target, action, reason, w.workspaceHash))
    throw new Error('Dream decision missing');
  return id;
}

// Only standalone relative file references. Never interpret the tail of a URL,
// absolute path or traversal as evidence. A link or unreadable path is not proof of deletion.
function references(body: string) {
  return body.replaceAll('\\', '/').matchAll(/(?:^|[\s\x60'"(\[：，])(?:\.\/)?((?:(?!\.{1,2}\/)[\p{L}\p{N}_@.-]+\/)*[\p{L}\p{N}_@.-]+\.[a-zA-Z0-9]+)(?=$|[\s\x60'")\],:;。，]|\.(?:\s|$))/gu);
}

function stale(root: string, text: string) {
  let found = false;
  for (const [, ref] of references(text)) {
    if (!ref.includes('/')) continue;
    const [first] = ref.split('/');
    if (!/^(apps|packages|src|lib|tests?|docs|scripts|config|tools|server|client|public|dist|bin)$/i.test(first)
        && !stat(safeResolve(root, first))) continue;
    found = true;
    if (referenceState(root, ref) !== 'missing') return false;
  }
  return found;
}

function prune(w: Workspace) {
  const { memory } = w.store;
  let count = 0;
  for (const card of memory.list(w)) {
    if (!['workspace', 'project'].includes(card.scope) || !card.enabled || card.status !== 'active' ||
        !stale(w.root, card.content)) continue;
    if (!stat(w.root)?.isDirectory()) throw new Error('Workspace disconnected');
    const original = memory.get(card.id);
    if (!original || original.version !== card.version) throw new Error('Memory changed');
    // A pitfall is a mirror. Retire its source too, or failure-immunity will
    // still deliver the dead path and a subsequent sync can reactivate it.
    const source = card.id.startsWith('pitfall_') &&
      w.store.evolution.getImmunityCard(card.id.substring('pitfall_'.length));
    if (source && (source.workspaceHash !== w.workspaceHash || source.status !== 'active')) continue;
    if (source) {
      w.store.evolution.saveVerifiedCard({ ...source, status: 'deprecated', updatedAt: new Date().toISOString() });
    } else memory.edit(original, { status: 'archived', enabled: false });
    const saved = memory.get(card.id);
    if (saved?.status !== 'archived' || saved.enabled) throw new Error('Archive verification failed');
    decide(w, card.id, 'pruned_stale', { version: saved.version, immunityId: source ? source.id : undefined });
    count++;
  }
  return count;
}

function* daily(w: Workspace) {
  // Daily files are global. Untagged legacy flushes are ambiguous across projects.
  const shared = w.store.getRawDb().prepare('SELECT 1 FROM sessions WHERE workspace_dir<>?').get(w.workspaceDir)
    || w.store.memory.getPrivacySettings().isolatedProjectIds.length;
  const date = new Date();
  // Product retention window for promotion is today and the previous two UTC journal dates.
  for (let day = 0; day < 3; day++, date.setUTCDate(date.getUTCDate() - 1)) {
    const file = readMemoryFile({ ...w, date: date.toISOString().split('T')[0] }, 'daily');
    for (const entry of redactMemory(file.content).split(/^##\s+/m)) {
      const projects = [...entry.matchAll(/^- 项目：(.+)$/gm)];
      if (projects.length ? projects.some(m => m[1].trim() !== w.projectId) : shared) continue;
      const flush = entry.startsWith('[压缩前记忆落盘]');
      for (const line of entry.split(/\r?\n/)) {
        const bullet = /^\s*[-*+]\s+(.+)/.exec(line)?.[1];
        if (bullet && /^(项目|会话)：/.test(bullet)) continue;
        if ((flush && bullet) || /^(?:不可违反约束|关键约束|已完成|已验证|修复|约束|verified|fixed|constraint|must\b)/i.test(bullet ?? line))
          yield bullet ?? line;
      }
    }
  }
}

function promote(w: Workspace, report: Report, rollback: Rollback[]) {
  const before = readMemoryFile(w, 'project');
  const { content } = before;
  const left = content.indexOf(start);
  const right = content.indexOf(end);
  if ((left === -1) !== (right === -1) || left > right ||
      left !== content.lastIndexOf(start) || right !== content.lastIndexOf(end))
    throw new MemoryInputError('Invalid auto-dream markers');
  const old = left < 0 ? '' : content.substring(left + start.length, right);
  const bullets = new Set<string>();
  const add = (raw: string) => {
    const value = redactMemory(raw).trim().replace(/\s+/g, ' ');
    if (!value || value.includes('<!--') || stale(w.root, value)) return;
    // Inspect the instruction separately from already masked credential assignments.
    const instruction = value.replace(/(?:api[ _-]?key|token|secret|password|passwd|authorization|signature|密钥|令牌|密码)\s*[:=：]\s*\[redacted\]|Bearer \[redacted\]|\[redacted\]/gi, '');
    if (!isPermissionAdjacentInstruction(instruction)) bullets.add(value);
  };
  // Keep durable journal insights beyond the ingestion window. Rebuild immunity
  // from current evidence so deprecations and expiry take effect on the next pulse.
  const previous = new Set([...redactMemory(old).matchAll(/^- (.+)$/gm)].map(m => m[1].trim()));
  for (const value of previous) if (!value.startsWith('[immunity] ')) add(value);
  for (const value of daily(w)) add(value);
  const cards = w.store.evolution.listImmunityCards({ workspaceHash: w.workspaceHash, status: 'active' });
  for (const card of cards) {
    if (card.confirmations >= 2 && (!card.expiresAt || Date.parse(card.expiresAt) > Date.now()) &&
        !bullets.has(redactMemory(card.recommendedFix).trim().replace(/\s+/g, ' ')))
      add('[immunity] ' + card.recommendedFix);
  }
  if (!bullets.size && left < 0) return;
  const block = [start, ...Array.from(bullets, value => '- ' + value), end].join('\n');
  const next = left < 0 ? content + (content ? '\n\n' : '') + block + '\n'
    : content.substring(0, left) + block + content.substring(right + end.length);
  if (next !== content) {
    const current = readMemoryFile(w, 'project');
    if (current.filePath !== before.filePath || current.content !== content || current.exists !== before.exists)
      throw new Error('Project memory changed');
    const saved = writeMemoryFile(w, 'project', next);
    rollback.push(() => rollbackEntry(before, saved));
    if (saved.content !== next || saved.filePath !== before.filePath) throw new Error('Project memory write failed');
    report.promotedBullets = [...bullets].filter(value => !previous.has(value)).length;
  }
  report.memoryFilePath = before.filePath;
}

function proposal(w: Workspace, item: EvolutionInboxItem) {
  const p = item.payload;
  if (!['wiki_note', 'skill_draft'].includes(item.kind) || !(item.confidence >= 0.75) ||
      p.type === 'conflict' || p.executable || p.mutating || p.sourceCode || p.command ||
      (p.recommendedForm && !['skill', 'advisory_sop'].includes(String(p.recommendedForm))) ||
      (p.projectId && p.projectId !== w.projectId) || (p.workspaceId && p.workspaceId !== w.workspaceId)) return;
  const candidate = w.store.evolution.getCrystallizationCandidate(item.id);
  if (candidate && (candidate.workspaceHash !== w.workspaceHash || candidate.status !== 'proposed' ||
      candidate.recommendedForm !== 'skill' || candidate.sampleCommand)) return;
  // TraceCrystallizer may already have activated a workspace SOP before the heartbeat.
  if (item.status === 'accepted') {
    const sop = typeof p.memoryId === 'string' && w.store.memory.get(p.memoryId);
    if (!candidate || !sop || sop.kind !== 'sop' || !sop.enabled || sop.status !== 'active' ||
        sop.workspaceHash !== w.workspaceHash || sop.content !== p.content) return;
  }
  const sequence = candidate?.toolSequence ?? p.toolSequence;
  if (!Array.isArray(sequence) || !sequence.length || !sequence.every(t => typeof t === 'string')) return;
  const body = typeof p.content === 'string' ? p.content :
    Array.isArray(p.steps) && p.steps.every(s => typeof s === 'string') ? p.steps.join('\n') : '';
  if (!body.trim() || stale(w.root, body) ||
      (!/^\s*(?:\d+[.)、]|[-*+])\s*/m.test(body) && !sequence.every(tool => body.includes(tool)))) return;
  const db = w.store.getRawDb();
  const evidence = p.runIds ?? p.supportingRunIds;
  const rows = db.prepare(`SELECT r.id, r.session_id FROM runs r JOIN sessions s ON r.session_id=s.id
    WHERE r.status='completed' AND r.workspace_dir=? AND s.workspace_dir=? AND
    (r.id IN (SELECT value FROM json_each(?)) OR r.id IN
      (SELECT run_id FROM mining_facts f WHERE workspace=? AND pattern=?
       AND NOT EXISTS (SELECT 1 FROM mining_queue q WHERE q.workspace=f.workspace AND q.run_id=f.run_id)))`)
    .all(w.workspaceDir, w.workspaceDir, JSON.stringify(Array.isArray(evidence) ? evidence : []),
      w.workspaceDir, JSON.stringify(['seq', ...sequence]));
  if (new Set(rows.map(row => row.session_id)).size < 2) return;
  const content = [item.title, item.summary, JSON.stringify(p), body].join('\n');
  if (classifyEvolutionProposal({ kind: 'advisory_sop', content, toolSequence: sequence,
    runIds: rows.map(row => String(row.id)) }) !== 'auto_activate') return;
  const title = redactMemory(item.title).replace(/\s+/g, ' ').trim();
  const slug = 'dream-' + (title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || sha256Hex(body));
  const rel = `.oagent/skills/${slug}/SKILL.md`;
  const markdown = redactMemory(`---\nname: ${slug}\ndescription: ${JSON.stringify(title)}\n---\n\n${body.trim()}\n`);
  const trigger = typeof p.trigger === 'string' ? stepKey(redactMemory(p.trigger)).toLowerCase() : undefined;
  return { item, candidate, rel, markdown, trigger };
}

function skillPath(root: string, rel: string) {
  if (!/^\.oagent\/skills\/dream-[\w-]+\/SKILL\.md$/.test(rel)) throw new Error('Invalid skill path');
  let file = root;
  for (const part of rel.split('/')) {
    file = safeResolve(file, part);
    if (stat(file)?.isSymbolicLink()) throw new Error('Linked skill path');
  }
  return file;
}

function publish(file: string, content: string, rollback?: Rollback[]) {
  mkdirSync(path.dirname(file), { recursive: true });
  if (path.relative(path.dirname(file), realpathSync.native(path.dirname(file)))) throw new Error('Skill path changed');
  const temp = file + '.' + newId('stage');
  try {
    writeFileSync(temp, content, { flag: 'wx', flush: true, mode: 0o600 });
    if (readFileSync(temp, 'utf8') !== content) throw new Error('Invalid skill encoding');
    // Atomic no-clobber publication, including on Windows. A concurrent user file always wins.
    linkSync(temp, file);
    rollback?.push(() => {
      if (readFileSync(file, 'utf8') !== content) throw new Error('Published skill changed');
      unlinkSync(file);
      if (stat(file)) throw new Error('Skill rollback failed');
    });
  } finally {
    if (stat(temp)) unlinkSync(temp);
  }
  if (readFileSync(file, 'utf8') !== content) throw new Error('Skill readback failed');
}

// Only ledger-backed publications are managed. A directory name alone never proves ownership.
type SkillRecord = {
  rel: string; digest: string; steps?: string[]; refs?: string[]; trigger?: string;
};
type Skill = SkillRecord & { content?: string; restored: boolean };

function steps(markdown: string) {
  return markdown.replace(/^---\n[\s\S]*?\n---\n/, '').trim().split(/\r?\n/).filter(line => line.trim());
}

function stepKey(line: string) {
  return line.normalize('NFKC').trim().replace(/^(?:\d+[.)、]|[-*+])\s*/, '').replace(/\s+/g, ' ');
}

function overlap(a: string[], b: string[]) {
  const left = new Set(a.map(stepKey));
  const right = new Set(b.map(stepKey));
  let common = 0;
  for (const step of left) if (right.has(step)) common++;
  // A strict majority on both sides, or a complete workflow contained in an extension.
  return common > 0 && (common * 2 > Math.max(left.size, right.size) ||
    (common > 1 && common === Math.min(left.size, right.size)));
}

function mergeSkill(content: string, incoming: string[]) {
  const previous = steps(content);
  const seen = new Set(previous.map(stepKey));
  let number = previous.filter(line => /^\d+[.)、]/.test(line)).length;
  for (const line of incoming) {
    if (seen.has(stepKey(line))) continue;
    seen.add(stepKey(line));
    content += line.replace(/^\d+(?=[.)、])/, () => String(++number)) + '\n';
  }
  return content;
}

// Record actual workspace files at publication, including root files and uncommon directories.
// A missing parent is evidence only when we previously observed the file.
function fileReferences(root: string, body: string) {
  const refs = new Set<string>();
  for (const [, ref] of references(body)) if (referenceState(root, ref) === 'file') refs.add(ref);
  return [...refs];
}

function referenceState(root: string, ref: string) {
  let current = root;
  for (const part of ref.split('/')) {
    current = safeResolve(current, part);
    const info = stat(current);
    if (!info) return 'missing';
    if (info.isSymbolicLink()) return 'unknown';
    if (!info.isDirectory()) return info.isFile() && current === safeResolve(root, ref) ? 'file' : 'unknown';
  }
  return 'unknown';
}

function removeSkill(file: string, content: string, rollback: Rollback[]) {
  if (!stat(file)?.isFile() || readFileSync(file, 'utf8') !== content) throw new MemoryInputError('Skill changed');
  // Move first and verify the actual removed inode. If an editor won the race,
  // restore its bytes without replacing any newer file at the original path.
  const staged = file + '.' + newId('retired');
  renameSync(file, staged);
  rollback.push(() => {
    if (!stat(staged)) return publish(file, content);
    linkSync(staged, file);
    unlinkSync(staged);
  });
  if (!stat(staged)?.isFile() || readFileSync(staged, 'utf8') !== content)
    throw new MemoryInputError('Skill changed');
  unlinkSync(staged);
  if (stat(file)) throw new Error('Skill removal failed');
}

function managedSkills(w: Workspace, report: Report, rollback: Rollback[]) {
  const rows = w.store.getRawDb().prepare(`SELECT action, reason, reverted_at FROM evolution_decisions
    WHERE workspace_hash=? AND target_kind='skill' AND automated=1
    AND (action='pruned_stale' OR (action='crystallized_skill' AND reverted_at IS NULL))
    ORDER BY rowid DESC`)
    .iterate(w.workspaceHash);
  const skills = new Map<string, Skill>();
  const restored = new Set<string>();
  for (const row of rows) {
    const record: SkillRecord = JSON.parse(String(row.reason));
    const { rel, digest, refs } = record;
    if (skills.has(rel)) continue;
    if (row.reverted_at) {
      restored.add(rel);
      continue;
    }
    const skill: Skill = { rel, digest, steps: record.steps, trigger: record.trigger, restored: restored.has(rel) };
    skills.set(rel, skill);
    if (row.action === 'pruned_stale') continue;
    const file = skillPath(w.root, rel);
    if (!stat(file)?.isFile()) continue;
    const content = readFileSync(file, 'utf8');
    if (sha256Hex(content) !== digest) continue;
    skill.steps ??= steps(content);
    if (!skill.restored && (refs ? refs.some(ref => referenceState(w.root, ref) === 'missing')
      : stale(w.root, skill.steps.join('\n')))) {
      if (!stat(w.root)?.isDirectory()) throw new Error('Workspace disconnected');
      removeSkill(file, content, rollback);
      const undoId = decide(w, rel, 'pruned_stale', { rel, digest, content, steps: skill.steps }, 'skill');
      report.withdrawnSkills.push({ rel, undoId });
    } else skill.content = content;
  }
  return skills;
}

function crystallize(w: Workspace, report: Report, rollback: Rollback[]) {
  const { memory, evolution } = w.store;
  const rows = w.store.getRawDb().prepare(`SELECT data FROM evolution_inbox WHERE workspace_hash=?
    AND (status='pending' OR (status='accepted' AND json_extract(data,'$.payload.memoryId') IS NOT NULL))
    AND json_extract(data,'$.kind') IN ('wiki_note','skill_draft') ORDER BY rowid`).all(w.workspaceHash);
  const skills = managedSkills(w, report, rollback);
  for (const row of rows) {
    const plan = proposal(w, JSON.parse(String(row.data)));
    if (!plan) continue;
    const { item, candidate, trigger } = plan;
    const incoming = steps(plan.markdown);
    const existing = skills.get(plan.rel) ?? [...skills.values()].find(skill =>
      (trigger && trigger === skill.trigger) || (skill.steps && overlap(skill.steps, incoming)));
    const rel = existing?.rel ?? plan.rel;
    const file = skillPath(w.root, rel);
    if (existing && (!existing.content || existing.restored)) continue;
    if (!existing && stat(file)) continue;
    const previous = existing?.content;
    const markdown = previous ? mergeSkill(previous, incoming) : plan.markdown;
    if (previous === markdown) continue;
    if (previous) removeSkill(file, previous, rollback);
    publish(file, markdown, rollback);
    const merged = steps(markdown);
    const record = { rel, digest: sha256Hex(markdown), steps: merged,
      trigger: existing?.trigger || trigger, refs: fileReferences(w.root, merged.join('\n')) };
    skills.set(rel, { ...record, content: markdown, restored: false });
    if (candidate) {
      evolution.saveCrystallizationCandidate({ ...candidate, status: 'materialized',
        materializedTarget: rel, updatedAt: new Date().toISOString() });
      const saved = evolution.getCrystallizationCandidate(item.id);
      if (saved?.status !== 'materialized' || saved.materializedTarget !== rel) throw new Error('Candidate write failed');
    }
    if (item.status === 'pending') memory.resolve(item, 'accepted');
    if (memory.item(item.id)?.status !== 'accepted') throw new Error('Skill acceptance failed');
    decide(w, item.id, 'crystallized_skill', { ...record, previous, prior: item.status });
    report.crystallizedSkills.push(rel);
  }
}

export async function runSleepTimeDream({ store, dataDir, workspaceDir }: Options): Promise<Report> {
  const report: Report = { skipped: false, prunedStaleMemories: 0, promotedBullets: 0,
    crystallizedSkills: [], withdrawnSkills: [], reconciledArchived: 0 };
  const skip = (reason: string) => ({ ...report, skipped: true, reason });
  const privacy = store.memory.getPrivacySettings();
  if (privacy.autoLearnPaused) return skip('privacy_paused');
  if (!workspaceDir) {
    // Preserve legacy global heartbeat maintenance without guessing a workspace for publication.
    store.memory.consolidate();
    return report;
  }
  validateWorkspaceDir(workspaceDir);
  const identity = resolveProjectIdentity(workspaceDir);
  if (privacy.isolatedProjectIds.includes(identity.projectId)) return skip('privacy_paused');
  if (!statSync(workspaceDir, { throwIfNoEntry: false })?.isDirectory()) return skip('workspace_unavailable');
  const root = realpathSync.native(workspaceDir);
  const w = { store, dataDir, workspaceDir, root, ...identity, workspaceHash: computeWorkspaceHash(workspaceDir) };
  const skills = await safeResolveReal(root, '.oagent/skills');
  if (path.relative(safeResolve(root, '.oagent/skills'), skills)) throw new Error('Linked skills directory');
  return atomic(store, rollback => {
    const current = store.memory.getPrivacySettings();
    if (current.autoLearnPaused || current.isolatedProjectIds.includes(w.projectId)) return skip('privacy_paused');
    if (realpathSync.native(workspaceDir) !== root) throw new Error('Workspace changed');
    store.memory.consolidate(identity);
    // Reconciliation dismisses even eligible advisory proposals. Consume them first
    // within the same savepoint, so failure leaves their original evidence pending.
    crystallize(w, report, rollback);
    report.reconciledArchived = store.evolution.reconcilePendingInbox(w.workspaceHash).archivedCount;
    // The workbench verifies the total number of pruned_stale decisions before offering undo.
    report.prunedStaleMemories = prune(w) + report.withdrawnSkills.length;
    promote(w, report, rollback);
    return report;
  });
}

// The legacy evolution undo handler only knows active SOPs and immunity cards.
export async function undoDreamDecision(store: HarnessStore, workspaceDir: string, id: string) {
  validateWorkspaceDir(workspaceDir);
  const root = realpathSync.native(workspaceDir);
  const db = store.getRawDb();
  const query = db.prepare(`SELECT * FROM evolution_decisions WHERE id=? AND workspace_hash=?
    AND reversible=1 AND reverted_at IS NULL AND automated=1 AND action IN ('pruned_stale','crystallized_skill')`);
  const lookup = () => query.get(id, computeWorkspaceHash(workspaceDir));
  const row = lookup();
  if (!row) throw new MemoryInputError('No reversible dream decision');
  const target = String(row.target_id);
  const details = JSON.parse(String(row.reason));
  const file = details.rel ? await safeResolveReal(root, details.rel) : undefined;
  return atomic(store, rollback => {
    if (!lookup() || realpathSync.native(workspaceDir) !== root) throw new MemoryInputError('Decision changed');
    if (row.action === 'pruned_stale' && row.target_kind === 'skill') {
      if (!file || skillPath(root, details.rel) !== file || stat(file) ||
          typeof details.content !== 'string' || sha256Hex(details.content) !== details.digest)
        throw new MemoryInputError('Skill changed');
      publish(file, details.content, rollback);
    } else if (row.action === 'pruned_stale') {
      const card = store.memory.get(target);
      if (card?.status !== 'archived' || card.version !== details.version) throw new MemoryInputError('Memory changed');
      if (details.immunityId) {
        const source = store.evolution.getImmunityCard(details.immunityId);
        if (source?.status !== 'deprecated' || source.workspaceHash !== row.workspace_hash)
          throw new MemoryInputError('Immunity card changed');
        store.evolution.saveVerifiedCard({ ...source, status: 'active', updatedAt: new Date().toISOString() });
      } else store.memory.edit(card, { enabled: true, status: 'active' });
      const saved = store.memory.get(target);
      if (saved?.status !== 'active' || !saved.enabled) throw new Error('Restore failed');
    } else {
      if (!file || skillPath(root, details.rel) !== file || !stat(file)?.isFile() ||
          store.memory.item(target)?.status !== 'accepted') throw new MemoryInputError('Skill changed');
      const content = readFileSync(file, 'utf8');
      if (sha256Hex(content) !== details.digest) throw new MemoryInputError('Skill modified');
      const candidate = store.evolution.getCrystallizationCandidate(target);
      if (candidate) {
        if (candidate.materializedTarget !== details.rel) throw new MemoryInputError('Candidate changed');
        store.evolution.saveCrystallizationCandidate({ ...candidate, status: 'dismissed',
          materializedTarget: undefined, updatedAt: new Date().toISOString() });
        if (store.evolution.getCrystallizationCandidate(target)?.status !== 'dismissed') throw new Error('Dismiss failed');
      }
      if (details.prior === 'pending') {
        db.prepare("UPDATE evolution_inbox SET data=json_set(data,'$.status','dismissed') WHERE id=?").run(target);
        if (store.memory.item(target)?.status !== 'dismissed') throw new Error('Inbox undo failed');
      }
      if (details.previous !== content) {
        removeSkill(file, content, rollback);
        if (details.previous) publish(file, details.previous, rollback);
      }
    }
    const revertedAt = new Date().toISOString();
    db.prepare('UPDATE evolution_decisions SET reversible=0,reverted_at=? WHERE id=?').run(revertedAt, id);
    if (!db.prepare('SELECT id FROM evolution_decisions WHERE id=? AND reversible=0 AND reverted_at=?').get(id, revertedAt))
      throw new Error('Undo verification failed');
    return { id, targetId: target, revertedAt };
  });
}
