import { parseArgs } from 'node:util';
import { run } from './runner.js';
const controller = new AbortController();
process.once('SIGINT', () => controller.abort());
try {
  const { values: v } = parseArgs({
    options: {
      mode: { type: 'string', default: 'mock' },
      model: { type: 'string' },
      tasks: { type: 'string' },
      arms: { type: 'string' },
      trials: { type: 'string' },
      concurrency: { type: 'string' },
      out: { type: 'string' },
      'include-lane-b': { type: 'boolean' },
    },
  });
  if (v.mode !== 'live' && v.mode !== 'mock') throw Error('Invalid mode');
  const result = await run({
    mode: v.mode,
    model: v.model,
    arms: v.arms?.split(','),
    tasks: v.tasks?.split(','),
    out: v.out,
    trials: Number(v.trials ?? 1),
    concurrency: Number(v.concurrency ?? 1),
    includeLaneB: v['include-lane-b'],
    signal: controller.signal,
  });
  console.log(
    'Verified experiment',
    result.id,
    result.report.matrix.length,
    'cells, missing',
    result.report.missing.length,
  );
  if (result.report.missing.length) process.exitCode = 1;
} catch (e) {
  console.error(
    controller.signal.aborted
      ? 'Interrupted'
      : 'Experiment failed. Check options, output directory, provider configuration and adapter availability.',
  );
  process.exitCode = 1;
}
