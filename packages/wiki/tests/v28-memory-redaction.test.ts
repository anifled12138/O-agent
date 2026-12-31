import { describe, expect, it } from 'vitest';
import { MemoryInputError, parseRecallRequest, redactMemory } from '../src/memory-input.js';

describe('redactMemory', () => {
  it.each([
    'pt_live_demo-KEY_1', 'whsec_demo-123-', 'AIza0123456789abcdefGH_-',
    'xoxb-demo-1', 'xoxa-demo', 'xoxp-demo', 'xoxr-demo', 'xoxs-demo',
    'sk-test-example', 'ghp_example', 'github_pat_example', 'AKIA0123456789ABCDEF',
    'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.demo_signature',
    '-----BEGIN RSA PRIVATE KEY-----\nexample\nmaterial\n-----END RSA PRIVATE KEY-----',
  ])('removes the entire credential in case %#', value => {
    expect(redactMemory(`before (${value}), after`)).toBe('before ([redacted]), after');
  });

  it('preserves context around multiple credentials in the same note', () => {
    expect(redactMemory('Bearer demo, [docs](https://user:pass@host/docs)\n密钥：示例 令牌=abc'))
      .toBe('Bearer [redacted], [docs](https://[redacted]@host/docs)\n密钥：[redacted] 令牌=[redacted]');
  });

  it.each(['token', 'api-key', 'api_key', 'apikey', 'password', 'passwd', 'secret'])(
    'preserves delimiters and other arguments around --%s', flag => {
      const option = '--' + flag;
      expect(redactMemory(`run ${option}=abc== ${option} xyz --verbose`))
        .toBe(`run ${option}=[redacted] ${option} [redacted] --verbose`);
      expect(redactMemory(`run ${option}="two words" ${option} 'more words'`))
        .toBe(`run ${option}="[redacted]" ${option} '[redacted]'`);
    });

  it('leaves benign Markdown, filenames, paths and technical notes intact', () => {
    const note = [
      '# Token handling',
      '[Issue 123](https://github.com/org/repo/issues/123)',
      '[API key guide](./docs/api-key.md) and `packages/wiki/src/memory-input.ts`',
      'C:\\work\\notes\\token.txt and /tmp/password-reset.log',
      'Keep the token count in the report. See test_whsec_parser.ts and AIza0123456789abcdefGH_.',
      '```sh',
      'git checkout task-123',
      'npm run typecheck',
      '```',
      '',
    ].join('\r\n');
    expect(redactMemory(note)).toBe(note);
  });
});

describe('parseRecallRequest', () => {
  it('defaults to hybrid search', () => {
    expect(parseRecallRequest({ query: 'build' })).toEqual({
      query: 'build', mode: 'search', limit: 5, hybrid: true,
    });
  });

  it.each(['user', 'workspace', 'project', 'session'])('accepts %s scope and both limit endpoints', scope => {
    for (const limit of [1, 20]) {
      const input = { query: 'build', mode: 'search', scope, limit, hybrid: false };
      expect(parseRecallRequest(input)).toMatchObject(input);
    }
  });

  it('accepts read requests at the ID count and length boundaries', () => {
    const ids = Array.from({ length: 20 }, (_, index) => String(index).padStart(200, 'a'));
    expect(parseRecallRequest({ query: '', mode: 'read', ids }).ids).toEqual(ids);
  });

  it('allows history by timestamp, IDs or query alone', () => {
    const history = { query: '', mode: 'history' };
    for (const filter of [{ asOf: '2026-01-01T00:00:00Z' }, { ids: ['abc'] }, { query: 'build' }]) {
      expect(parseRecallRequest({ ...history, ...filter })).toMatchObject(filter);
    }
  });

  it.each([
    { mode: 'write' }, { scope: 'global' }, { query: 42 }, { hybrid: 'false' },
    { limit: 0 }, { limit: 21 }, { limit: 1.5 }, { limit: '5' },
    { asOf: '2026-01-01' }, { mode: 'history', asOf: 'invalid' }, { mode: 'history', asOf: 0 },
    { mode: 'history', query: ' ' }, { mode: 'read' }, { mode: 'read', ids: [] },
    { ids: 'abc' }, { ids: ['abc', 1] }, { ids: [' '] }, { ids: ['a'.repeat(201)] },
    { ids: Array.from({ length: 21 }, (_, index) => String(index)) },
  ])('rejects invalid recall input %j', input => {
    expect(() => parseRecallRequest({ query: 'build', ...input })).toThrow(MemoryInputError);
  });
});
