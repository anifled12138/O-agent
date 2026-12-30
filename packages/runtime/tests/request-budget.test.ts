import { expect, it } from 'vitest';
import { applyGeneration, catalog, constrain, type ProviderConfig } from '@harness/provider';
import { requestBudget } from '../src/request-budget.js';
import { BudgetTracker } from '../src/state-machine.js';

const config: ProviderConfig = {
  kind:'openai', model:'gpt-5.2', limits:catalog('openai','gpt-5.2'), effort:'auto',
  name:'test', id:'test', baseUrl:'', contextWindow:10000, maxTokens:4096,
};
const task = { prompt:'修复此问题', retry:false };

it('chooses effort per request, prioritizing remaining context and task tokens over retries', () => {
  const usage = new BudgetTracker().usage;
  expect(requestBudget(config, usage, 1000, 100000, task).decision?.effort).toBe('medium');
  usage.consecutiveFailures = 1;
  expect(requestBudget(config, usage, 1000, 100000, task).decision?.effort).toBe('high');
  expect(requestBudget(config, usage, 8500, 100000, task)).toMatchObject({maxTokens:1500,decision:{effort:'low'}});
  usage.totalTokens = 7500;
  expect(requestBudget(config, usage, 1200, 10000, task)).toMatchObject({maxTokens:1300,decision:{effort:'low'}});
  expect(requestBudget(config, usage, 2499, 10000, task).maxTokens).toBe(1);
  expect(requestBudget(config, usage, 2500, 10000, task).reason).toBe('max_total_tokens');
  expect(requestBudget(config, usage, 9999, undefined, task)).toMatchObject({ maxTokens: 4096, needsCompaction: true });
  expect(requestBudget(config, usage, 10000, undefined, task)).toMatchObject({ maxTokens: 4096, needsCompaction: true });
  expect(requestBudget({...config,effort:'high'}, usage, 8500, 100000, task).decision).toBeUndefined();
});

it('only uses advertised levels and never sends the policy name upstream', () => {
  const ds = {...config,kind:'deepseek' as const, model:'deepseek-v4-pro',limits:catalog('deepseek','deepseek-v4-pro')};
  const usage = new BudgetTracker().usage;
  const normal = requestBudget(ds,usage,500,undefined,task);
  expect(normal.decision?.effort).toBe('low');
  const retry = requestBudget(ds,usage,500,undefined,{...task,retry:true});
  const body = {};
  applyGeneration(body,ds,retry.maxTokens,retry.decision?.effort);
  expect(body).toEqual({max_tokens:4096,thinking:{type:'enabled'},reasoning_effort:'high'});
  const auxiliary = {};
  applyGeneration(auxiliary,ds,128);
  expect(auxiliary).toMatchObject({reasoning_effort:'low'});
  expect(constrain({id:'unknown',enabled:true,contextWindow:4096,supportsVision:false,
    supportsReasoning:false,effort:'auto'},'openai-compatible','').effort).toBeUndefined();
  expect(constrain({id:'unknown',enabled:true,contextWindow:4096,supportsVision:false,
    supportsReasoning:true,effort:'xhigh'},'openai-compatible','').effort).toBeUndefined();
});
