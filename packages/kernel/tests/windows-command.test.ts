import { expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildWindowsShellCommand } from '../src/windows-command.js';

it.runIf(process.platform === 'win32')('round-trips UTF-8 through the agent shell without overriding explicit byte reads', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'oa-encoding-'));
  try {
    const text = '// 工坊壁纸\nconst title = "星河 🌌";\n';
    writeFileSync(join(cwd, 'source.mjs'), text);
    const { file, args } = buildWindowsShellCommand(
      '$src=Get-Content source.mjs -Raw; [IO.File]::WriteAllText("copy.mjs",$src); ' +
      '(Get-Content source.mjs -Encoding Byte -Raw).Length');
    const output = execFileSync(file, args, { cwd, windowsHide: true, encoding: 'utf8' });
    expect(Number(output.trim())).toBe(Buffer.byteLength(text));
    expect(readFileSync(join(cwd, 'copy.mjs'), 'utf8')).toBe(text);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});
import { commandRecoveryHint, createCommandOutputDecoder, decodeCommandOutput, normalizeExitCode } from '../src/windows-command.js';

it.each(['&&', '||'])('requires parser evidence for %s', operator => {
  const command = 'echo first ' + operator + ' echo second';
  const error = `The token '${operator}' is not a valid statement separator in this version.`;
  expect(commandRecoveryHint(command, error, 'win32')).toBe('PowerShell 5.1 不支持 &&/||，请改用 ; 并检查 $LASTEXITCODE');
  expect(commandRecoveryHint(command, error, 'linux')).toBeUndefined();
  expect(commandRecoveryHint(command, 'ParserError: missing brace', 'win32')).toBeUndefined();
});

it.each([
  ['grep', 'Select-String'], ['head', 'Select-Object -First'], ['tail', 'Select-Object -Last'],
  ['sed', '-replace'], ['awk', '-split'],
  ['which', 'Get-Command'], ['touch', 'New-Item -ItemType File'],
  ['wc', 'Measure-Object -Line -Word -Character'], ['export', "$env:NAME = 'VALUE'"],
])('names a native replacement for missing %s', (tool, replacement) => {
  const diagnostic = `${tool} : The term '${tool}' is not recognized as the name of a cmdlet`;
  expect(commandRecoveryHint(tool, diagnostic, 'win32')).toContain(replacement);
  expect(commandRecoveryHint(tool, `${tool} : 无法将“${tool}”项识别为 cmdlet`, 'win32')).toContain(replacement);
  expect(commandRecoveryHint(tool, diagnostic, 'linux')).toContain('PATH');
  expect(commandRecoveryHint(tool, 'no matching lines', 'win32')).toBeUndefined();
});

it.each([
  ['mkdir -p', 'mkdir', 'NewItemCommand', 'PowerShell 请用 New-Item -ItemType Directory -Force 代替 mkdir -p'],
  ...['la', 'al', 'l', 'a'].map(flag => [`ls -${flag}`, 'Get-ChildItem', 'GetChildItemCommand',
    'PowerShell 请用 Get-ChildItem -Force 代替 ls -la/-a']),
  ...['r', 'rf'].map(flag => [`cp -${flag}`, 'Copy-Item', 'CopyItemCommand',
    'PowerShell 请用 Copy-Item -Recurse -Force 代替 cp -rf']),
  ['cat -n', 'Get-Content', 'GetContentCommand', 'PowerShell 请用 Get-Content 代替 cat -n'],
])('requires a matching PowerShell parameter error for %s', (command, cmdlet, source, hint) => {
  const flag = command.split('-')[1];
  const id = `FullyQualifiedErrorId : NamedParameterNotFound,Microsoft.PowerShell.Commands.${source}`;
  const english = `${cmdlet} : A parameter cannot be found that matches parameter name '${flag}'.`;
  const chinese = `${cmdlet} : 找不到与参数名称“${flag}”匹配的参数。`;
  for (const diagnostic of [english, chinese, id, `${chinese}\r\n${id}`]) {
    expect(commandRecoveryHint(command, diagnostic, 'win32')).toBe(hint);
    expect(commandRecoveryHint(command, diagnostic, 'linux')).toBeUndefined();
  }
  expect(commandRecoveryHint(command, 'ENOENT: no such file or directory, open input.txt', 'win32')).toBeUndefined();
  expect(commandRecoveryHint(command, `${cmdlet} : Access denied`, 'win32')).toBeUndefined();
  expect(commandRecoveryHint(command, `${cmdlet} : 找不到与参数名称“other”匹配的参数。\n${id}`, 'win32')).toBeUndefined();
  expect(commandRecoveryHint(command, 'NamedParameterNotFound,Microsoft.PowerShell.Commands.SetItemCommand', 'win32')).toBeUndefined();
  expect(commandRecoveryHint(`echo ${command}`, id, 'win32')).toBeUndefined();
  expect(commandRecoveryHint(command + 'x', id, 'win32')).toBeUndefined();
});

