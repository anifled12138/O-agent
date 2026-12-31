import { describe, expect, it } from 'vitest';
import { literalTerms, memoryQueryTerms, memoryRelevance, tokenizeForFts } from '../src/fts.js';

describe('wiki FTS width normalization', () => {
  it('matches a full-width query against an ASCII note', () => {
    const query = memoryQueryTerms('检查 ＡＰＩ 端口 ８７８７');
    expect(query).toEqual(['检查', 'api', '端口', '8787']);
    expect(memoryRelevance(query, tokenizeForFts('API port 8787'), '', [])).toBeGreaterThan(0);
  });

  it('normalizes punctuation before extracting literals, compound terms and subwords', () => {
    const wide = 'ＡＰＩ Ｐｏｒｔ：８７８７ ｖ２';
    const ascii = 'API Port:8787 v2';
    expect(literalTerms(wide)).toEqual(['api', 'port:8787', 'v2']);
    expect(tokenizeForFts(wide)).toBe(tokenizeForFts(ascii));
    expect(memoryQueryTerms(wide)).toEqual(['api', 'port:8787', 'port', '8787', 'v2']);
    expect(memoryRelevance(memoryQueryTerms(ascii), tokenizeForFts(wide), '', [])).toBeGreaterThan(0);
  });
});

describe('standalone conversational turns', () => {
  it.each([
    '你好', '您好', '继续', '好', '好的', '谢谢', 'hi', 'hello', 'continue', 'ok',
    '继续吧', '继续干', '继续做', '收到。', '明白', '明白了', '知道了', '了解', '行',
    '行的', '可以', '嗯', '嗯嗯', '好的谢谢', '谢谢你', '辛苦了', '开始吧',
    'thanks!', 'thank you', 'got it', 'go on', 'go ahead', 'proceed', 'sounds good',
    'okay', 'yes', 'yep', 'sure', '  ＯＫ！？  ', '  Thank   YOU !\n',
  ])('skips "%s" only at query time', message => {
    expect(memoryQueryTerms(message)).toEqual([]);
    expect(tokenizeForFts(message)).not.toBe('');
  });

  it.each([
    ['继续修复 auth.ts', '继续', 'auth.ts'],
    ['好的，检查 webhook', '好的', 'webhook'],
    ['ok fix the build', 'ok', 'build'],
    ['好的，帮我查一下端口 8787', '好的', '8787'],
    ['ok check the webhook tests', 'ok', 'webhook'],
    ['go ahead!\n检查 ＡＰＩ', 'ahead', 'api'],
  ])('keeps the full query and recalls the domain note for "%s"', (message, prefix, domain) => {
    const query = memoryQueryTerms(message);
    expect(query).toEqual(expect.arrayContaining([prefix, domain]));
    expect(memoryRelevance(query, tokenizeForFts(domain), '', [])).toBeGreaterThan(0);
  });
});
