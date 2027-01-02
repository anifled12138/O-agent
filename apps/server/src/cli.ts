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
import {
  discoverLiveEndpoint,
  dispatchLiveCommand,
  checkReleaseManifest,
  LIVE_ONLY_COMMANDS,
  LiveDesktopClient,
} from './cli/attach.js';

export { exitCodeForRunStatus } from './cli/run.js';

const help = [
  'O-Agent terminal, live-attach Desktop/Cloud control & headless CLI',
  '  Auto-attaches to running O-Agent Desktop (via desktop-endpoint.json) or --url <url> [--token <tok>];',
  '  pass --standalone to force isolated local headless mode.',
  '',
  '  o-agent update [--check-only] [--json]',
  '  o-agent status [--session <id>] [--json]',
  '  o-agent sessions [list|show <id>|new|delete <id>] [--json]',
  '  o-agent run [--prompt "<task>"] [--session <id>|--resume <id>] [--json|--jsonl] [--allow-all]',
  '  o-agent resume <sessionId> [--prompt "<task>"] [--json|--jsonl] [--allow-all]',
  '  o-agent steer <sessionId> --prompt "<text>" [--mode steer|follow_up] [--json]',
  '  o-agent stop <sessionId> [--json]',
  '  o-agent compact <sessionId> [--focus "<text>"] [--json]',
  '  o-agent slash <sessionId> <compact|status|diff|new> [--json]',
  '  o-agent ext [list|status <id>|fork-dev <id>|scaffold <id> --name "<n>"|set <id> --enable/--disable/--dev-on/--dev-off/--trust/--untrust|publish <id>|delete-dev <id>] [--json]',
  '  o-agent tools [list] [--json]',
  '  o-agent appearance [get|set --body \'{...}\'] [--json]',
  '  o-agent settings [get] [--json]',
  '  o-agent api <GET|POST|PUT|PATCH|DELETE> <path> [--body \'{...}\']',
  '  o-agent chat [--session <id>|--resume <id>]',
  '  o-agent doctor [--reconcile] [--prune-cas-temps [--min-age-ms <ms>]] [--json]',
  '  o-agent eval [--suite v3-regression|omemory-bench] [--json]',
  '  o-agent plugins [list|import <bundle.json>|rollback <id> <ver>|uninstall <id>] [--json]',
  '  o-agent mcp list [--json]',
  '  o-agent memory [list|search <query>] [--json]',
  '  o-agent events [--verify] [--limit 20]',
  '  o-agent runs --session <id> [--limit 20]',
  '  o-agent profile-export [--out <file.json>]',
  '  o-agent profile-import --in <file.json>',
  'All commands accept --data-dir <dir>, --url <url>, --token <tok>, or --standalone.',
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
      const profile = exportDeclarativeProfile({ runtimeName: app.config.runtimeName, store, pluginCenter, mcpManager, toolManager });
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
      const current = exportDeclarativeProfile({ runtimeName: app.config.runtimeName, store, pluginCenter, mcpManager, toolManager });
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

  // Auto-attach to a running Desktop or Cloud O-Agent daemon when available (unless --standalone)
  const liveEndpoint = await discoverLiveEndpoint(args);
  if (liveEndpoint) {
    const client = new LiveDesktopClient(liveEndpoint);
    const liveExit = await dispatchLiveCommand(client, args);
    if (liveExit !== null) return liveExit;
  } else if (command === 'update') {
    return checkReleaseManifest(args);
  } else if (LIVE_ONLY_COMMANDS.has(command)) {
    throw Error(
      `Command "${command}" requires a running O-Agent Desktop or --url <http://host:port> endpoint (no active desktop-endpoint.json found).`,
    );
  }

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
