import { parseSkillFrontmatter } from './workspace-context.js';
import { promises as fs } from 'node:fs';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { canonicalJSON, sha256Hex } from '@harness/protocol';
import { auditCapabilitySource } from '@harness/sandbox';
import type { PluginsStore, BundleVersion } from './store-plugins.js';
import type { InternalBundleRecord, PluginBundleManifest, PortablePluginBundlePackage } from './plugin-bundle-types.js';
import type { WorkspacePresetScript } from './plugins/trace-crystallizer.js';
import { effectivePermissions, validateManifest } from './plugins/extensions/track9-plugin-lifecycle.js';

export type Files = Record<string, string | Buffer>;

export function relativeFile(raw: string) {
  const rel = raw.replaceAll('\\', '/');
  if (rel.split('/').some(segment => !segment || /[ .]$|[<>:"|?*\x00-\x1f]/.test(segment) ||
      /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(segment))) throw new Error('非法插件路径');
  return rel;
}

function sanitizeDirName(id: string) {
  return relativeFile(id.replace(/[^a-zA-Z0-9._-]/g, '_'));
}

export async function directory(dir: string, create = false) {
  if (create) await fs.mkdir(dir, { recursive: true });
  const stat = await fs.lstat(dir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('插件目录无效或包含符号链接');
}

export async function snapshot(dir: string): Promise<Files> {
  const files: Files = Object.create(null);
  async function visit(current: string, prefix: string) {
    await directory(current);
    for (const entry of await fs.readdir(current, { withFileTypes: true })) {
      const rel = relativeFile(prefix + entry.name);
      if (rel !== prefix + entry.name || entry.isSymbolicLink()) throw new Error('不安全的插件文件');
      const abs = path.join(current, entry.name);
      if (entry.isDirectory()) await visit(abs, rel + '/');
      else if (entry.isFile()) {
        const bytes = await fs.readFile(abs);
        const text = bytes.toString('utf8');
        files[rel] = Buffer.from(text).equals(bytes) ? text : bytes;
      } else throw new Error('不支持的插件文件');
    }
  }
  await visit(dir, '');
  return files;
}

// Sorted POSIX names + per-file byte hashes include plugin.json, UI assets and unreferenced files.
export function digest(files: Files) {
  return sha256Hex(canonicalJSON(Object.keys(files).sort().map(key => [key, sha256Hex(files[key])])));
}

export function portableFiles(files: Files): Record<string, string> {
  const result: Record<string, string> = Object.create(null);
  for (const [key, value] of Object.entries(files)) {
    if (key === 'plugin.json') continue;
    if (typeof value !== 'string') throw new Error('便携包仅支持 UTF-8 文件，无法无损导出：' + key);
    result[key] = value;
  }
  return result;
}

// A replay-verified L2 capsule retains its tier, but its execution permissions
// and static audit must be as strict as those of the L1 pure worker.
function validateBundleManifest(manifest: PluginBundleManifest) {
  if (manifest?.id?.toLowerCase() === '.dev') throw new Error('Reserved plugin directory');
  if (manifest?.client !== undefined) {
    const c = manifest.client;
    const m = c?.maintenance;
    const token = (v: unknown) => typeof v === 'string' && /^[a-zA-Z_][\w-]*$/.test(v);
    if (m !== undefined && (!m || !token(m.region) || !token(m.className) ||
        (m.requireText !== undefined && typeof m.requireText !== 'boolean') ||
        !['observe', 'visibility'].includes(m.repair) ||
        Object.keys(m).some(k => !['region', 'className', 'requireText', 'repair'].includes(k))))
      throw new Error('Invalid client maintenance contract');
    const valid = (p: string) => typeof p === 'string' && relativeFile(p) === p && p !== 'plugin.json';
    if (c?.execution !== 'trusted-main' || !valid(c.entry) ||
        (c.style !== undefined && !valid(c.style)) ||
        (c.hostApi !== undefined && typeof c.hostApi !== 'string'))
      throw new Error('Invalid client extension manifest');
  }
  if (!Array.isArray(manifest?.tools) || !manifest.tools.some(t => t?.tier === 'L2_CAPSULE'))
    return validateManifest(manifest);
  validateManifest({ ...manifest, tools: manifest.tools.map(t =>
    t.tier === 'L2_CAPSULE' ? { ...t, tier: 'L1_FRAGMENT' } : t) });
}

// Binary assets are local-only. A JSON import cannot opt into this path.
const binaries = Symbol('local client assets');
type LocalPackage = PortablePluginBundlePackage & { [binaries]?: Files };
export function localPackage(manifest: PluginBundleManifest, raw: Files): LocalPackage {
  const files: Record<string, string> = Object.create(null);
  const assets: Files = Object.create(null);
  for (const [name, data] of Object.entries(raw)) {
    if (name === 'plugin.json') continue;
    if (typeof data === 'string') files[name] = data;
    else assets[name] = data;
  }
  return { format: 'o-agent-plugin-bundle/v2', exportedAt: new Date().toISOString(), manifest, files, [binaries]: assets };
}

export function packageFiles(pkg: LocalPackage): Files {
  if (!pkg || !['o-agent-plugin-bundle/v1', 'o-agent-plugin-bundle/v2'].includes(pkg.format))
    throw new Error('无效的插件包格式');
  validateBundleManifest(pkg.manifest);
  const files: Files = Object.create(null);
  files['plugin.json'] = canonicalJSON(pkg.manifest) + '\n';
  const names = new Set(['plugin.json']);
  for (const [key, value] of Object.entries(pkg.files ?? {})) {
    const rel = relativeFile(key);
    if (typeof value !== 'string' || names.has(rel.toLowerCase())) throw new Error('重复路径或文件格式无效');
    names.add(rel.toLowerCase());
    files[rel] = value;
  }
  for (const [name, data] of Object.entries(pkg[binaries] ?? {})) {
    const rel = relativeFile(name);
    if (names.has(rel.toLowerCase())) throw Error('Duplicate asset');
    names.add(rel.toLowerCase());
    files[rel] = data;
  }
  return files;
}

export function prepare(files: Files, sourceDir: string): InternalBundleRecord {
  const json = files['plugin.json'];
  if (typeof json !== 'string') throw new Error('缺少 UTF-8 plugin.json');
  const manifest: PluginBundleManifest = JSON.parse(json.replace(/^\uFEFF/, ''));
  validateBundleManifest(manifest);
  const file = (raw: string) => {
    const name = relativeFile(raw);
    const text = files[name];
    if (typeof text !== 'string') throw new Error('缺少 UTF-8 插件文件：' + name);
    return text;
  };
  if (manifest.client) {
    file(manifest.client.entry);
    if (manifest.client.style) file(manifest.client.style);
  }
  const toolSources = (manifest.tools ?? []).map(spec => {
    const sourceCode = file(spec.entry);
    const audit = auditCapabilitySource(sourceCode, spec.tier === 'L3_RELEASE' ? 'L3_RELEASE' : 'L1_FRAGMENT');
    if (!audit.passed) throw new Error('插件安全审计未通过：' + audit.issues.map(i => i.message).join(', '));
    return { spec, sourceCode, permissions: effectivePermissions(spec) };
  });
  const skills = (manifest.skills ?? []).map(raw => {
    const relPath = relativeFile(raw);
    const content = file(raw);
    const base = path.posix.parse(relPath);
    const fallback = base.name === 'SKILL' ? path.posix.basename(base.dir) || 'SKILL' : base.name;
    return { relPath, content, name: parseSkillFrontmatter(content, fallback).name };
  });
  for (const panel of manifest.uiPanels ?? []) {
    if (panel.entry || panel.renderMode === 'sandbox_html') file(panel.entry!);
  }
  const presetFile = manifest.presetsFile && JSON.parse(file(manifest.presetsFile));
  const presets: WorkspacePresetScript[] = Array.isArray(presetFile?.presets)
    ? presetFile.presets.filter((p: WorkspacePresetScript) => p && typeof p.name === 'string' && typeof p.command === 'string') : [];
  return { manifest, sourceDir, toolSources, skills, presets };
}

export class BundleArchive {
  constructor(private readonly pluginsRootDir: string, private readonly dao: PluginsStore) {}

  root(id: string) {
    const dir = sanitizeDirName(id);
    if (dir.toLowerCase() === '.dev') throw new Error('Reserved plugin directory');
    if (this.dao.pluginIds().some(other => other !== id && sanitizeDirName(other).toLowerCase() === dir.toLowerCase()))
      throw new Error('插件目录名称冲突');
    return path.join(this.pluginsRootDir, dir);
  }

  private async versionsDir(id: string, create = false) {
    const base = this.root(id);
    await directory(this.pluginsRootDir, create);
    await directory(base, create);
    const versions = path.join(base, 'versions');
    await directory(versions, create);
    return versions;
  }

  checkedSync(row: BundleVersion) {
    const dir = path.join(this.root(row.pluginId), 'versions', relativeFile(row.version));
    for (const parent of [this.pluginsRootDir, this.root(row.pluginId), path.dirname(dir)]) {
      const stat = lstatSync(parent);
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw Error('Invalid archive directory');
    }
    const files: Files = Object.create(null);
    const visit = (current: string, prefix: string) => {
      const stat = lstatSync(current);
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw Error('Invalid archive directory');
      for (const entry of readdirSync(current, { withFileTypes: true })) {
        const rel = relativeFile(prefix + entry.name);
        const file = path.join(current, entry.name);
        if (entry.isSymbolicLink()) throw Error('Invalid archive link');
        if (entry.isDirectory()) visit(file, rel + '/');
        else if (entry.isFile()) {
          const bytes = readFileSync(file);
          const text = bytes.toString('utf8');
          files[rel] = Buffer.from(text).equals(bytes) ? text : bytes;
        } else throw Error('Invalid archive entry');
      }
    };
    visit(dir, '');
    if (digest(files) !== row.digestSha256) throw Error('Archive SHA-256 mismatch');
    const rec = prepare(files, dir);
    if (rec.manifest.id !== row.pluginId || rec.manifest.version !== row.version) throw Error('Archive identity mismatch');
    return rec;
  }

  async checked(row: BundleVersion) {
    const dir = path.join(await this.versionsDir(row.pluginId), relativeFile(row.version));
    const files = await snapshot(dir);
    if (digest(files) !== row.digestSha256) throw new Error('插件归档 SHA-256 摘要不匹配，拒绝加载');
    const rec = prepare(files, dir);
    if (rec.manifest.id !== row.pluginId || rec.manifest.version !== row.version ||
        canonicalJSON(rec.manifest) !== canonicalJSON(row.manifest)) throw new Error('归档清单与版本记录不符');
    return { rec, files };
  }

  async save(files: Files, manifest: PluginBundleManifest) {
    const { id, version } = manifest;
    const hash = digest(files);
    const existing = this.dao.versions(id).find(v => v.version === version);
    if (existing) {
      const stored = await this.checked(existing);
      if (existing.digestSha256 !== hash) {
        // Flat installs may use indentation/BOM different from the portable serializer.
        const canonical = { ...stored.files, 'plugin.json': canonicalJSON(stored.rec.manifest) + '\n' };
        if (digest(canonical) !== hash) throw new Error('同一版本不可覆盖，请使用新版本号');
      }
      return existing;
    }
    if (!this.dao.versions(id).length) {
      const dir = this.root(id);
      await directory(this.pluginsRootDir, true);
      await fs.mkdir(dir, { recursive: true });
      await directory(dir);
      const entries = await fs.readdir(dir);
      if (entries.length && (entries.length !== 1 || entries[0] !== 'versions'))
        throw new Error('插件目录已被占用');
      if (entries.length && (await fs.readdir(await this.versionsDir(id))).length)
        throw new Error('存在未登记归档，拒绝覆盖');
    }
    const base = await this.versionsDir(id, true);
    const target = path.join(base, version);
    const staging = await fs.mkdtemp(path.join(base, '.install-'));
    let published = false;
    try {
      for (const [name, text] of Object.entries(files)) {
        const dest = path.join(staging, relativeFile(name));
        await fs.mkdir(path.dirname(dest), { recursive: true });
        await fs.writeFile(dest, text, { flag: 'wx' });
      }
      if (digest(await snapshot(staging)) !== hash) throw new Error('归档回读失败');
      await fs.rename(staging, target);
      published = true;
      return this.dao.atomic(() => this.dao.insertVersion(manifest, hash));
    } catch (err) {
      await fs.rm(published ? target : staging, { recursive: true, force: true });
      throw err;
    }
  }

  sizeBytes(id: string, version: string): number {
    const visit = (dir: string): number => {
      try {
        const stat = lstatSync(dir);
        if (stat.isSymbolicLink()) return 0;
        if (stat.isFile()) return stat.size;
        return stat.isDirectory() ? readdirSync(dir).reduce((sum, name) => sum + visit(path.join(dir, name)), 0) : 0;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
        throw error;
      }
    };
    // Never follow symlink ancestors into unrelated files.
    const ancestors = [this.pluginsRootDir, this.root(id), path.join(this.root(id), 'versions')];
    for (const dir of ancestors) {
      const stat = lstatSync(dir, { throwIfNoEntry: false });
      if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) return 0;
    }
    return visit(path.join(ancestors[ancestors.length - 1], relativeFile(version)));
  }

  async removeVersion(id: string, version: string) {
    if (this.dao.version(id, version).isActive) throw Error('不能删除当前版本');
    const sizeBytes = this.sizeBytes(id, version);
    const base = await this.versionsDir(id);
    const target = path.join(base, relativeFile(version));
    const tomb = path.join(base, `.deleting-${version}-${Date.now()}`);
    let moved = false;
    try {
      await fs.rename(target, tomb);
      moved = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    try {
      this.dao.atomic(() => this.dao.forgetVersion(id, version));
    } catch (error) {
      if (moved) await fs.rename(tomb, target);
      throw error;
    }
    // A failed physical purge is an explicit error; the tomb is retried at startup.
    if (moved) await fs.rm(tomb, { recursive: true, force: true });
    if (this.dao.versions(id).some(row => row.version === version)) throw Error('Version deletion readback failed');
    return sizeBytes;
  }

  async recoverDeletions() {
    for (const entry of await fs.readdir(this.pluginsRootDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const base = path.join(this.pluginsRootDir, entry.name, 'versions');
      let entries: string[];
      try { await directory(base); entries = await fs.readdir(base); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; }
      for (const name of entries) {
        const match = /^\.deleting-(.+)-(\d+)$/.exec(name);
        if (!match) continue;
        const version = relativeFile(match[1]);
        const registered = this.dao.pluginIds().some(id => this.root(id) === path.dirname(base) &&
          this.dao.versions(id).some(row => row.version === version));
        if (registered) await fs.rename(path.join(base, name), path.join(base, version));
        else await fs.rm(path.join(base, name), { recursive: true, force: true });
      }
    }
  }

  // Preserve every file of a flat installation, including unknown assets.
  async migrateDirectory(dir: string, manifest: PluginBundleManifest, hash: string, select: () => void) {
    const { id, version } = manifest;
    const final = this.root(id);
    const temporary = await fs.mkdtemp(path.join(this.pluginsRootDir, '.migrate-'));
    const source = path.join(temporary, 'legacy');
    await fs.rename(dir, source);
    let moved = source;
    let created = false;
    try {
      await fs.mkdir(final);
      created = true;
      const target = path.join(await this.versionsDir(id, true), version);
      await fs.rename(source, target);
      moved = target;
      this.dao.atomic(() => {
        this.dao.insertVersion(manifest, hash);
        this.dao.mark(id, version, 'active');
        select();
      });
    } catch (err) {
      if (moved !== source) await fs.rename(moved, source);
      if (created) {
        const children = await fs.readdir(final);
        if (children.includes('versions')) await fs.rmdir(path.join(final, 'versions'));
        await fs.rmdir(final);
      }
      await fs.rename(source, dir);
      throw err;
    } finally {
      await fs.rmdir(temporary);
    }
  }
}
