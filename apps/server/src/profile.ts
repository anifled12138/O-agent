import { newId } from '@harness/protocol';
import type { TerminalSandboxMode, WebFetchMode, WebSearchProviderKind } from '@harness/kernel';
import type { HarnessStore, ExperienceNote, ScheduledJob, StoredCustomTool } from './store.js';
import type { PluginCenter } from './plugin-center.js';
import type { ToolWorkshopManager } from './tool-manager.js';
import type { McpManager } from './mcp-manager.js';
import type { CronScheduler } from './scheduler.js';

export interface DeclarativeOAgentProfile {
  profileVersion: 2;
  exportedAt: string;
  sourceRuntimeName: string;
  plugins: {
    enabledMap: Record<string, boolean>;
    webSearch?: { provider: WebSearchProviderKind; baseUrl: string };
    webFetch?: { mode: WebFetchMode; deepseekBaseUrl: string };
    terminal?: { sandboxMode: TerminalSandboxMode; networkIsolated: boolean; failClosed: boolean };
  };
  mcpServers: Array<{
    name: string;
    transport: 'stdio' | 'http';
    command?: string;
    args?: string[];
    url?: string;
    enabled: boolean;
  }>;
  customTools: Array<
    Pick<
      StoredCustomTool,
      'name' | 'description' | 'tier' | 'sourceCode' | 'sampleInput' | 'permissions' | 'enabled'
    >
  >;
  notes: Array<Pick<ExperienceNote, 'title' | 'tags' | 'content' | 'enabled'>>;
  automations: Array<Pick<ScheduledJob, 'name' | 'cronExpression' | 'prompt' | 'enabled'>>;
}

// Only export public endpoint components. Credentials can also occur in signed query strings.
function publicEndpoint(value: string): string {
  const url = URL.parse(value);
  if (!url || !['http:', 'https:'].includes(url.protocol)) return '';
  if (!url.username && !url.password && !url.search && !url.hash) return value;
  return url.origin + url.pathname;
}

