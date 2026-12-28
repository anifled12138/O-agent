import { runHeadless } from './headless.js';

const { dir, report } = await runHeadless(process.argv[2] ?? '.cache/headless');
console.log(dir, report.summary);
if (report.trials.some(t => !t.succeeded)) process.exitCode = 1;
