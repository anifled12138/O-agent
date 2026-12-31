import { expect, it } from 'vitest';
import { createCommandOutputDecoder, decodeCommandOutput, normalizeExitCode } from '../src/windows-command.js';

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
