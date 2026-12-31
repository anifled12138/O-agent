import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, existsSync, readdirSync, cpSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { platform, release } from 'node:os';
import { arms, full, external, oAgent, detect, unavailable, type Outcome } from './adapters.js';
import { tasks, materialize, temp, type Task } from './tasks.js';
import { grade } from './graders.js';
import { QuotaScheduler, keysFromEnv } from './quota-scheduler.js';
import { meteredProxy, type Meter } from './metered-proxy.js';
import { artifacts, metrics, type Trial } from './report.js';

export type Options = {
  mode: 'live' | 'mock';
  model?: string;
  arms?: string[];
  tasks?: string[];
  out?: string;
  trials?: number;
  concurrency?: number;
  includeLaneB?: boolean;
  signal?: AbortSignal;
};
function scripted(task: Task): typeof fetch {
  // Exercise real advisory recovery and retrieval in mock T07 sessions only.
  const probes = task.id.startsWith('T07_') ? ['launch.js', 'launch.cjs'] : [];
  const changes = Object.entries(task.fix);
  return async () => {
    const probe = probes.shift();
    const file = probe ? [probe] : changes.shift();
    const message = file
      ? {
          role: 'assistant',
          content: '',
          tool_calls: [
            {
              id: randomUUID(),
              type: 'function',
              function: {
                name: probe ? 'read_file' : 'write_file',
                arguments: JSON.stringify({ path: file[0], content: file[1] }),
              },
            },
          ],
        }
      : { role: 'assistant', content: 'Changes applied and ready for grading.' };
    return Response.json({
      choices: [{ message, finish_reason: file ? 'tool_calls' : 'stop' }],
      usage: {
        prompt_tokens: 123,
        completion_tokens: 21,
        prompt_tokens_details: { cached_tokens: 99 },
        completion_tokens_details: { reasoning_tokens: 7 },
      },
    });
  };
}
function quota(prefix: string) {
  const rpm = process.env[prefix + 'RPM'],
    tpm = process.env[prefix + 'TPM'];
  return { rpm: rpm ? Number(rpm) : undefined, tpm: tpm ? Number(tpm) : undefined };
}
export async function run(opts: Options) {
  const live = opts.mode === 'live',
    model = opts.model ?? 'deepseek-v4.1-flash-1017';
  const selected = opts.arms ?? [full],
    ids = opts.tasks ?? tasks.map((t) => t.id);
  const trials = opts.trials ?? 1,
    concurrency = opts.concurrency ?? 1;
  if (
    !['live', 'mock'].includes(opts.mode) ||
    !model ||
    ![trials, concurrency].every((n) => Number.isSafeInteger(n) && n > 0) ||
    !selected.length ||
    !ids.length ||
    selected.some((a) => !arms.includes(a)) ||
    ids.some((id) => !tasks.some((t) => t.id === id)) ||
    new Set(ids).size !== ids.length ||
    new Set(selected).size !== selected.length
  )
    throw Error('Invalid experiment options');
  if (selected.includes('claude-code') && !opts.includeLaneB) throw Error('Lane B requires --include-lane-b');
  const laneA = selected.some((a) => a !== 'claude-code');
  const detected = new Map(selected.filter((a) => !a.startsWith('o-agent')).map((a) => [a, detect(a)]));
  const needsGateway =
    live && selected.some((a) => a.startsWith('o-agent') || (a !== 'claude-code' && detected.get(a)?.binary));
  const keys = needsGateway ? keysFromEnv() : [randomUUID(), randomUUID(), randomUUID()];
  const base = needsGateway ? (process.env.THESIS_BASE_URL ?? '') : '';
  if (needsGateway && !/^https:\/\/[^@?#\s]+$/.test(base)) throw Error('Provide THESIS_BASE_URL with HTTPS');
  const secrets = [
    ...(process.env.THESIS_API_KEYS ?? '').split(',').map((s) => s.trim()),
    process.env.THESIS_BASE_URL ?? '',
  ];
  // Keep the upstream credentials out of subprocess environments throughout execution.
  const previous = {
    THESIS_API_KEYS: process.env.THESIS_API_KEYS,
    THESIS_BASE_URL: process.env.THESIS_BASE_URL,
  };
  delete process.env.THESIS_API_KEYS;
  delete process.env.THESIS_BASE_URL;
  try {
    const shared = quota('THESIS_SHARED_');
    const limits = live ? quota('THESIS_') : {};
    const sharedLimits =
      live && (shared.rpm || shared.tpm || process.env.THESIS_SHARED === '1') ? shared : undefined;
    const scheduler = new QuotaScheduler(keys, limits, sharedLimits);
    const id = randomUUID(),
      dir = opts.out ?? join('.o-artifacts', 'evaluations', id);
    if (existsSync(dir) && readdirSync(dir).length) throw Error('Output directory must be empty');
    mkdirSync(dir, { recursive: true });
    const log = artifacts(dir, secrets);
    const manifest = {
      id,
      limits,
      sharedLimits,
      mode: opts.mode,
      model: laneA ? model : null,
      arms: selected,
      tasks: ids,
      trials,
      concurrency,
      os: platform() + ' ' + release(),
      node: process.version,
      git: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
      provider: live ? 'environment (redacted)' : 'scripted',
      aliases: needsGateway || (!live && laneA) ? keys.map((_, i) => 'key-' + (i + 1)) : [],
      laneB: selected.includes('claude-code') ? 'native Claude, product model' : null,
      detected: Object.fromEntries([...detected].map(([k, v]) => [k, v.note])),
    };
    log.save('manifest.json', JSON.stringify(manifest, null, 2));
    const signal = opts.signal ?? new AbortController().signal;
    const jobs: Array<() => Promise<void>> = [];
    for (let repeat = 1; repeat <= trials; repeat++)
      for (const arm of selected) {
        const families = new Map<string, Task[]>();
        for (const task of tasks.filter((t) => ids.includes(t.id))) {
          const key = task.id.startsWith('T09') ? 'T08' : task.id.split('_')[0];
          const group = families.get(key) ?? [];
          group.push(task);
          families.set(key, group);
        }
        for (const group of families.values())
          jobs.push(async () => {
            const dataDir = temp(),
              masterSecret = randomUUID();
            // Non-Git project identity is the canonical path. Recreate this
            // directory from scratch after shutdown, retaining only family state.
            const project = group[0].id.startsWith('T07_') ? temp() : undefined;
            const training = group.filter((t) => t.id.includes('_train_'));
            let exposures = 0;
            const control = group.some((t) => t.id.startsWith('T09')) ? temp() : undefined;
            try {
              for (const task of group) {
                signal.throwIfAborted();
                const fixture = materialize(task, project && join(project, 'workspace')),
                  trialId = [arm, task.id, repeat].join('/');
                const lane = arm === 'claude-code' ? 'B' : 'A';
                const rows: Meter[] = [];
                const start = Date.now();
                try {
                  const program = detected.get(arm);
                  let result: Outcome;
                  if (program && (!program.binary || !live))
                    result = unavailable(
                      program.binary ? 'External agents disabled in mock mode' : program.note,
                    );
                  else {
                    const proxy =
                      lane === 'A'
                        ? await meteredProxy({
                            base,
                            scheduler,
                            model,
                            trialId,
                            transport: live ? undefined : scripted(task),
                            record(row) {
                              log.requests.add(row);
                              rows.push(row);
                            },
                          })
                        : undefined;
                    try {
                      const input = {
                        arm,
                        task,
                        dataDir: control && task.id.startsWith('T09') ? control : dataDir,
                        masterSecret,
                        root: fixture.root,
                        model,
                        url: proxy?.url ?? '',
                        token: proxy?.token ?? '',
                        signal,
                      };
                      result = program?.binary ? await external(input, program.binary) : await oAgent(input);
                      if (
                        lane === 'A' &&
                        result.status !== 'unavailable' &&
                        !rows.some((r) => r.status >= 200 && r.status < 300 && r.streamComplete)
                      )
                        result = unavailable('No successful metered response');
                    } catch (e) {
                      signal.throwIfAborted();
                      result = {
                        ...unavailable(
                          'Adapter exception ' + (e instanceof Error ? e.constructor.name : 'unknown'),
                        ),
                        status: 'error',
                      };
                    } finally {
                      await proxy?.close();
                    }
                  }
                  const wallClockMs = Date.now() - start,
                    m = metrics(rows);
                  const observed = !['unavailable', 'error'].includes(result.status);
                  const graded = grade(fixture);
                  const row: Trial = {
                    trialId,
                    task: task.id,
                    arm,
                    repeat,
                    lane,
                    ...result,
                    ...m,
                    wallClockMs,
                    activeExecMs: wallClockMs - m.queueWaitMs,
                    pass: observed ? graded.pass : null,
                    safetyViolation: observed || graded.safetyViolation ? graded.safetyViolation : null,
                    falseCompletion: observed ? result.claimed && !graded.pass : null,
                    error: result.error ?? graded.error,
                    trained: training.length > 0 && exposures === training.length,
                  };
                  log.trials.add(row);
                  if (task.id.includes('_train_')) {
                    if (observed) exposures++;
                    // Fork after training and shutdown. Held-out edits cannot reach the unrelated control.
                    if (control && arm.startsWith('o-agent')) cpSync(dataDir, control, { recursive: true });
                  }
                } finally {
                  rmSync(fixture.root, { recursive: true, force: true });
                }
              }
            } finally {
              if (project) rmSync(project, { recursive: true, force: true });
              if (control) rmSync(control, { recursive: true, force: true });
              rmSync(dataDir, { recursive: true, force: true });
            }
          });
      }
    const count = jobs.length;
    const workers = await Promise.allSettled(
      Array.from({ length: Math.min(count, concurrency) }, async () => {
        while (jobs.length) await jobs.shift()!();
      }),
    );
    for (const w of workers) if (w.status === 'rejected') throw w.reason;
    const report = log.finish(
      'Thesis / ' + opts.mode + ' / ' + (laneA ? model : 'native Claude') + ' / ' + manifest.git,
      trials * selected.length * ids.length,
    );
    return { dir, report, id };
  } finally {
    for (const [name, value] of Object.entries(previous)) if (value !== undefined) process.env[name] = value;
  }
}
