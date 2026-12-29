#!/usr/bin/env node
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { loadOrCreateMasterSecret } from '@harness/provider';
import { exportDeclarativeProfile, importDeclarativeProfile, type DeclarativeOAgentProfile } from './profile.js';
import { errorMessage, parseCli, positive, writeJson, type Args } from './cli/args.js';
import { CliApp, run } from './cli/run.js';
import { chat } from './cli/chat.js';
import { doctor } from './cli/doctor.js';
import { evaluate } from './cli/eval.js';
import { ecosystem } from './cli/ecosystem.js';

export { exitCodeForRunStatus } from './cli/run.js';

const help = [
  'O-Agent terminal and headless CLI',
  '  o-agent run [--prompt "<task>"] [--session <id>|--resume <id>] [--json|--jsonl] [--allow-all]',
  '  o-agent resume <sessionId> [--prompt "<task>"] [--json|--jsonl] [--allow-all]',
  '  o-agent chat [--session <id>|--resume <id>]',
  '    --workspace <dir> --provider <id> --model <name> --effort <level>',
  '    --max-steps <n> --max-tokens <n> --max-model-requests <n> --max-wall-ms <n>',
  '    Pipe a task or additional context on stdin. A pipe idle for 10s fails without dispatch.',
  '    --allow-all applies full_auto policy to headless approvals. Remaining asks are denied.',
  '    JSONL streams runtime events ending in done with runStatus. Chat accepts /status /compact /exit /quit.',
  '    Run exit codes are 0 completed, 2 budget exhausted, 3 awaiting input, 1 otherwise.',
  '  o-agent doctor [--json]',
  '  o-agent eval [--suite v3-regression|omemory-bench] [--json]',
  '  o-agent plugins list [--json]',
  '  o-agent plugins import <bundle.json> [--approve] [--json]',
  '  o-agent plugins rollback <pluginId> <version> [--json]',
  '  o-agent plugins uninstall <pluginId> [--json]',
  '  o-agent mcp list [--json]',
  '  o-agent memory list [--scope user|project|workspace|session] [--json]',
  '  o-agent memory search <query> [--limit 10] [--json] (all card states and scopes)',
  '  o-agent events [--verify] [--limit 20]',
  '  o-agent runs --session <id> [--limit 20]',
  '  o-agent profile-export [--out <file.json>]',
  '  o-agent profile-import --in <file.json>',
  'All commands accept --data-dir <dir> or HARNESS_DATA_DIR.',
].join('\n');

async function dispatch(app: CliApp, args: Args) {
  const { command, flags } = args;
  const { store, pluginCenter, mcpManager, toolManager, scheduler } = app;
  switch (command) {
    case 'resume':
      if (!flags.prompt && process.stdin.isTTY && !args.json && !args.jsonl) return chat(app, args);
      return run(app, args);
    case 'run': return run(app, args);
    case 'chat': return chat(app, args);
    case 'plugins':
    case 'mcp':
    case 'memory': return ecosystem(app, args);
    case 'events': {
      const chain = store.verifyEventChain();
      const events = store.listEvents({ limit: positive(flags.limit ?? '20', 'limit') });
      writeJson({ chain, stats: store.getUsageStats(), recentCount: events.length, events });
      return flags.verify && !chain.valid ? 1 : 0;
    }
    case 'runs': {
      const sessionId = flags.session;
      if (!sessionId) throw Error('Expected --session <id>');
      const runs = store.runtime.listRunsBySession(sessionId, positive(flags.limit ?? '20', 'limit'));
      writeJson({ sessionId, runs, artifacts: store.runtime.listArtifactsBySession(sessionId) });
      return 0;
    }
    case 'profile-export': {
      const profile = exportDeclarativeProfile({ runtimeName: app.config.runtimeName, store, pluginCenter, mcpManager });
      if (flags.out) {
        const file = path.resolve(flags.out);
        const body = JSON.stringify(profile, null, 2);
        await writeFile(file, body);
        if (await readFile(file, 'utf8') !== body) throw Error('Profile readback failed');
        console.log('Profile exported to ' + file);
      } else writeJson(profile);
      return 0;
    }
    case 'profile-import': {
      if (!flags.in) throw Error('Expected --in <profile.json>');
      const profile: DeclarativeOAgentProfile = JSON.parse(await readFile(flags.in, 'utf8'));
      const summary = await importDeclarativeProfile({ profile, store, pluginCenter, toolManager, scheduler });
      const current = exportDeclarativeProfile({ runtimeName: app.config.runtimeName, store, pluginCenter, mcpManager });
      const ok = Object.entries(profile.plugins?.enabledMap ?? {}).every(([id, enabled]) =>
        current.plugins.enabledMap[id] === enabled) &&
        (profile.customTools ?? []).every(t => current.customTools.some(c => c.name === t.name)) &&
        (profile.notes ?? []).every(n => current.notes.some(c => c.title === n.title)) &&
        (profile.automations ?? []).every(j => current.automations.some(c => c.name === j.name));
      writeJson({ ok, ...summary });
      return ok ? 0 : 1;
    }
    default: throw Error('Unknown command ' + command);
  }
}

async function main() {
  const args = parseCli(process.argv.slice(2));
  const { command, flags } = args;
  if (command === 'help') {
    console.log(help);
    return 0;
  }
  if (args.jsonl && command !== 'run' && command !== 'resume') throw Error('--jsonl requires run or resume');
  const dataDir = path.resolve(flags['data-dir'] || process.env.HARNESS_DATA_DIR || 'data-v2');
  if (command === 'doctor') return doctor(dataDir, args);
  if (command === 'eval') return evaluate(dataDir, args);

  const { masterSecret, fallbackSecrets } = loadOrCreateMasterSecret(dataDir, process.env.HARNESS_MASTER_SECRET);
  const app = new CliApp({
    dataDir, runtimeId: 'cli_headless_' + process.pid, runtimeName: 'O-Agent CLI',
    runtimeKind: 'local', masterSecret, fallbackMasterSecrets: fallbackSecrets,
  });
  try {
    // Inventory commands must never recover runs or start schedulers.
    const readOnly = !['run', 'resume', 'chat', 'profile-import'].includes(command);
    await app.init({ readOnly, resumeInbox: false });
    app.scheduler.stop();
    app.cloudLink.stop();
    return await dispatch(app, args);
  } finally {
    await app.shutdown();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  main().then(code => { process.exitCode = code; }, err => {
    const error = errorMessage(err);
    const jsonl = process.argv.includes('--jsonl');
    if (jsonl || process.argv.includes('--json')) writeJson({ type: 'error', ok: false, status: 'failed', error }, jsonl);
    else console.error('[o-agent cli] ' + error);
    process.exitCode = 1;
  });
}
