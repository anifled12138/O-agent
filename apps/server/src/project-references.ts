import path from 'node:path';
import type { Microkernel } from '@harness/kernel';
import { stat } from 'node:fs/promises';
import type { ChatSession, HarnessStore } from './store.js';
import { resolveProjectIdentity, type ProjectIdentity } from './plugins/project-identity.js';

// Device-local pointers only. A reference carries neither permissions nor file contents.
export interface ProjectReference extends ProjectIdentity {
  nodeId: string;
  name: string;
  directory: string;
}

const key = 'local-project-references.v1';

export function projects(store: HarnessStore, nodeId: string) {
  return store.getSetting<ProjectReference[]>(key, []).filter(p => p.nodeId === nodeId);
}

export function rememberProject(store: HarnessStore, session: ChatSession, directory: string) {
  const nodeId = session.executionNodeId;
  const identity = resolveProjectIdentity(directory);
  const existing = store.getSetting<ProjectReference[]>(key, []);
  const name = path.basename(directory) === session.id ? session.title : path.basename(directory);
  const ref = { ...identity, directory, name, nodeId };
  const index = existing.findIndex(p => p.nodeId === nodeId && p.directory === directory);
  if (index >= 0 && JSON.stringify(existing[index]) === JSON.stringify(ref)) return;
  if (index >= 0) existing.splice(index, 1);
  store.setSetting(key, [ref, ...existing]);
}

type ExtensionProject = Pick<ProjectReference, 'name' | 'directory'> & {
  pluginId: string; version: string; revision: string; source: string; state: string;
};

export async function findProjects(store: HarnessStore, nodeId: string, query: string, kernel?: Microkernel) {
  const term = query.trim().toLowerCase();
  if (!term) throw Error('请提供项目名称或路径片段');
  const matches: ProjectReference[] = [];
  // The live registry owns extension locations and revision evidence, including pre-index installs.
  const extensions = kernel?.runtimeId === nodeId
    ? await kernel.getService<() => Promise<ExtensionProject[]>>('projects.extensions')?.() : undefined;
  for (const ext of extensions ?? []) {
    if (![ext.pluginId, ext.name, ext.directory].some(value => value.toLowerCase().includes(term))) continue;
    if ((await stat(ext.directory).catch(() => undefined))?.isDirectory())
      matches.push({ ...ext, nodeId, ...resolveProjectIdentity(ext.directory) });
  }
  for (const ref of projects(store, nodeId)) {
    if (matches.some(other => !path.relative(other.directory, ref.directory))) continue;
    if (![ref.name, ref.directory].some(value => value.toLowerCase().includes(term))) continue;
    if (!(await stat(ref.directory).catch(() => undefined))?.isDirectory()) continue;
    const current = resolveProjectIdentity(ref.directory);
    if (ref.projectId === current.projectId && ref.workspaceId === current.workspaceId) matches.push(ref);
  }
  return matches;
}
