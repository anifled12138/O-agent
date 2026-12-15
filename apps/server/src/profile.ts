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

/**
 * Exports a portable, secret-free declarative Profile Bundle (inspired by DeepSeek Harness Profiles).
 * API keys and auth tokens are NEVER included in exported profiles.
 */
export function exportDeclarativeProfile(params: {
  runtimeName: string;
  store: HarnessStore;
  pluginCenter: PluginCenter;
  mcpManager: McpManager;
}): DeclarativeOAgentProfile {
  const { runtimeName, store, pluginCenter, mcpManager } = params;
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
      webSearch: { provider: ws.provider, baseUrl: ws.baseUrl },
      webFetch: { mode: wf.mode, deepseekBaseUrl: wf.deepseekBaseUrl },
      terminal: {
        sandboxMode: term.sandboxMode,
        networkIsolated: term.networkIsolated,
        failClosed: term.failClosed,
      },
    },
    mcpServers: mcpManager.listServers().map((m) => ({
      name: m.name,
      transport: m.transport,
      command: m.command,
      args: m.args,
      url: m.url,
      enabled: m.enabled,
    })),
    customTools: store.listCustomTools().map((t) => ({
      name: t.name,
      description: t.description,
      tier: t.tier,
      sourceCode: t.sourceCode,
      sampleInput: t.sampleInput,
      permissions: t.permissions,
      enabled: t.enabled,
    })),
    notes: store.listNotes().map((n) => ({
      title: n.title,
      tags: n.tags,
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
}> {
  const { profile, store, pluginCenter, toolManager, scheduler } = params;
  if (!profile || profile.profileVersion !== 2) {
    throw new Error('无效的 Profile 格式（需要 profileVersion: 2）');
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
    } catch {
      // Skip plugins requiring API keys not configured yet
    }
  }

  let importedTools = 0;
  for (const t of profile.customTools ?? []) {
    if (!t.name || !t.sourceCode || store.getCustomTool(t.name)) continue;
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
        await toolManager.setEnabled(created.tool.id, false);
      }
      importedTools++;
    } catch {
      // Skip incompatible tool
    }
  }

  let importedNotes = 0;
  const existingTitles = new Set(store.listNotes().map((n) => n.title));
  const now = new Date().toISOString();
  for (const n of profile.notes ?? []) {
    if (!n.title || !n.content || existingTitles.has(n.title)) continue;
    store.saveNote({
      id: `note_${Date.now().toString(36)}_${importedNotes}`,
      title: n.title,
      tags: Array.isArray(n.tags) ? n.tags : [],
      content: n.content,
      enabled: n.enabled ?? true,
      createdAt: now,
      updatedAt: now,
    });
    importedNotes++;
  }

  let importedAutomations = 0;
  const existingJobs = new Set(store.listScheduledJobs().map((j) => j.name));
  for (const j of profile.automations ?? []) {
    if (!j.name || !j.cronExpression || !j.prompt || existingJobs.has(j.name)) continue;
    try {
      scheduler.createJob({
        name: j.name,
        cronExpression: j.cronExpression,
        prompt: j.prompt,
        enabled: j.enabled ?? false,
      });
      importedAutomations++;
    } catch {
      // Skip invalid cron
    }
  }

  return { appliedPlugins, importedTools, importedNotes, importedAutomations };
}
