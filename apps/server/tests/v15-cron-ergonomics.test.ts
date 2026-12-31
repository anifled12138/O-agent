import { describe, expect, it } from 'vitest';
import { matchesCron, parseCronExpression } from '../src/scheduler.js';

describe('cron weekdays', () => {
  it.each([
    ['UTC', '2026-07-05T09:00Z'],
    ['Asia/Shanghai', '2026-07-05T01:00Z'],
    ['America/New_York', '2026-07-05T13:00Z'],
  ])('matches the full local week at 09:00 in %s', (zone, sunday) => {
    const schedules: [string, number[]][] = [
      ['7', [0]],
      ['5-7', [5, 6, 0]],
      ['5-7/2', [5, 0]],
      ['1-7/2', [1, 3, 5, 0]],
      ['0-7', [0, 1, 2, 3, 4, 5, 6]],
      ['1/2', [1, 3, 5]],
      ['MON-FRI', [1, 2, 3, 4, 5]],
      ['sat,sun', [6, 0]],
      ['Mon-FRI/2', [1, 3, 5]],
      ['MON,WED,FRI', [1, 3, 5]],
    ];
    for (const [field, days] of schedules) {
      const expr = `0 9 * * ${field}`;
      expect(parseCronExpression(expr).daysOfWeek).toEqual(new Set(days));
      for (let day = 0; day < 7; day++) {
        const date = new Date(sunday);
        date.setUTCDate(date.getUTCDate() + day);
        expect(matchesCron(expr, date, zone), `${expr} on ${date.toISOString()}`).toBe(days.includes(day));
      }
      expect(matchesCron(expr, new Date(Date.parse(sunday) + 60_000), zone)).toBe(false);
    }
  });

  it('uses the local weekday across midnight and both sides of a DST fold', () => {
    expect(matchesCron('0 0 * * 7', new Date('2026-07-04T16:00Z'), 'Asia/Shanghai')).toBe(true);
    for (const time of ['05:30', '06:30']) {
      expect(matchesCron('30 1 * * 7', new Date(`2026-11-01T${time}Z`), 'America/New_York')).toBe(true);
    }
  });
});

it.each([
  ['JAN-MAR', [1, 2, 3]],
  ['dec', [12]],
  ['jan,jul', [1, 7]],
  ['Feb-AUG/2', [2, 4, 6, 8]],
] as const)('matches named months %s', (field, months) => {
  const expected = new Set<number>(months);
  for (let month = 1; month <= 12; month++) {
    const date = new Date(Date.UTC(2026, month - 1, 1, 9));
    expect(matchesCron(`0 9 1 ${field} *`, date, 'UTC')).toBe(expected.has(month));
  }
});

it.each([
  ['@hourly', '0 * * * *'],
  ['@daily', '0 0 * * *'],
  ['@midnight', '0 0 * * *'],
  ['@weekly', '0 0 * * 0'],
  ['@monthly', '0 0 1 * *'],
  ['@yearly', '0 0 1 1 *'],
  ['@annually', '0 0 1 1 *'],
])('expands %s regardless of case and whitespace', (macro, expression) => {
  const input = `  ${macro.toUpperCase()}\t`;
  expect(parseCronExpression(input)).toEqual(parseCronExpression(expression));
  // January 1, 2023 was a Sunday.
  expect(matchesCron(input, new Date('2023-01-01T00:00Z'), 'UTC')).toBe(true);
  expect(matchesCron(macro, new Date('2023-01-01T00:01Z'), 'UTC')).toBe(false);
});

it.each([
  '@reboot', '@invalid', '@daily * * * *', '0 9 * * 8', '0 9 * * FRI-MON',
  '0 9 * * 5-2', '0 9 * FOO *', '0 9 * * MON-8', '0 9 * * MONDAY',
  '0 9 * * JAN', '0 9 * SUN *', '0 9 MON * *', '0 9 * * MON-FRI/TUE',
  '0 9 * * MON/0', '', '0 9 * *', '0 9 * * * *',
])('rejects invalid cron "%s"', expr => {
  expect(() => parseCronExpression(expr)).toThrow(/Cron/);
});
