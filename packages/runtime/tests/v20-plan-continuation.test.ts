import { describe, expect, it } from 'vitest';
import { createInitialTaskState } from '../src/context-manager.js';
import { planDecision, recordPlan } from '../src/pipeline/plan-continuation.js';
import type { RuntimeTaskState } from '../src/steering-intent.js';

function readOnlyPlan(title: string, goal?: string): RuntimeTaskState {
  return {
    ...createInitialTaskState('review'),
    forbidWriteConstraint: '先只排查不修改',
    plan: [{ id: 's1', title, goal, status: 'in_progress' }],
  };
}

describe('planDecision under a write ban', () => {
  it.each([
    '排查上下文膨胀原因', '调研参考方案', '搜索日志', '搜索相关日志与调用链', '查找调用方',
    '统计测试覆盖率', '评估方案优缺点', '定位故障', '追踪请求', '梳理依赖', '核实结果',
    'Search for rate-limit handlers', 'Find where checkpoints are saved', 'Grep logs',
    'Diagnose CI failure', 'Investigate CI failure', 'Trace token usage', 'Measure latency',
    'Profile memory usage', 'Evaluate alternatives', 'Survey dependencies', 'Explore logs',
  ])('continues with guidance for %s', title => {
    expect(planDecision(readOnlyPlan(title), '', 0)).toEqual({ guidance: expect.stringContaining(title) });
  });

  it.each(['排查并修复上下文膨胀', 'Investigate and fix auth', '修改配置文件', 'Traceback details'])(
    'blocks mixed, write or unknown steps like %s', title => {
      expect(planDecision(readOnlyPlan(title), '', 0)).toEqual({ interrupt: '用户禁止写入，计划尚未完成' });
    });

  it('blocks a write in the goal of a later pending step', () => {
    const state = readOnlyPlan('搜索日志');
    state.plan?.push({ id: 's2', title: 'Trace token usage', goal: 'Update config', status: 'pending' });
    expect(planDecision(state, '', 0)).toEqual({ interrupt: '用户禁止写入，计划尚未完成' });
  });

  it('interrupts after two nudges', () => {
    const state = readOnlyPlan('搜索日志');
    expect(planDecision(state, '', 1)?.guidance).toContain('搜索日志');
    expect(planDecision(state, '', 2)).toEqual({ interrupt: '连续两次提醒后计划仍无进展' });
  });

  it.each(['Which logs?', '请提供 API key'])('waits for input on %s', answer => {
    expect(planDecision(readOnlyPlan('搜索日志'), answer, 0)).toEqual({ interrupt: '计划尚未完成，等待用户输入或外部条件' });
  });
});

describe('recordPlan', () => {
  it.each(['', ' \t\n '])('rejects a blank title %j without applying earlier changes', title => {
    const state = readOnlyPlan('搜索日志', '定位故障');
    const before = structuredClone(state);
    recordPlan(state, [{ id: 's1', status: 'done' }, { id: 's2', title }], { stepCount: 2 });
    expect(state).toEqual(before);
  });

  it('retains omitted fields and defaults a new step to pending', () => {
    const state = readOnlyPlan('搜索日志', '定位故障');
    recordPlan(state, [{ id: 's1' }, { id: 's2', title: '核实结果' }], { stepCount: 2 });
    expect(state.plan).toEqual([
      { id: 's1', title: '搜索日志', goal: '定位故障', status: 'in_progress' },
      { id: 's2', title: '核实结果', status: 'pending' },
    ]);
  });
});
