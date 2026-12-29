import { promises as fs } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { type Microkernel } from '@harness/kernel';
import { auditCapabilitySource } from '@harness/sandbox';
import type { PluginUiPanelSpec } from '@harness/protocol';
import type { PluginBundleManager, PluginBundleManifest, PortablePluginBundlePackage } from '../plugin-bundle.js';
import {
  bundleLimit,
  checkPath,
  fileLimit,
  plainDirectory,
  readBundleFile,
  scanUi,
  validPanel,
} from './ui-plugin-files.js';

type Bundle = PortablePluginBundlePackage;
const locks = new Map<string, Promise<void>>();
const keyFor = (pluginId: string) => pluginId.trim().toLowerCase();
export const updatingUi = (pluginId: string) => locks.get(keyFor(pluginId));

function checkBytes(content: string) {
  if (typeof content !== 'string') throw Error('文件内容必须是 UTF-8 字符串');
  const size = Buffer.byteLength(content);
  if (size > fileLimit) throw Error('单文件不得超过 512 KiB');
  return size;
}

function validatePluginId(id: string) {
  if (
    typeof id !== 'string' ||
    !/^[a-zA-Z0-9][a-zA-Z0-9:._-]{1,63}$/.test(id) ||
    /^core:/i.test(id) ||
    Object.hasOwn(Object.prototype, id)
  )
    throw Error('非法或保留的插件 ID');
  checkPath(id.replaceAll(':', '_'));
  return id;
}

function nextPatchVersion(current: string, existing: Set<string>): string {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(current.trim());
  const major = match ? Number(match[1]) : 1;
  const minor = match ? Number(match[2]) : 0;
  let patch = match ? Number(match[3]) + 1 : 1;
  let candidate = `${major}.${minor}.${patch}`;
  while (existing.has(candidate)) {
    patch += 1;
    candidate = `${major}.${minor}.${patch}`;
  }
  return candidate;
}

function validate(pkg: Bundle, creating: boolean) {
  const { manifest: m, files } = pkg;
  if (!m.name?.trim() || !m.version?.trim() || !Array.isArray(m.uiPanels) || (creating && !m.uiPanels.length))
    throw Error('插件清单需要 name/version/uiPanels');
  const protectedPaths = new Set<string>(['plugin.json']);
  const protect = (rel: string) => {
    checkPath(rel);
    if (rel.toLowerCase().startsWith('ui/') || !Object.hasOwn(files, rel))
      throw Error('非 UI 文件缺失或与 UI 目录冲突');
    protectedPaths.add(rel.toLowerCase());
  };
  for (const rel of m.skills ?? []) protect(rel);
  if (m.presetsFile) protect(m.presetsFile);
  const names = new Set<string>();
  for (const tool of m.tools ?? []) {
    protect(tool.entry);
    if (!tool.name?.trim() || names.has(tool.name)) throw Error('工具名称为空或重复');
    names.add(tool.name);
    const tier = tool.tier ?? 'L1_FRAGMENT';
    if (tier !== 'L1_FRAGMENT' && tier !== 'L3_RELEASE') throw Error('仅支持 L1 和 L3 工具');
    const audit = auditCapabilitySource(files[tool.entry], tier);
    if (!audit.passed) throw Error('工具代码安全审计失败 ' + audit.issues.map((i) => i.rule).join(', '));
  }
  const panelIds = new Set<string>();
  for (const panel of m.uiPanels) {
    if (!validPanel(panel) || panelIds.has(panel.id)) throw Error('无效或重复的 UI 面板声明');
    panelIds.add(panel.id);
    if (panel.entry && !Object.hasOwn(files, panel.entry)) throw Error('缺少面板入口文件');
  }
  let total = checkBytes(JSON.stringify(m, null, 2) + '\n');
  const paths = new Set(['plugin.json']);
  for (const [rel, content] of Object.entries(files)) {
    checkPath(rel);
    const lower = rel.toLowerCase();
    if (paths.has(lower) || lower.startsWith('plugin.json/')) throw Error('插件文件路径冲突');
    paths.add(lower);
    total += checkBytes(content);
    if (total > bundleLimit) throw Error('插件包不得超过 2 MiB');
    if (lower.startsWith('ui/')) scanUi(rel, content);
    else if (creating && !protectedPaths.has(lower)) throw Error('非 UI 文件必须在清单中声明');
  }
}

async function snapshot(dir: string): Promise<Bundle> {
  const files: Record<string, string> = Object.create(null);
  let total = 0;
  async function walk(prefix: string) {
    const folder = path.join(dir, prefix);
    await plainDirectory(folder);
    for (const item of await fs.readdir(folder, { withFileTypes: true })) {
      const rel = prefix + item.name;
      checkPath(rel);
      if (item.isDirectory()) await walk(rel + '/');
      else {
        const bytes = await readBundleFile(dir, rel);
        total += bytes.length;
        if (total > bundleLimit) throw Error('插件包不得超过 2 MiB');
        files[rel] = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
      }
    }
  }
  await walk('');
  const manifest: PluginBundleManifest = JSON.parse(files['plugin.json']);
  delete files['plugin.json'];
  return { format: 'o-agent-plugin-bundle/v2', exportedAt: new Date().toISOString(), manifest, files };
}

