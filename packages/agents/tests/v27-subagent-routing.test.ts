import { expect, it } from 'vitest';
import { resolveSubagentModelRouting as resolve, type Role } from '@harness/agents';

const parent = { providerId: 'main', model: 'flagship' };
const local = { providerId: 'main', model: 'local-mini' };
const remote = { providerId: 'other', model: 'remote-flash' };
const alternative = { providerId: 'other', model: 'standard' };
const pinned = { ...remote, routingReason: 'role_explicit', selectedTier: 'explicit' };
const unavailable = 'Pinned subagent model is unavailable';

it('honors an explicit provider and model over a provider default', () => {
  expect(resolve(parent, { explicitProviderId: remote.providerId, explicitModel: remote.model },
    [{ ...alternative, isDefault: true }, remote])).toMatchObject(pinned);
});

it('selects the default for a provider-only pin', () => {
  expect(resolve(parent, { providerId: remote.providerId }, [alternative, { ...remote, isDefault: true }]))
    .toMatchObject(pinned);
});

it('uses the sole available model within the pinned provider', () => {
  expect(resolve(parent, { explicitProviderId: remote.providerId },
    [local, { ...alternative, isDefault: true, healthy: false }, remote])).toMatchObject(pinned);
});

it('rejects an ambiguous provider-only pin', () => {
  expect(() => resolve(parent, { providerId: remote.providerId }, [remote, alternative])).toThrow(unavailable);
});

it('rejects a provider with no available models', () => {
  expect(() => resolve(parent, { providerId: remote.providerId }, [local, { ...remote, enabled: false }]))
    .toThrow(unavailable);
});

it('never substitutes the sole available model for an unavailable explicit model', () => {
  expect(() => resolve(parent, { providerId: remote.providerId, modelId: remote.model },
    [alternative, { ...remote, usable: false }])).toThrow(unavailable);
});

it.each(['调研助手', '代码审查员', '只读分析', '审阅', '分析', '总结', '只读', '检索'])(
  'routes %s to the same provider first', name => {
    expect(resolve(parent, { name }, [remote, local])).toMatchObject({
      ...local, routingReason: 'fast_tier_auto', selectedTier: 'fast',
    });
  });

it.each<Partial<Role>>([
  { name: '代码开发' }, { name: '缺陷修复' }, { name: '测试验证' }, { name: '调研与开发' },
  { name: '审查', writable: true }, { name: '分析', id: 'coder' }, { name: '检索', id: 'tester' },
  { name: '只读', allowedTools: ['apply_patch'] }, { name: '总结', capabilities: ['run_command'] },
])('keeps %j on primary during automatic routing', role => {
  expect(resolve(parent, role, [local, remote])).toMatchObject({
    ...parent, routingReason: 'writable_keeps_primary', selectedTier: 'primary',
  });
});

it('allows the same model name on a different provider with fast tier metadata', () => {
  const other = { providerId: remote.providerId, model: parent.model };
  expect(resolve(parent, { name: '调研助手' }, [parent, { ...other, tier: 'fast' }])).toMatchObject({
    ...other, routingReason: 'fast_tier_auto', selectedTier: 'fast',
  });
});

it('keeps an already fast parent even when another fast model is available', () => {
  expect(resolve(local, { name: '只读分析' }, [remote])).toMatchObject({
    ...local, routingReason: 'primary_fallback', selectedTier: 'primary',
  });
});