// Omit the whole invocation when an option could carry a secret in a separate argument.
function publicInvocation(command?: string, args?: string[]) {
  const sensitive = /(?:api[-_]?key|token|secret|password|authorization|bearer|--header\b|^-H\b|:\/\/[^/]*@|[?#])/i;
  if ((command && sensitive.test(command)) || args?.some(arg => sensitive.test(arg))) return {};
  return { command, args: args && [...args] };
}

/** Excludes credential stores. User-authored code, examples, notes and prompts remain verbatim. */
export function exportDeclarativeProfile(params: {
  runtimeName: string;
  store: HarnessStore;
  pluginCenter: PluginCenter;
  mcpManager: McpManager;
  toolManager: ToolWorkshopManager;
}): DeclarativeOAgentProfile {
  const { runtimeName, store, pluginCenter, mcpManager, toolManager } = params;
  const enabledMap: Record<string, boolean> = {};
  for (const p of pluginCenter.listPlugins()) {
    enabledMap[p.id] = p.enabled;
  }
  const ws = pluginCenter.getWebSearchPublicSettings();
  const wf = pluginCenter.getWebFetchPublicSettings();
  const term = pluginCenter.getTerminalPublicSettings();

  return {
    profileVersion: 2,
    exportedAt: new Date().toISOString(),
    sourceRuntimeName: runtimeName,
    plugins: {
      enabledMap,
      webSearch: { provider: ws.provider, baseUrl: publicEndpoint(ws.baseUrl) },
      webFetch: { mode: wf.mode, deepseekBaseUrl: publicEndpoint(wf.deepseekBaseUrl) },
      terminal: {
        sandboxMode: term.sandboxMode,
        networkIsolated: term.networkIsolated,
        failClosed: term.failClosed,
      },
    },
    mcpServers: mcpManager.listServers().map((m) => ({
      name: m.name,
      transport: m.transport,
      ...publicInvocation(m.command, m.args),
      url: m.url && publicEndpoint(m.url),
      enabled: m.enabled,
    })),
    customTools: toolManager.listPublishedTools().map((t) => ({
      name: t.name,
      description: t.description,
      tier: t.tier,
      sourceCode: t.sourceCode,
      sampleInput: structuredClone(t.sampleInput),
      permissions: structuredClone(t.permissions),
      enabled: t.enabled,
    })),
    notes: store.listNotes().map((n) => ({
      title: n.title,
      tags: [...n.tags],
      content: n.content,
      enabled: n.enabled,
    })),
    automations: store.listScheduledJobs().map((j) => ({
      name: j.name,
      cronExpression: j.cronExpression,
      prompt: j.prompt,
      enabled: j.enabled,
    })),
  };
}

interface ProfileWarning {
  kind: 'plugin' | 'tool' | 'note' | 'automation' | 'mcp';
  name: string;
  reason: string;
}

export async function importDeclarativeProfile(params: {
  profile: DeclarativeOAgentProfile;
  store: HarnessStore;
  pluginCenter: PluginCenter;
  toolManager: ToolWorkshopManager;
  scheduler: CronScheduler;
}): Promise<{
  appliedPlugins: number;
  importedTools: number;
  importedNotes: number;
  importedAutomations: number;
  warnings: ProfileWarning[];
  skippedCount: number;
}> {
  const { profile, store, pluginCenter, toolManager, scheduler } = params;
  if (!profile || profile.profileVersion !== 2) {
    throw new Error('无效的 Profile 格式（需要 profileVersion: 2）');
  }

  // Never forward exception text from plugins, tool probes or parsers: it may echo secrets.
  const warnings: ProfileWarning[] = [];
  function skip(kind: ProfileWarning['kind'], name: string, reason: string) {
    warnings.push({ kind, name: name || '(unnamed)', reason });
  }
  for (const server of profile.mcpServers ?? []) {
    skip('mcp', server.name, 'MCP endpoints and credentials are not auto-imported. Configure them manually.');
  }

  let appliedPlugins = 0;
  if (profile.plugins?.webSearch) {
    pluginCenter.updateWebSearchSettings(profile.plugins.webSearch);
  }
  if (profile.plugins?.webFetch) {
    pluginCenter.updateWebFetchSettings(profile.plugins.webFetch);
  }
  if (profile.plugins?.terminal) {
    pluginCenter.updateTerminalSettings(profile.plugins.terminal);
  }
  for (const [pluginId, enabled] of Object.entries(profile.plugins?.enabledMap ?? {})) {
    try {
      await pluginCenter.togglePlugin(pluginId, Boolean(enabled));
      appliedPlugins++;
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      skip('plugin', pluginId, message.startsWith('插件不存在') ? 'Plugin not found.'
        : message.includes('API Key') ? 'Configure the plugin API key first.' : 'Plugin toggle failed.');
    }
  }

  let importedTools = 0;
  for (const t of profile.customTools ?? []) {
    if (!t.name || !t.sourceCode) {
      skip('tool', t.name, 'Missing tool name or source code.');
      continue;
    }
    if (toolManager.listAllTools().some(tool => tool.name === t.name)) {
      skip('tool', t.name, 'Duplicate tool name.');
      continue;
    }
    let failureReason = 'Tool creation failed.';
    try {
      const created = await toolManager.createTool({
        name: t.name,
        description: t.description,
        sourceCode: t.sourceCode,
        sampleInput: t.sampleInput,
        tier: t.tier === 'L3_RELEASE' ? 'L3_RELEASE' : 'L1_FRAGMENT',
        permissions: t.permissions,
      });
      if (t.enabled === false) {
        failureReason = 'Tool created but disabling failed. Check its enabled state.';
        await toolManager.setEnabled(created.tool.id, false);
      }
      importedTools++;
    } catch {
      skip('tool', t.name, failureReason);
    }
  }

  let importedNotes = 0;
  const existingTitles = new Set(store.listNotes().map((n) => n.title));
  const now = new Date().toISOString();
  for (const n of profile.notes ?? []) {
    if (!n.title || !n.content) {
      skip('note', n.title, 'Missing note title or content.');
      continue;
    }
    if (existingTitles.has(n.title)) {
      skip('note', n.title, 'Duplicate note title.');
      continue;
    }
    try {
      store.ops.transaction(() => {
        const id = newId('note');
        const tags = Array.isArray(n.tags) ? n.tags : [];
        const enabled = n.enabled ?? true;
        store.saveNote({ id, title: n.title, tags, content: n.content, enabled, createdAt: now, updatedAt: now });
        const saved = store.listNotes().find(note => note.id === id);
        if (!saved || saved.title !== n.title || saved.content !== n.content || saved.enabled !== enabled ||
            JSON.stringify(saved.tags) !== JSON.stringify(tags)) throw new Error('Note verification failed');
      });
      existingTitles.add(n.title);
      importedNotes++;
    } catch {
      skip('note', n.title, 'Note save or verification failed.');
    }
  }

  let importedAutomations = 0;
  const existingJobs = new Set(store.listScheduledJobs().map((j) => j.name));
  for (const j of profile.automations ?? []) {
    const name = typeof j.name === 'string' ? j.name.trim() : '';
    if (!name || !j.cronExpression || !j.prompt) {
      skip('automation', name, 'Missing name, cron expression or prompt.');
      continue;
    }
    if (existingJobs.has(name)) {
      skip('automation', name, 'Duplicate automation name.');
      continue;
    }
    try {
      store.ops.transaction(() => {
        const enabled = j.enabled ?? false;
        const { id } = scheduler.createJob({ name, cronExpression: j.cronExpression, prompt: j.prompt, enabled });
        const saved = store.listScheduledJobs().find(job => job.id === id);
        if (!saved || saved.name !== name || saved.cronExpression !== j.cronExpression.trim() ||
            saved.prompt !== j.prompt.trim() || saved.enabled !== enabled) throw new Error('Job verification failed');
      });
      existingJobs.add(name);
      importedAutomations++;
    } catch (error) {
      skip('automation', name, error instanceof Error && /cron/i.test(error.message)
        ? 'Invalid cron expression.' : 'Automation creation or verification failed.');
    }
  }

  return { appliedPlugins, importedTools, importedNotes, importedAutomations, warnings, skippedCount: warnings.length };
}
