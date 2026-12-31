import { describe, expect, it } from 'vitest';
import { describeCronExpression } from '../src/utils/cronPreview';

function preview(raw: string) {
  const result = describeCronExpression(raw);
  if (!result.valid) throw new Error(result.error);
  expect(result.summary).not.toContain('\u00B7');
  return result;
}

describe('Cron preview', () => {
  it.each([
    ['@hourly', '0 * * * *', '每小时整点执行'],
    ['@daily', '0 0 * * *', '每天 00:00 执行'],
    ['@midnight', '0 0 * * *', '每天 00:00 执行'],
    ['@weekly', '0 0 * * 0', '每周日 00:00 执行'],
    ['@monthly', '0 0 1 * *', '每月 1 日 00:00 执行'],
    ['@yearly', '0 0 1 1 *', '每年 1 月 1 日 00:00 执行'],
    ['@annually', '0 0 1 1 *', '每年 1 月 1 日 00:00 执行'],
  ])('expands %s case-insensitively', (macro, normalized, summary) => {
    expect(preview(`  ${macro.toUpperCase()}  `)).toEqual({ valid: true, normalized, summary });
    expect(preview(macro)).toEqual(preview(normalized));
  });

  it.each([
    ['* * * * *', '每分钟执行'],
    ['*/15 * * * *', '每 15 分钟执行'],
    ['0 8 * * *', '每天 08:00 执行'],
    ['0 9 * * MON-FRI', '每周一至周五 09:00 执行'],
    ['0 9 * JAN-DEC mon', '每周一 09:00 执行'],
    ['59 23 31 dec 7', '每年 12 月 31 日且为周日 23:59 执行'],
    ['0 9 * jan,mar MON-FRI/2', '每年 1、3 月的周一、周三、周五 09:00 执行'],
    ['*/17 * * * *', '每小时 00、17、34、51 分执行'],
    ['5/20 8-12/2 * * *', '每天 8、10、12 时 05、25、45 分执行'],
    ['*/61 * * * *', '每小时整点执行'],
  ])('describes %s', (raw, summary) => {
    expect(preview(raw).summary).toBe(summary);
  });

  it('normalizes whitespace and folds Sunday only after stepping', () => {
    expect(preview(' 0  0\t* * 7 ').normalized).toBe('0 0 * * 7');
    expect(preview('0 0 * * SUN,7').summary).toBe(preview('@weekly').summary);
    expect(preview('0 0 * * FRI-7/2').summary).toBe(preview('0 0 * * 0,5').summary);
    expect(preview('0 0 * * MON/2').summary).toBe(preview('0 0 * * 1,3,5').summary);
  });

  it.each([
    '', '  ', '@reboot', '0 9 * *', '0 0 9 * * *', '99 99 * * *', '60 * * * *',
    '* 24 * * *', '* * 0 * *', '* * 32 * *', '* * * 0 *', '* * * 13 *', '* * * * 8',
    '*/0 * * * *', '1-5/0 * * * *', '*/-1 * * * *', '*/1.5 * * * *', '1,,2 * * * *',
    '0-60 * * * *', '* * * DEC-JAN *', '* * * * FRI-MON', '* * * MON *', '* * * * JAN',
  ])('rejects "%s" with Chinese guidance', raw => {
    expect(describeCronExpression(raw)).toEqual({ valid: false, error: expect.stringMatching(/[一-龥]/) });
  });
});