it('distinguishes missing commands from missing input files and unrelated parameter failures', () => {
  expect(commandRecoveryHint('grep', 'grep : 无法将“grep”项识别为 cmdlet', 'win32')).toContain('Select-String');
  expect(commandRecoveryHint('rm -rf x', "Remove-Item : A parameter cannot be found that matches parameter name 'rf'.", 'win32'))
    .toContain('Remove-Item -Recurse -Force');
  expect(commandRecoveryHint('rm -rf x', 'Remove-Item : Access denied', 'win32')).toBeUndefined();
  expect(commandRecoveryHint('rm -rf x', "'rm' is not recognized as an internal or external command", 'win32'))
    .toContain('Remove-Item -Recurse -Force');
  expect(commandRecoveryHint('abc', 'config.json: not found', 'linux')).toBeUndefined();
  expect(commandRecoveryHint('abc', '/bin/sh: 1: abc: not found', 'linux')).toContain('PATH');
  expect(commandRecoveryHint('abc', 'bash: line 1: abc: command not found', 'linux')).toContain('PATH');
  expect(commandRecoveryHint('abc', 'Error: spawn abc ENOENT', 'win32')).toContain('PATH');
  expect(commandRecoveryHint('abc', 'ENOENT: no such file or directory, open input.txt', 'win32')).toBeUndefined();
});

const message = '找不到路径';
const legacy = Buffer.from('d5d2b2bbb5bdc2b7beb6', 'hex');

it('prefers strict UTF-8 and falls back to GB18030 for legacy Windows bytes', () => {
  expect(decodeCommandOutput(Buffer.from(message), 'win32')).toEqual({ text: message, encoding: 'utf-8' });
  expect(decodeCommandOutput(legacy, 'win32')).toEqual({ text: message, encoding: 'gb18030' });
});

it('keeps interleaved UTF-8 and legacy characters intact across pipe boundaries', () => {
  const stdout = createCommandOutputDecoder('win32');
  const stderr = createCommandOutputDecoder('win32');
  const utf8 = Buffer.from(message + '😀');
  let out = '', err = '';
  for (const [i, byte] of utf8.entries()) {
    out += stdout.write(Buffer.of(byte));
    if (i < legacy.length) err += stderr.write(Buffer.of(legacy[i]));
  }
  expect(out + stdout.end()).toBe(message + '😀');
  expect(err + stderr.end()).toBe(message);
});

it('interprets only unsigned Windows DWORDs as signed exit codes', () => {
  for (const code of [null, 0, 1, 2, -1]) expect(normalizeExitCode(code, 'win32')).toBe(code);
  expect(normalizeExitCode(0xffffffff, 'win32')).toBe(-1);
  expect(normalizeExitCode(0x80000000, 'win32')).toBe(-2147483648);
  expect(normalizeExitCode(0xffffffff, 'linux')).toBe(0xffffffff);
});
