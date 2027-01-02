import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { evaluateToolApproval } from '../src/approval.js';

it('protects the live ledger even through a saved script in full auto', () => {
  const workspaceDir = mkdtempSync(join(tmpdir(), 'ledger-'));
  const vaultDir = join(workspaceDir, 'fake vault');
  const check = () => evaluateToolApproval('full_auto', 'run_command',
    { command: 'node "local script.mjs"' }, undefined,
    { workspaceDir, vaultDir, protectVaultFiles: false, effect: 'irreversible' }).decision;
  const script = join(workspaceDir, 'local script.mjs');
  try {
    writeFileSync(script, 'console.log("update unrelated project")');
    expect(check()).toBe('allow');
    writeFileSync(script, JSON.stringify(join(vaultDir, 'harness.db')) + ' // SELECT');
    expect(check()).toBe('ask');
    writeFileSync(script, JSON.stringify(join(vaultDir, 'harness.db')) + ' // UPDATE app_settings');
    expect(check()).toBe('deny');
  } finally {
    rmSync(workspaceDir, { recursive: true, force: true });
  }
});
