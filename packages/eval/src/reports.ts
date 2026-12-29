import { readFile, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { EvalSuiteSummary } from '@harness/protocol';
import {
  goldenSuite, listReports as listGoldenReports, saveReport as publishReport, summarize, type Report,
} from './golden.js';
import { omemoryBenchSuite } from './omemory-bench.js';
import { v3RegressionSuite } from './v3-regression.js';

const offlineSuites = [omemoryBenchSuite, v3RegressionSuite];

async function readOfflineReport(dir: string, suite: EvalSuiteSummary, expected?: Report): Promise<Report> {
  const saved: Report = JSON.parse(await readFile(path.join(dir, 'report.json'), 'utf8'));
  if (saved.runId !== path.basename(dir) || saved.suiteId !== suite.id ||
      !Array.isArray(saved.cases) || saved.cases.length !== suite.caseCount)
    throw Error('Invalid offline evaluation report ' + path.basename(dir));
  const { runId, suiteId, mode, modelId, createdAt, cases } = saved;
  const report = { ...summarize(mode, modelId, cases), runId, suiteId, createdAt };
  // Compare the wire representation, where optional undefined fields are absent.
  if (!isDeepStrictEqual(saved, JSON.parse(JSON.stringify(report))) ||
      (expected && !isDeepStrictEqual(saved, JSON.parse(JSON.stringify(expected)))))
    throw Error((suite === omemoryBenchSuite ? 'Memory' : 'V3') + ' report verification failed ' + runId);
  return report;
}

export async function saveReport(root: string, report: Report) {
  if (report.suiteId === goldenSuite.id) return publishReport(root, report);
  const suite = offlineSuites.find(s => s.id === report.suiteId);
  if (!suite) throw Error('Unsupported evaluation suite ' + report.suiteId);
  const dir = await publishReport(path.join(root, suite.id), report);
  try {
    await readOfflineReport(dir, suite, report);
    return dir;
  } catch (error) {
    // Only roll back our own successful rename, never a pre-existing run.
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
    throw error;
  }
}

export async function listReports(root: string): Promise<Report[]> {
  const reports = await listGoldenReports(root);
  for (const suite of offlineSuites) {
    const dir = path.join(root, suite.id);
    const entries = await readdir(dir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    for (const entry of entries) {
      if (entry.isDirectory() && /^[a-f0-9-]{36}$/.test(entry.name))
        reports.push(await readOfflineReport(path.join(dir, entry.name), suite));
    }
  }
  return reports.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}
