// Browser counterpart of apps/server/src/scheduler.ts. Keep field bounds and macro expansions in sync.
const macros = new Map([
  ['@hourly', '0 * * * *'],
  ['@daily', '0 0 * * *'],
  ['@midnight', '0 0 * * *'],
  ['@weekly', '0 0 * * 0'],
  ['@monthly', '0 0 1 * *'],
  ['@yearly', '0 0 1 1 *'],
  ['@annually', '0 0 1 1 *'],
]);
const months = 'JAN FEB MAR APR MAY JUN JUL AUG SEP OCT NOV DEC'.split(' ');
const weekdays = 'SUN MON TUE WED THU FRI SAT'.split(' ');

function parseField(field: string, label: string, min: number, max: number, names?: string[]) {
  const values = new Set<number>();
  const sundayAlias = names === weekdays;
  const limit = sundayAlias ? 7 : max;

  function endpoint(token: string) {
    if (/^\d+$/.test(token)) return Number(token);
    const index = names?.indexOf(token.toUpperCase()) ?? -1;
    if (index < 0) throw new Error(`${label}字段的名称无效`);
    return min + index;
  }

  for (const part of field.split(',')) {
    if (!/^(?:\*|(?:\d+|[a-z]{3})(?:-(?:\d+|[a-z]{3}))?)(?:\/\d+)?$/i.test(part)) {
      throw new Error(`${label}字段格式无效`);
    }
    const [range, stride] = part.split('/');
    const step = Number(stride ?? 1);
    if (!Number.isInteger(step) || step < 1) throw new Error(`${label}步长必须为正整数`);
    const [first, last] = range.split('-');
    const start = first === '*' ? min : endpoint(first);
    const end = last ? endpoint(last) : first === '*' || stride ? Math.max(start, max) : start;
    if (start < min || end > limit) throw new Error(`${label}取值范围为 ${min} 至 ${limit}`);
    if (start > end) throw new Error(`${label}范围的起点不能大于终点`);
    // Implicit weekday steps end on Saturday. Fold explicit Sunday only after stepping.
    for (let value = start; value <= end; value += step) {
      values.add(sundayAlias && value === 7 ? 0 : value);
    }
  }
  return [...values].sort((a, b) => a - b);
}

function ranges(values: number[], format: (value: number) => string = String) {
  const parts: string[] = [];
  for (let i = 0; i < values.length; i++) {
    const first = values[i];
    while (values[i + 1] === values[i] + 1) i++;
    parts.push(first === values[i] ? format(first) : `${format(first)}至${format(values[i])}`);
  }
  return parts.join('、');
}

const pad = (value: number) => String(value).padStart(2, '0');

function describeTime(minutes: number[], hours: number[]) {
  // Only describe a continuous minute interval when it also holds across the hour boundary.
  if (hours.length === 24) {
    if (minutes.length === 60) return '每分钟';
    if (minutes.length === 1 && minutes[0] === 0) return '每小时整点';
    const step = 60 / minutes.length;
    if (minutes.length > 1 && minutes.every((value, i) => value === i * step)) return `每 ${step} 分钟`;
  }
  if (hours.length === 1 && minutes.length === 1) return `${pad(hours[0])}:${pad(minutes[0])}`;
  const hour = hours.length === 24 ? '每小时' : `${ranges(hours)} 时`;
  if (minutes.length === 60) return hour + '每分钟';
  if (minutes.length === 1 && minutes[0] === 0) return hour + '整点';
  return `${hour} ${ranges(minutes, pad)} 分`;
}

export type CronPreview = { valid: true; normalized: string; summary: string } | { valid: false; error: string };

export function describeCronExpression(raw: string): CronPreview {
  const input = raw.trim();
  if (!input) return { valid: false, error: '请输入 Cron 表达式' };
  const expanded = input.startsWith('@') ? macros.get(input.toLowerCase()) : input;
  if (!expanded) return { valid: false, error: '不支持此 Cron 快捷宏，请使用 @daily 等常用宏' };
  const fields = expanded.split(/\s+/);
  if (fields.length !== 5) return { valid: false, error: 'Cron 表达式需要 5 段（分 时 日 月 周）或快捷宏' };

  try {
    const minutes = parseField(fields[0], '分钟', 0, 59);
    const hours = parseField(fields[1], '小时', 0, 23);
    const days = parseField(fields[2], '日期', 1, 31);
    const month = parseField(fields[3], '月份', 1, 12, months);
    const week = parseField(fields[4], '星期', 0, 6, weekdays);
    const time = describeTime(minutes, hours);
    let date = month.length === months.length ? '' : `每年 ${ranges(month)} 月`;
    if (days.length !== 31) date = `${date || '每月'} ${ranges(days)} 日`;
    if (week.length !== weekdays.length) {
      const names = ranges(week, n => '周' + '日一二三四五六'[n]);
      date += days.length !== 31 ? `且为${names}` : date ? `的${names}` : `每${names}`;
    }
    if (days.length === 31 && week.length === weekdays.length && hours.length !== 24) {
      date += date ? '的每天' : '每天';
    }
    const when = [date, time].filter(Boolean).join(' ');
    const summary = when + (hours.length === 1 && minutes.length === 1 ? ' 执行' : '执行');
    return { valid: true, normalized: fields.join(' '), summary };
  } catch (error) {
    return { valid: false, error: error instanceof Error ? error.message : 'Cron 表达式无效' };
  }
}
