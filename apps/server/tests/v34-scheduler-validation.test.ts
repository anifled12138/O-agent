import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { CronScheduler } from '../src/scheduler.js';
import { HarnessStore } from '../src/store.js';

const input = {
  name: 'Daily', prompt: 'Review changes', cronExpression: '@daily',
  workspaceDir: 'repo', timezone: 'UTC', misfirePolicy: 'catch_up',
} as const;
const execute = async () => ({ sessionId: 'test', summary: 'done' });
let dir: string;
let store: HarnessStore;
let scheduler: CronScheduler;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'v34-scheduler-'));
  store = new HarnessStore(join(dir, 'jobs.sqlite'));
  scheduler = new CronScheduler(store, execute);
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

it.each([
  ['name', '', '任务名称不能为空'],
  ['name', '   ', '任务名称不能为空'],
  ['name', 42, '任务名称不能为空'],
  ['prompt', '', '执行指令不能为空'],
  ['prompt', '   ', '执行指令不能为空'],
  ['prompt', null, '执行指令不能为空'],
  ['cronExpression', '', 'Cron 表达式不能为空'],
  ['cronExpression', '   ', 'Cron 表达式不能为空'],
  ['cronExpression', {}, 'Cron 表达式不能为空'],
  ['enabled', 'false', 'enabled 必须是布尔值'],
  ['enabled', null, 'enabled 必须是布尔值'],
  ['workspaceDir', 42, '工作区路径必须是字符串'],
  ['workspaceDir', {}, '工作区路径必须是字符串'],
] as const)('updateJob rejects %s = %j without persisting any edits', (field, value, message) => {
  const original = scheduler.createJob({ ...input, enabled: false });
  expect(() => scheduler.updateJob(original.id, {
    name: 'Changed', misfirePolicy: 'skip', [field]: value,
  })).toThrow(message);
  expect(scheduler.getJob(original.id)).toStrictEqual(original);
});

it.each([
  ['enabled', 'false', 'enabled 必须是布尔值'],
  ['enabled', null, 'enabled 必须是布尔值'],
  ['name', '   ', '任务名称不能为空'],
  ['prompt', '', '执行指令不能为空'],
  ['cronExpression', '60 * * * *', /Cron/],
] as const)('createJob rejects %s = %j without inserting a job', (field, value, message) => {
  expect(() => scheduler.createJob({ ...input, [field]: value })).toThrow(message);
  expect(scheduler.listJobs()).toEqual([]);
});

it('persists a trimmed update and clears the workspace across a SQLite restart', async () => {
  const original = scheduler.createJob(input);
  expect(original.enabled).toBe(true);
  expect(original.workspaceDir).toBe('repo');
  const updated = scheduler.updateJob(original.id, {
    name: ' Weekly ', prompt: ' Review reports ', cronExpression: ' @weekly ',
    enabled: false, workspaceDir: '',
  });
  store.close();
  store = new HarnessStore(join(dir, 'jobs.sqlite'));
  const restarted = new CronScheduler(store, execute);
  const saved = restarted.getJob(original.id);
  expect(saved).toStrictEqual(updated);
  expect(saved).toMatchObject({
    name: 'Weekly', prompt: 'Review reports', cronExpression: '@weekly',
    enabled: false, timezone: 'UTC', misfirePolicy: 'catch_up',
  });
  expect(saved.workspaceDir).toBeUndefined();
  expect(await restarted.tick(new Date('2026-07-05T00:00:00Z'))).toEqual([]);
});
