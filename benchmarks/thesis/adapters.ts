import { spawn, spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createModelClient, inferModelDefaults } from '@harness/provider';
import type { ContextCompactorService } from '@harness/runtime';
import { HarnessServerApp } from '../../apps/server/src/app.js';
import { runRealAgentTurn } from '../../apps/server/src/agent-runner.js';
import { childEnv } from './graders.js';
import { writeFiles, type Task } from './tasks.js';
import { withoutMask } from './no-mask.js';

export const full = 'o-agent-full',
  frozen = 'o-agent-ablation-no-evolution';
export const arms = [
  full,
  'o-agent-ablation-eager-tools',
  'o-agent-ablation-no-compaction-mask',
  frozen,
  'pi',
  'deepseek-harness',
  'hermes',
  'claude-code',
];
export type Outcome = {
  status: string;
  claimed: boolean;
  steps: number | null;
  error: string | null;
  cards?: number;
  activeCards?: number;
  maxConfirmations?: number;
  contextWindow?: number;
  modelCompactions?: number;
  hits?: number;
  verification?: string;
  compactionMs?: number;
  maskEvents?: number;
  compactions?: number;
};
export function unavailable(error: string): Outcome {
  return { status: 'unavailable', claimed: false, steps: null, error };
}
type Input = {
  arm: string;
  task: Task;
  root: string;
  dataDir: string;
  masterSecret: string;
  url: string;
  token: string;
  model: string;
  signal: AbortSignal;
};
export async function oAgent(p: Input): Promise<Outcome> {
  const server = new HarnessServerApp({
    dataDir: p.dataDir,
    runtimeId: randomUUID(),
    runtimeName: 'thesis',
    runtimeKind: 'local',
    masterSecret: p.masterSecret,
  });
  try {
    await server.init({ readOnly: true });
    const { kernel, store, bootstrap, approvalBroker, pluginCenter } = server;
    const disabled =
      p.arm === frozen
        ? ['memory', 'failure-immunity', 'domain-wiki', 'trace-crystallizer']
        : p.arm === arms[1]
          ? ['tool-search']
          : [];
    for (const name of disabled) {
      const id = 'core:' + name;
      await pluginCenter.togglePlugin(id, false);
      if (pluginCenter.isEnabled(id) || kernel.getPluginState(id) !== 'unmounted')
        throw Error('Plugin still active');
    }
    const eager = p.arm === arms[1];
    if (kernel.listActiveCapabilities().some((c) => c.name === 'tool_search') === eager)
      throw Error('Tool exposure mismatch');
    if (eager) {
      const acquireLease = kernel.acquireLease.bind(kernel);
      kernel.acquireLease = (...args) => {
        const lease = acquireLease(...args);
        return new Proxy(lease, {
          get(target, prop) {
            if (prop === 'listContracts') {
              return () => target.listContracts().map((cap) => ({ ...cap, exposure: 'core' as const }));
            }
            const value = Reflect.get(target, prop, target);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
      };
    }
    const service = kernel.services.require<ContextCompactorService>('context.compactor');
    const impl = p.arm === arms[2] ? withoutMask() : service;
    const compact = impl.compact.bind(impl);
    let contextWindow: number | undefined;
    let modelCompactions = 0,
      compactionMs = 0,
      maskEvents = 0,
      compactions = 0;
    service.compact = async (request) => {
      const start = performance.now();
      const result = await compact(request);
      if (result.compacted) {
        compactions++;
        if (result.method === 'model') modelCompactions++;
        compactionMs += performance.now() - start;
      }
      if (result.method === 'mask') maskEvents++;
      return result;
    };
    const now = new Date().toISOString(),
      id = randomUUID();
    store.saveSession({
      id,
      title: p.task.id,
      workspaceDir: p.root,
      providerId: null,
      model: p.model,
      permissionProfile: 'workspace_auto',
      executionNodeId: server.config.runtimeId,
      status: 'idle',
      planSteps: [],
      createdAt: now,
      updatedAt: now,
    });
    const session = store.getSession(id);
    if (!session || session.workspaceDir !== p.root) throw Error('Session readback failed');
    const modelClient = createModelClient({
      ...inferModelDefaults(p.model),
      ...(p.task.contextWindow === undefined ? {} : { contextWindow: p.task.contextWindow }),
      id,
      name: 'meter',
      kind: 'openai-compatible',
      model: p.model,
      baseUrl: p.url,
      apiKey: p.token,
    });
    const before = store.evolution.listImmunityCards().reduce((a, c) => a + c.hits, 0);
    const reply = await runRealAgentTurn({
      session,
      kernel,
      bootstrap,
      store,
      approvalBroker,
      hooks: server.runtimeHooks,
      modelClient,
      toolManager: server.toolManager,
      interactionEnabled: false,
      interactive: false,
      globalDataDir: p.dataDir,
      userContent: p.task.prompt,
      signal: p.signal,
      verifiers: [
        {
          kind: 'custom',
          id: 'syntax',
          name: 'Workspace syntax',
          run: async () => {
            const passed = Object.keys(p.task.files)
              .filter((f) => f.endsWith('.cjs'))
              .every(
                (f) =>
                  spawnSync(process.execPath, ['--check', f], { cwd: p.root, env: childEnv() }).status === 0,
              );
            return { passed, summary: passed ? 'Syntax verified' : 'Fix JavaScript syntax' };
          },
        },
      ],
      emit(event) {
        if (event.type === 'context_usage') contextWindow = event.contextWindow;
        if (event.type === 'approval_required') approvalBroker.resolve(event.approval.id, 'deny', id);
      },
    });
    const run = store.runtime.getLatestRun(id);
    if (!run || run.id !== reply.run?.id || run.status !== reply.run.status)
      throw Error('Run readback failed');
    const cards = store.evolution.listImmunityCards();
    return {
      status: run.status,
      claimed: run.status === 'completed',
      steps: run.usage.steps,
      error: run.status === 'completed' ? null : run.status,
      verification: reply.verification?.status,
      contextWindow,
      modelCompactions,
      compactionMs,
      maskEvents,
      compactions,
      cards: cards.length,
      activeCards: cards.filter((c) => c.status === 'active').length,
      maxConfirmations: cards.reduce((max, c) => Math.max(max, c.confirmations), 0),
      hits: cards.reduce((a, c) => a + c.hits, 0) - before,
    };
  } finally {
    await server.shutdown();
  }
}

export function detect(arm: string) {
  const probe = process.platform === 'win32' ? 'where.exe' : 'which';
  const names = arm === 'claude-code' ? ['claude'] : arm === 'deepseek-harness' ? [arm, 'dsh'] : [arm];
  for (const name of names) {
    const found = spawnSync(probe, [name], { encoding: 'utf8', env: childEnv() });
    if (found.error)
      return { binary: null, note: probe + ' failed for ' + name + ' (' + found.error.name + ')' };
    const binary = found.stdout
      .split(/\r?\n/)
      .find((file) => file && (process.platform !== 'win32' || /\.(exe|cmd|bat|com)$/i.test(file)));
    if (found.status === 0 && binary) return { binary, note: probe + ' ' + name + ' found' };
  }
  return { binary: null, note: names.map((name) => probe + ' ' + name).join(' / ') + ': not found on PATH' };
}
export const commands: Record<string, (p: Input) => string[]> = {
  pi: (p) => ['--provider', 'thesis', '--model', p.model, '--no-session', '-p', p.task.prompt],
  hermes: (p) => ['chat', '--provider', 'custom', '--model', p.model, '-q', p.task.prompt],
  'deepseek-harness': (p) => [
    '--profile',
    'headless',
    '--patch',
    join(p.dataDir, 'provider.yml'),
    '--permission-mode',
    'workspace-write',
    p.task.prompt,
  ],
  'claude-code': (p) => ['-p', p.task.prompt, '--output-format', 'json', '--dangerously-skip-permissions'],
};
export async function external(p: Input, binary: string): Promise<Outcome> {
  const native = p.arm === 'claude-code';
  const env: NodeJS.ProcessEnv = native
    ? {
        ...childEnv(),
        HOME: process.env.HOME,
        USERPROFILE: process.env.USERPROFILE,
        APPDATA: process.env.APPDATA,
        LOCALAPPDATA: process.env.LOCALAPPDATA,
      }
    : {
        ...childEnv(),
        HOME: p.dataDir,
        USERPROFILE: p.dataDir,
        PI_CODING_AGENT_DIR: p.dataDir,
        HERMES_HOME: p.dataDir,
        DSH_HOME: p.dataDir,
        OPENAI_BASE_URL: p.url,
        OPENAI_API_KEY: p.token,
        DEEPSEEK_BASE_URL: p.url,
      };
  if (p.arm === 'deepseek-harness')
    writeFiles(p.dataDir, {
      'provider.yml': JSON.stringify([
        {
          id: 'llm-pi-ai',
          config: {
            providers: {
              thesis: {
                apiKeyEnv: 'OPENAI_API_KEY',
                api: 'openai-completions',
                baseURL: p.url,
                models: [{ id: p.model }],
              },
            },
          },
        },
        { id: 'agent-default-model', config: { provider: 'thesis', model: p.model } },
      ]),
    });
  if (p.arm === 'pi')
    writeFiles(p.dataDir, {
      'models.json': JSON.stringify({
        providers: {
          thesis: {
            baseUrl: p.url,
            api: 'openai-completions',
            apiKey: 'OPENAI_API_KEY',
            authHeader: true,
            compat: { supportsDeveloperRole: false, supportsReasoningEffort: false },
            models: [{ id: p.model, name: p.model }],
          },
        },
      }),
    });
  if (p.arm === 'hermes')
    writeFiles(p.dataDir, {
      'config.yaml': JSON.stringify({ model: { provider: 'custom', base_url: p.url, default: p.model } }),
    });
  const args = commands[p.arm](p);
  // npm Windows shims require cmd. Quote each fixed prompt and reject shell expansion.
  const shim = process.platform === 'win32' && /\.(cmd|bat)$/i.test(binary);
  const quote = (s: string) => {
    if (/[%!\r\n]/.test(s)) throw Error('Unsupported shim argument');
    return '"' + s.replaceAll('"', '""') + '"';
  };
  const proc = spawn(shim ? quote(binary) : binary, shim ? args.map(quote) : args, {
    cwd: p.root,
    env,
    signal: p.signal,
    shell: shim,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const output: Buffer[] = [];
  let receivedOutput = false;
  proc.stdout.on('data', (chunk) => {
    if (native) output.push(chunk);
    else if (chunk.toString().trim()) receivedOutput = true;
  });
  const code = await new Promise<number | null>((resolve, reject) =>
    proc.once('error', reject).once('close', resolve),
  );
  if (code !== 0) return unavailable(p.arm + ' exit ' + code + ' (check authentication and CLI profile)');
  if (!native && !receivedOutput) return unavailable('CLI returned no result');
  if (native) {
    const reply = JSON.parse(Buffer.concat(output).toString());
    if (reply.is_error || reply.subtype !== 'success')
      return unavailable('Claude native result unsuccessful');
    return { status: 'completed', claimed: true, error: null, steps: reply.num_turns ?? null };
  }
  return { status: 'completed', claimed: true, error: null, steps: null };
}
