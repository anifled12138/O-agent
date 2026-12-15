#!/usr/bin/env node
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { newId } from '@harness/protocol';
import { loadOrCreateMasterSecret } from '@harness/provider';
import { HarnessServerApp } from './app.js';
import { runRealAgentTurn } from './agent-runner.js';
import { exportDeclarativeProfile, importDeclarativeProfile, type DeclarativeOAgentProfile } from './profile.js';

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

async function main() {
  const { command, flags } = parseArgs(process.argv.slice(2));
  const dataDir = path.resolve(
    String(flags['data-dir'] || process.env.HARNESS_DATA_DIR || path.join(process.cwd(), 'data-v2')),
  );

  if (command === 'help' || command === '--help') {
    console.log(`O-Agent Headless CLI (V2)
Usage:
  o-agent run --prompt "<task>" [--workspace <dir>] [--provider <id>] [--model <name>] [--json] [--data-dir <dir>]
  o-agent events [--verify] [--limit 50] [--data-dir <dir>]
  o-agent profile-export --out <file.json> [--data-dir <dir>]
  o-agent profile-import --in <file.json> [--data-dir <dir>]`);
    return;
  }

  const { masterSecret, fallbackSecrets } = loadOrCreateMasterSecret(
    dataDir,
    process.env.HARNESS_MASTER_SECRET,
  );
  const harness = new HarnessServerApp({
    dataDir,
    runtimeId: 'cli_headless',
    runtimeName: 'O-Agent CLI',
    runtimeKind: 'local',
    masterSecret,
    fallbackMasterSecrets: fallbackSecrets,
  });
  await harness.init();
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
      const workspaceDir = path.resolve(typeof flags.workspace === 'string' ? flags.workspace : process.cwd());
      await fs.mkdir(workspaceDir, { recursive: true });

      const providerId = typeof flags.provider === 'string' ? flags.provider : undefined;
      const model = typeof flags.model === 'string' ? flags.model : undefined;
      const defaultProv = harness.store.listProviders()[0];
      const now = new Date().toISOString();
      const session = {
        id: newId('sess'),
        title: `[CLI] ${prompt.slice(0, 28)}`,
        providerId: providerId ?? defaultProv?.id ?? null,
        model: model ?? defaultProv?.model ?? null,
        executionNodeId: harness.config.runtimeId,
        workspaceDir,
        permissionProfile: 'workspace_auto' as const,
        status: 'idle' as const,
        planSteps: [],
        createdAt: now,
        updatedAt: now,
      };
      harness.store.saveSession(session);

      const modelClient = harness.resolveModelClientForCli(session.providerId, session.model);
      const started = performance.now();
      const abort = new AbortController();
      const jsonMode = Boolean(flags.json);

      const msg = await runRealAgentTurn({
        session,
        userContent: prompt,
        modelClient,
        kernel: harness.kernel,
        bootstrap: harness.bootstrap,
        toolManager: harness.toolManager,
        scheduler: harness.scheduler,
        approvalBroker: harness.approvalBroker,
        interactionBroker: harness.interactionBroker,
        interactionEnabled: false,
        subagentEnabled: harness.pluginCenter.isEnabled('core:subagent'),
        bootstrapEnabled: harness.pluginCenter.isEnabled('core:bootstrap'),
        uiArtifactsEnabled: harness.pluginCenter.isEnabled('core:ui-artifacts'),
        globalDataDir: dataDir,
        store: harness.store,
        signal: abort.signal,
        emit: (ev) => {
          if (ev.type === 'approval_required') {
            // Auto-deny dangerous commands in unattended headless mode unless --allow-all is set
            harness.approvalBroker.resolve(ev.approval.id, flags['allow-all'] ? 'allow' : 'deny');
          } else if (!jsonMode && ev.type === 'text_delta') {
            process.stdout.write(ev.delta);
          } else if (!jsonMode && ev.type === 'tool_result') {
            process.stderr.write(`\n[tool] ${ev.tool.name}: ${ev.tool.summary ?? ev.tool.status}\n`);
          }
        },
      });

      const durationMs = Math.round(performance.now() - started);
      if (jsonMode) {
        console.log(
          JSON.stringify(
            {
              ok: true,
              sessionId: session.id,
              durationMs,
              usage: msg.usage,
              toolCalls: msg.toolCalls.length,
              content: msg.content,
            },
            null,
            2,
          ),
        );
      } else {
        console.log(`\n\n--- Done in ${durationMs}ms (${msg.toolCalls.length} tool calls) ---`);
      }
      return;
    }

    throw new Error(`未知命令: ${command}`);
  } finally {
    await harness.kernel.shutdown();
    harness.store.close();
  }
}

main().catch((err) => {
  console.error(`[o-agent cli] ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