async function verify(manager: PluginBundleManager, kernel: Microkernel, pkg: Bundle) {
  const { manifest: m } = pkg;
  const current = manager.getBundle(m.id);
  if (
    !current?.enabled ||
    current.lifecycleState !== 'mounted' ||
    current.error ||
    current.version !== m.version ||
    !isDeepStrictEqual(current.uiPanels, m.uiPanels ?? [])
  )
    throw Error('插件挂载或文件回读验证失败');
  const disk = await snapshot(current.sourceDir);
  if (
    !isDeepStrictEqual(disk.manifest, m) ||
    !isDeepStrictEqual({ ...disk.files }, { ...pkg.files })
  )
    throw Error('插件挂载或文件回读验证失败');
  const active = kernel.listActiveCapabilities();
  for (const tool of m.tools ?? []) {
    const cap = active.find((c) => c.id === 'bundle.' + m.id + '.' + tool.name);
    if (
      cap?.name !== tool.name ||
      cap.version !== m.version ||
      cap.status !== 'active' ||
      cap.sourceCode !== pkg.files[tool.entry]
    )
      throw Error('工具未生效 ' + tool.name);
  }
  return current;
}

export async function installUiBundle(
  manager: PluginBundleManager,
  kernel: Microkernel,
  args: Record<string, unknown>,
  creating: boolean,
  signal?: AbortSignal,
) {
  const supplied = args.manifest as PluginBundleManifest;
  const id = validatePluginId(creating ? supplied?.id : (args.pluginId as string));
  const key = keyFor(id);
  if (locks.has(key)) throw Error('该插件正在变更');
  let release!: () => void;
  locks.set(key, new Promise<void>((resolve) => { release = resolve; }));
  try {
    signal?.throwIfAborted();
    await plainDirectory(manager.pluginsRootDir);
    const current = manager.getBundle(id);
    const patch = (args.files ?? {}) as Record<string, string>;
    let previous: Bundle | undefined;
    let manifest: PluginBundleManifest;
    if (creating) {
      if (current || kernel.getPluginState(id) !== 'unmounted')
        throw Error('插件已存在，请使用 update_ui_plugin_ui');
      manifest = { ...supplied, apiVersion: 2 };
    } else {
      if (!current?.enabled || current.lifecycleState !== 'mounted')
        throw Error('仅能更新已挂载的托管插件');
      if (!Object.keys(patch).length && !args.uiPanels) throw Error('需要 files 或 uiPanels');
      for (const rel of Object.keys(patch)) {
        if (!rel.startsWith('ui/')) throw Error('仅允许更新 ui/ 文件');
        checkPath(rel);
      }
      previous = await snapshot(current.sourceDir);
      if (previous.manifest.id !== id) throw Error('目标插件 ID 已变化');
      await verify(manager, kernel, previous);
      const existingVersions = new Set<string>([previous.manifest.version]);
      try {
        for (const v of manager.lifecycle(id).versions) existingVersions.add(v.version);
      } catch {
        // fallback to active version
      }
      const nextVersion =
        typeof args.version === 'string' && args.version.trim()
          ? args.version.trim()
          : nextPatchVersion(previous.manifest.version, existingVersions);
      manifest = {
        ...previous.manifest,
        version: nextVersion,
        uiPanels: (args.uiPanels as PluginUiPanelSpec[] | undefined) ?? previous.manifest.uiPanels ?? [],
      };
    }
    const pkg: Bundle = {
      format: 'o-agent-plugin-bundle/v2',
      exportedAt: new Date().toISOString(),
      manifest,
      files: { ...previous?.files, ...patch },
    };
    validate(pkg, creating);
    signal?.throwIfAborted();

    try {
      await manager.importBundle(pkg);
      signal?.throwIfAborted();
      return await verify(manager, kernel, pkg);
    } catch (failure) {
      try {
        if (previous) {
          const after = manager.getBundle(id);
          if (
            !after ||
            after.version !== previous.manifest.version ||
            after.lifecycleState !== 'mounted'
          ) {
            await manager.rollback(id, previous.manifest.version);
          }
          await verify(manager, kernel, previous);
        } else {
          await manager.deleteBundle(id);
          if (manager.getBundle(id) || kernel.getPluginState(id) !== 'unmounted')
            throw Error('未能撤销新增插件');
        }
      } catch (rollback) {
        throw new AggregateError([failure, rollback], '插件变更和回滚失败，请检查插件目录 ' + String(rollback));
      }
      throw failure;
    }
  } finally {
    locks.delete(key);
    release();
  }
}
