import { describe, expect, it } from 'vitest';
import { capabilityGuidance } from '../src/dedup.js';

const active = { id: 'existing', status: 'active' };
const createNew = { similarCapabilities: [], recommendation: 'create_new' };

describe('capability term matching', () => {
  it('recognizes overlapping Chinese names and descriptions', () => {
    const result = capabilityGuidance(
      { name: '抓取最新论文摘要', description: '抓取 arXiv 论文列表并输出摘要' },
      [{ ...active, name: '抓取最新论文', description: '抓取 arXiv 最新论文列表' }],
    );
    expect(result).toEqual({
      similarCapabilities: [{ capabilityId: active.id, name: '抓取最新论文', score: 5 / 7 }],
      recommendation: 'upgrade_or_repair_existing',
    });
  });

  it('matches on description bigrams even when names differ', () => {
    const result = capabilityGuidance(
      { name: 'summarize', description: '抓取最新论文摘要' },
      [{ ...active, name: 'fetch', description: '抓取最新论文' }],
    );
    expect(result.similarCapabilities[0].score).toBe(5 / 9);
  });

  it('does not match unrelated Chinese tools', () => {
    expect(capabilityGuidance({ name: '压缩项目图片' }, [{ ...active, name: '生成会议纪要' }]))
      .toEqual(createNew);
  });

  it.each(['查询 GitHub Issue 列表', '查询GitHub Issue列表'])('matches mixed terms in %s', name => {
    const result = capabilityGuidance({ name }, [{ ...active, name: '查询 GitHub Issues' }]);
    expect(result.recommendation).toBe('upgrade_or_repair_existing');
    expect(result.similarCapabilities[0].score).toBe(4 / 5);
  });

  it('keeps single Han characters and stems adjacent English words', () => {
    const result = capabilityGuidance({ name: '查QueryReport' }, [
      { ...active, name: '查 queries reported reporting tool' },
    ]);
    expect(result.similarCapabilities[0].score).toBe(1);
  });

  it.each(['inactive', 'deprecated'])('ignores an identical %s tool', status => {
    expect(capabilityGuidance({ name: '抓取最新论文' }, [{ ...active, status, name: '抓取最新论文' }]))
      .toEqual(createNew);
  });
});

describe('host features', () => {
  const existing = { ...active, name: 'fetch papers', permissions: { netHttpsHosts: ['export.arxiv.org'] } };

  it.each([
    'https://export.arxiv.org:443/api',
    'HTTP://EXPORT.ARXIV.ORG.:80/api',
    'export.arxiv.org:443',
    'export.arxiv.org:80',
  ])('counts %s as the same host alongside a shared term', host => {
    const result = capabilityGuidance({ name: 'fetch abstracts', allowedHosts: [host] }, [existing]);
    expect(result).toEqual({
      similarCapabilities: [{ capabilityId: active.id, name: existing.name, score: 1 / 2 }],
      recommendation: 'upgrade_or_repair_existing',
    });
  });

  it.each(['https://export.arxiv.org:80', 'http://export.arxiv.org:443', 'export.arxiv.org:8443'])(
    'preserves the non-default port in %s', host => {
      expect(capabilityGuidance({ name: 'fetch abstracts', allowedHosts: [host] }, [existing]))
        .toEqual(createNew);
    },
  );

  // "tool" is filtered out, so the shared host alone would score 1/2 without the term guard.
  it.each(['releases', 'tool'])('rejects host-only overlap with %s', name => {
    expect(capabilityGuidance(
      { name: 'issues', allowedHosts: ['https://api.github.com:443/repos'] },
      [{ ...active, name, allowedHosts: ['api.github.com'] }],
    )).toEqual(createNew);
  });
});
