import { omemoryBenchSuite, reportDir, saveReport, v3RegressionSuite } from '@harness/eval';
import { runOMemoryBench } from '../eval/omemory-bench-runner.js';
import { runV3Regression } from '../eval/v3-regression-runner.js';
import { display, type Args } from './args.js';

export async function evaluate(dataDir: string, args: Args) {
  const suite = args.flags.suite ?? v3RegressionSuite.id;
  if (suite !== v3RegressionSuite.id && suite !== omemoryBenchSuite.id) throw Error('Unknown suite ' + suite);
  const report = suite === v3RegressionSuite.id ? await runV3Regression() : await runOMemoryBench();
  const dir = await saveReport(reportDir(dataDir), report);
  display(args, report, [
    report.suiteId + '  ' + report.passedCases + '/' + report.totalCases + ' passed',
    ...report.cases.filter(c => !c.passed).map(c => '[failed] ' + c.caseId + ' ' + c.failureReason),
    'Report ' + dir,
  ]);
  return report.passRate === 1 ? 0 : 1;
}
