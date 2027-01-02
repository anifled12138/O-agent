import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { safeResolveReal } from '@harness/kernel';
import type { LoadedPluginBundleView } from './plugin-bundle.js';
import type { DiscoveredSkill } from './workspace-context.js';

export function selectedSkills(input: string, skills: DiscoveredSkill[]) {
  const tokens = input.trim().split(/\s+/);
  return skills.filter(s => tokens[0] === '/' + s.name || tokens.includes('@skill:' + s.name));
}

export async function skillFiles(skill: DiscoveredSkill, workspace: string, global?: string, bundles?: LoadedPluginBundleView[]) {
  const bundle = bundles?.find(b => b.id === skill.bundle?.id && b.version === skill.bundle.version &&
    b.enabled && b.lifecycleState === 'mounted' && b.skills.some(s => s.relPath === skill.relPath));
  const base = skill.scope === 'workspace' ? workspace : skill.scope === 'bundle' ? bundle?.sourceDir : global;
  if (!base) throw Error('技能已卸载或版本已变更');
  const rel = skill.scope === 'global' ? path.relative(base, skill.relPath) : skill.relPath;
  const file = await safeResolveReal(base, rel);
  const root = path.dirname(file);
  const entry = path.basename(file);
  const resources = new Map<string, number>();
  let bytes = 0;
  async function scan(dir: string, depth: number) {
    if (depth > 12) throw Error('技能目录过深');
    for (const e of await fs.readdir(path.join(root, dir), { withFileTypes: true })) {
      if (e.name.startsWith('.') || ['node_modules','__pycache__'].includes(e.name)) continue;
      const key = dir ? dir + '/' + e.name : e.name;
      if (e.isDirectory()) await scan(key, depth + 1);
      if (!e.isFile() || key === entry) continue;
      const size = (await fs.stat(await safeResolveReal(root, key))).size;
      bytes += size;
      if (resources.size >= 512) throw Error('技能资源过多');
      resources.set(key, size);
    }
  }
  // Flat bundle documents have no private resource directory.
  if (!bundle || (entry === 'SKILL.md' && path.dirname(rel) !== '.')) await scan('', 0);
  const read = async (key: string) => {
    if (key !== entry && !resources.has(key)) throw Error('技能未提供该资源');
    const target = await safeResolveReal(root, key);
    const stat = await fs.lstat(target);
    if (!stat.isFile() || stat.size > 32 * 1024 * 1024) throw Error('无效或过大的技能文件');
    return fs.readFile(target);
  };
  const document = await read(entry);
  const digest = createHash('sha256').update(document).digest('hex');
  return { entry, document, digest, resources, bytes, read };
}

export async function stageSkill(files: Awaited<ReturnType<typeof skillFiles>>, workspace: string) {
  if (files.bytes > 32 * 1024 * 1024) throw Error('技能资源超过暂存限制');
  const parent = await safeResolveReal(workspace, '.o-artifacts/skills');
  await fs.mkdir(parent, { recursive: true });
  const dir = await fs.mkdtemp(path.join(parent, files.digest.slice(0, 12) + '-'));
  try {
    for (const key of [files.entry, ...files.resources.keys()]) {
      const dest = await safeResolveReal(dir, key);
      await fs.mkdir(path.dirname(dest), { recursive: true });
      await fs.writeFile(dest, key === files.entry ? files.document : await files.read(key), { flag: 'wx' });
    }
    return path.relative(workspace, dir).split(path.sep).join('/');
  } catch (e) {
    await fs.rm(dir, { recursive: true, force: true });
    throw e;
  }
}
