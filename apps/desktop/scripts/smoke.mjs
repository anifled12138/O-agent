import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';

const tmp = mkdtempSync(path.join(os.tmpdir(), 'o-agent-smoke-'));
try {
  const installed = process.argv[2];
  if (!installed) {
    const zip = path.resolve(import.meta.dirname, '../../../release/desktop/O-Agent-Windows-x64.zip');
    execFileSync('tar.exe', ['-xf', zip, '-C', tmp]);
  }
  const profile = path.join(tmp, 'profile');
  const env = { ...process.env, O_AGENT_SMOKE: '1' };
  delete env.ELECTRON_RUN_AS_NODE;
  execFileSync(installed || path.join(tmp, 'O-Agent.exe'), ['--user-data-dir=' + profile, '--silent'], {
    env,
    cwd: tmp,
    timeout: 60000,
    stdio: 'inherit',
    windowsHide: true,
  });
  assert(existsSync(path.join(profile, 'data/harness.db')), 'No database created by the bundled backend');
  assert(existsSync(path.join(profile, 'smoke.passed')), 'Renderer did not verify the backend');
  console.log('Packaged UI, auth, database and health verified');
} finally {
  rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
}
