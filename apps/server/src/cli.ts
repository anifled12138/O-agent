#!/usr/bin/env node
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { DEFAULT_PERMISSION_PROFILE, newId, type RunBudget, type RunStatus } from '@harness/protocol';
import { loadOrCreateMasterSecret } from '@harness/provider';
import { HarnessServerApp } from './app.js';
import { evaluateToolApproval } from './approval.js';
import { runRealAgentTurn } from './agent-runner.js';
import {
  exportDeclarativeProfile,
  importDeclarativeProfile,
  type DeclarativeOAgentProfile,
} from './profile.js';

function parseArgs(argv: string[]): { command: string; flags: Record<string, string | boolean> } {
  const [command = 'help', ...rest] = argv;
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = rest[i + 1];
      if (!next || next.startsWith('--')) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i++;
      }
    }
  }
  return { command, flags };
}

export function exitCodeForRunStatus(status?: RunStatus): number {
  if (status === 'completed') return 0;
  if (status === 'budget_exhausted') return 2;
  if (status === 'waiting_approval' || status === 'waiting_user') return 3;
  return 1;
}

async function main() {
  const { command, flags } = parseArgs(process.argv.slice(2));
  const dataDir = path.resolve(
    String(flags['data-dir'] || process.env.HARNESS_DATA_DIR || path.join(process.cwd(), 'data-v2')),
  );

  if (command === 'help' || command === '--help') {
    console.log(`O-Agent Headless CLI (V2)
Usage:
  o-agent run --prompt "<task>" [--session <id>|--resume <id>] [--workspace <dir>] [--provider <id>] [--model <name>] [--max-steps <n>] [--max-tokens <n>] [--max-model-requests <n>] [--max-wall-ms <n>] [--json|--jsonl] [--allow-all] [--data-dir <dir>]
    --allow-all permits routine tools only. High-risk operations require a human and are denied here.
  o-agent events [--verify] [--limit 50] [--data-dir <dir>]
  o-agent runs --session <id> [--data-dir <dir>]
  o-agent profile-export --out <file.json> [--data-dir <dir>]
  o-agent profile-import --in <file.json> [--data-dir <dir>]`);
    return;
  }

  const isReadOnlyCommand =
    command === 'events' || command === 'runs' || command === 'profile-export';

  const { masterSecret, fallbackSecrets } = loadOrCreateMasterSecret(
    dataDir,
    process.env.HARNESS_MASTER_SECRET,
  );
  const harness = new HarnessServerApp({
    dataDir,
    runtimeId: `cli_headless_${process.pid}`,
    runtimeName: 'O-Agent CLI',
    runtimeKind: 'local',
    masterSecret,
    fallbackMasterSecrets: fallbackSecrets,
  });
  // Read-only commands NEVER trigger boot crash-recovery or start background schedulers!
  await harness.init({ readOnly: isReadOnlyCommand, resumeInbox: false });
  harness.scheduler.stop();
  harness.cloudLink.stop();

  try {
    if (command === 'events') {
      const chain = harness.store.verifyEventChain();
      const stats = harness.store.getUsageStats();
      const limit = Number(flags.limit || 20);
      const events = harness.store.listEvents({ limit });
      console.log(JSON.stringify({ chain, stats, recentCount: events.length, events }, null, 2));
      if (flags.verify && !chain.valid) {
        process.exitCode = 1;
      }
      return;
    }

    if (command === 'runs') {
      const sid = typeof flags.session === 'string' ? flags.session : '';
      if (!sid) throw new Error('请通过 --session <id> 指定会话 ID');
      const runs = harness.store.runtime.listRunsBySession(sid, Number(flags.limit || 20));
      const artifacts = harness.store.runtime.listArtifactsBySession(sid);
      console.log(JSON.stringify({ sessionId: sid, runs, artifacts }, null, 2));
      return;
    }

    if (command === 'profile-export') {
      const profile = exportDeclarativeProfile({
        runtimeName: harness.config.runtimeName,
        store: harness.store,
        pluginCenter: harness.pluginCenter,
        mcpManager: harness.mcpManager,
      });
      const serialized = JSON.stringify(profile, null, 2);
      if (typeof flags.out === 'string') {
        await fs.writeFile(path.resolve(flags.out), serialized, 'utf8');
        console.log(`Profile exported to ${path.resolve(flags.out)}`);
      } else {
        console.log(serialized);
      }
      return;
    }

    if (command === 'profile-import') {
      if (typeof flags.in !== 'string') {
        throw new Error('请指定 --in <profile.json>');
      }
      const raw = await fs.readFile(path.resolve(flags.in), 'utf8');
      const profile = JSON.parse(raw) as DeclarativeOAgentProfile;
      const summary = await importDeclarativeProfile({
        profile,
        store: harness.store,
        pluginCenter: harness.pluginCenter,
        toolManager: harness.toolManager,
        scheduler: harness.scheduler,
      });
      console.log(JSON.stringify({ ok: true, ...summary }, null, 2));
      return;
    }

    if (command === 'run') {
      const prompt = typeof flags.prompt === 'string' ? flags.prompt.trim() : '';
      if (!prompt) throw new Error('请通过 --prompt "..." 提供执行任务');

      const resumeId =
        typeof flags.resume === 'string'
          ? flags.resume
          : typeof flags.session === 'string'
            ? flags.session
            : undefined;

      const providerId = typeof flags.provider === 'string' ? flags.provider : undefined;
      const model = typeof flags.model === 'string' ? flags.model : undefined;
      const defaultProv = harness.store.listProviders()[0];

      let session = resumeId ? harness.store.getSession(resumeId) : undefined;
      if (resumeId && !session) {
        throw new Error(`未找到要恢复的会话: ${resumeId}`);
      }
      if (!session) {
        const workspaceDir = path.resolve(
          typeof flags.workspace === 'string' ? flags.workspace : process.cwd(),
        );
        await fs.mkdir(workspaceDir, { recursive: true });
        const now = new Date().toISOString();
        session = {
          id: newId('sess'),
          title: `[CLI] ${prompt.slice(0, 28)}`,
          providerId: providerId ?? defaultProv?.id ?? null,
          model: model ?? defaultProv?.model ?? null,
          executionNodeId: harness.config.runtimeId,
          workspaceDir,
          permissionProfile: DEFAULT_PERMISSION_PROFILE,
          status: 'idle' as const,
          planSteps: [],
          createdAt: now,
          updatedAt: now,
        };
        harness.store.saveSession(session);
      }
      const budget: Partial<RunBudget> = {};
      for (const [flag, field] of [
        ['max-steps', 'maxSteps'], ['max-tokens', 'maxTotalTokens'],
        ['max-model-requests', 'maxModelRequests'], ['max-wall-ms', 'maxWallClockMs'],
      ] as const) {
        if (flags[flag] === undefined) continue;
        const value = Number(flags[flag]);
        if (typeof flags[flag] !== 'string' || !Number.isSafeInteger(value) || value < 1) {
          throw new Error(`--${flag} must be a positive safe integer`);
        }
        budget[field] = value;
      }

      const modelClient = harness.resolveModelClientForCli(
        providerId ?? session.providerId,
        model ?? session.model,
      );
      const started = performance.now();
      const abort = new AbortController();
      const jsonMode = Boolean(flags.json);
      const jsonlMode = Boolean(flags.jsonl);

      const msg = await runRealAgentTurn({
        session,
        userContent: prompt,
        taskMode: flags.resume ? 'continue' : undefined,
        modelClient,
        kernel: harness.kernel,
        bootstrap: harness.bootstrap,
        toolManager: harness.toolManager,
        branchManager: harness.branchManager,
        scheduler: harness.scheduler,
        approvalBroker: harness.approvalBroker,
        interactionBroker: harness.interactionBroker,
        interactionEnabled: false,
        subagentEnabled: harness.pluginCenter.isEnabled('core:subagent'),
        bootstrapEnabled: harness.pluginCenter.isEnabled('core:bootstrap'),
        uiArtifactsEnabled: harness.pluginCenter.isEnabled('core:ui-artifacts'),
        globalDataDir: dataDir,
        hooks: harness.runtimeHooks,
        steeringQueue: harness.runManager.steeringQueue,
        budget,
        store: harness.store,
        signal: abort.signal,
        emit: (ev) => {
          if (ev.type === 'approval_required') {
            const { id, toolName, args } = ev.approval;
            const allow = flags['allow-all'] && evaluateToolApproval('full_auto', toolName, args).decision === 'allow';
            harness.approvalBroker.resolve(id, allow ? 'allow' : 'deny');
          }
          if (jsonlMode) {
            process.stdout.write(`${JSON.stringify(ev)}\n`);
            return;
          }
          if (!jsonMode && ev.type === 'text_delta') {
            process.stdout.write(ev.delta);
          } else if (!jsonMode && ev.type === 'tool_result') {
            process.stderr.write(`\n[tool] ${ev.tool.name}: ${ev.tool.summary ?? ev.tool.status}\n`);
          }
        },
      });

      const durationMs = Math.round(performance.now() - started);
      const runStatus = msg.run?.status ?? 'failed';
      const succeeded = runStatus === 'completed';
      process.exitCode = exitCodeForRunStatus(runStatus);

      if (jsonMode) {
        console.log(
          JSON.stringify(
            {
              ok: succeeded,
              status: runStatus,
              stopReason: msg.run?.stopReason,
              budgetExhaustionReason: msg.run?.budgetExhaustionReason,
              runId: msg.run?.id,
              sessionId: session.id,
              durationMs,
              usage: msg.usage,
              toolCalls: msg.toolCalls.length,
              verification: msg.verification,
              content: msg.content,
            },
            null,
            2,
          ),
        );
      } else if (!jsonlMode) {
        console.log(
          `\n\n--- Finished [${runStatus}] in ${durationMs}ms (${msg.toolCalls.length} tool calls) ---`,
        );
      }
      return;
    }

    throw new Error(`未知命令: ${command}`);
  } finally {
    await harness.kernel.shutdown();
    harness.store.close();
  }
}

const isEntrypoint =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename);
if (isEntrypoint) {
  main().catch((err) => {
    console.error(`[o-agent cli] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
