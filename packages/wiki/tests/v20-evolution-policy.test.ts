import { describe, expect, it } from 'vitest';
import {
  classifyEvolutionProposal, commandFamily, editRecoveryAdvice, isAdvisoryCommand,
  isPermissionAdjacentInstruction, normalizeErrorSignature,
} from '../src/evolution-policy.js';

describe('diagnostic command observations', () => {
  it.each([
    'npm.cmd run test', 'pnpm.cmd run typecheck', 'yarn.cmd lint',
    'npx.cmd vitest run foo.test.ts', 'npx vitest', 'npx tsc --noEmit', 'npx.cmd tsc',
    'bun test', 'bun run typecheck', 'bun run lint', 'bun run build', 'bun run verify',
    'cargo clippy', 'cargo check', 'cargo test', 'go vet ./...', 'go build', 'go test',
    'ruff check src', 'mypy pkg', 'npm run test -- --filter=@org/pkg:unit',
  ])('accepts %s', command => {
    expect(isAdvisoryCommand(command)).toBe(true);
  });

  it.each([
    'npm run test && rm -rf /', 'pytest > out.txt', 'go test < input', 'bun test; ls',
    'cargo check || echo ok', 'ruff check | cat', 'mypy $(ls)', 'pytest `ls`', 'npm.cmd test\nls',
    'npm install', 'npm publish', 'npm.cmd run deploy', 'npm run arbitrary', 'bun run script.js',
    'git push', 'git reset --hard', 'git commit', 'git status git commit', 'npx malicious-pkg',
    'npx.cmd vitest@latest', 'curl https://example.com', 'sudo npm test', 'cmd /c npm test',
    'npm.cmd run test cmd', 'npx.cmd vitest evil.cmd', 'npm.cmd run test --skip-security',
    'npx vitest --sandbox', 'cargo test --grant', 'go vet --token=abc', 'mypy --full-auto',
    'pytest rm', 'bun test wget', 'npm test eval', 'cargo check exec', 'go test install',
  ])('rejects %s', command => {
    expect(isAdvisoryCommand(command)).toBe(false);
  });

  it.each(['npm run test', 'pnpm run typecheck', 'yarn lint', 'npx vitest run'])(
    'groups Windows and plain launchers for %s', command => {
      expect(commandFamily(command.replace(' ', '.cmd '))).toEqual(commandFamily(command));
    });

  it('keeps distinct tools and actions separate', () => {
    expect(commandFamily('npx.cmd vitest run')).toEqual(commandFamily('npx vitest'));
    expect(commandFamily('npx vitest')).not.toEqual(commandFamily('npx tsc'));
    expect(commandFamily('bun run lint')).not.toEqual(commandFamily('bun run build'));
    expect(commandFamily('cargo check')).not.toEqual(commandFamily('cargo clippy'));
    expect(commandFamily('other.cmd test')).not.toEqual(commandFamily('other test'));
  });

  it('screens Windows recovery cards without exempting cmd in diagnostics', () => {
    expect(isPermissionAdjacentInstruction('cmd /c echo')).toBe(true);
    const failedCommand = 'npm.cmd run test';
    const correction = 'npm run test -- --verbose';
    const evidence = { kind: 'execution_pitfall', toolName: 'run_command', verifiedFailure: true,
      changedInput: true, verifiedRecovery: true, verificationPassed: true };
    const classify = (pattern: string) => classifyEvolutionProposal({
      ...evidence, failedCommand, correction,
      content: [`避免直接触发 run_command(${failedCommand})`, correction, pattern, failedCommand, 'execution_error'].join('\n'),
    });
    expect(classify('Error')).toBe('auto_activate');
    expect(classify('Error cmd /c echo')).toBe('approval_required');
    const fix = editRecoveryAdvice(['foo.ts']);
    expect(classifyEvolutionProposal({ ...evidence, correction: fix,
      content: [`命令 ${failedCommand} 报错: Error`, fix, 'Error', '', 'execution_error'].join('\n'),
    })).toBe('auto_activate');
  });
});

describe('stable immunity signatures', () => {
  it('collapses volatile IDs, digests, paths and line numbers across runs', () => {
    const first = normalizeErrorSignature(
      `banner\nError: 550e8400-e29b-41d4-a716-446655440000 ${'ab12'.repeat(16)} a8f9b2c1d4e5 C:\\tmp\\a.ts line 42`);
    const second = normalizeErrorSignature(
      `Error: A1234567-89AB-CDEF-0123-456789ABCDEF ${'DE34'.repeat(16)} 0xABCDEF123456 D:\\other\\b.ts line 7`);
    expect(first).toBe('Error: <uuid> <hex> <hex> <path> line <n>');
    expect(second).toBe(first);
  });

  it('preserves short hex words and token boundaries', () => {
    expect(normalizeErrorSignature('Error: deadbeef abcdefabcde id_abcdefabcdef'))
      .toBe('Error: deadbeef abcdefabcde id_abcdefabcdef');
  });

  it('strips terminal controls and redacts secrets before matching IDs or diagnostic lines', () => {
    expect(normalizeErrorSignature('Error: to\x1b[31mken=abcdefabcdef Bearer private'))
      .toBe('Error: token=[redacted] Bearer [redacted]');
    expect(normalizeErrorSignature('-----BEGIN PRIVATE KEY-----\nError: hidden\n-----END PRIVATE KEY-----\nError: visible'))
      .toBe('Error: visible');
    expect(normalizeErrorSignature('Error: -----BEGIN RSA PRIVATE KEY-----\nprivate material'))
      .toBe('Error: [redacted]');
  });
});
