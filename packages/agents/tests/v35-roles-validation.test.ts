import { describe, expect, it } from 'vitest';
import { prepareBatch, presets, resolveRole, validateRole } from '@harness/agents';

describe('validateRole', () => {
  it.each(['', '  '])('rejects blank capability %j', entry => {
    expect(() => validateRole({ name: 'Audit', capabilities: [entry] }, 'audit'))
      .toThrow('Invalid role capabilities');
  });

  it('rejects non-string capability entries', () => {
    // @ts-expect-error Simulate malformed JSON input.
    expect(() => validateRole({ name: 'Audit', capabilities: ['read', 123] }, 'audit')).toThrow('角色字段无效');
  });

  it('passes trimmed, unique capabilities to the batch in first-seen order', () => {
    const custom = validateRole({ name: 'Audit', capabilities: ['read', ' read ', 'write'] }, 'audit');
    const [{ role }] = prepareBatch([custom], { roleId: 'audit', task: 'inspect' });
    expect(role.capabilities).toEqual(['read', 'write']);
  });

  it.each(['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'on', 'auto', null])(
    'accepts default effort %j', defaultEffort => {
      expect(validateRole({ name: 'Audit', defaultEffort }, 'audit').defaultEffort).toBe(defaultEffort);
    });

  it.each(['turbo', '  '])('rejects invalid default effort %j', defaultEffort => {
    expect(() => validateRole({ name: 'Audit', defaultEffort }, 'audit')).toThrow('无效的默认思考强度');
  });
});

describe('resolveRole', () => {
  it.each([
    { roleId: {} }, { roleId: 123 }, { role: {} }, { role: 123 },
    { roleId: 'tester', role: {} }, { roleId: ['tester'] },
    { mode: null }, { mode: '' }, { mode: false }, { mode: 'unknown' },
    { roleId: 'reviewer', mode: 'writable_worktree' },
  ])('rejects malformed or mismatched arguments %j', args => {
    expect(() => resolveRole(presets, args)).toThrow('角色不存在或模式不匹配');
  });

  it('resolves built-in roles by ID and mode with their verification defaults', () => {
    expect(resolveRole(presets, { roleId: ' tester ', mode: 'writable_worktree' }))
      .toMatchObject({ id: 'tester', requireTests: true });
    expect(resolveRole(presets, { role: null, mode: 'writable_worktree' }))
      .toMatchObject({ id: 'implementer', requireDiff: true });
  });

  it('resolves a custom role by ID or display name', () => {
    const custom = validateRole({ name: 'Audit', defaultEffort: ' high ' }, 'audit');
    const roles = [...presets, custom];
    expect(resolveRole(roles, { roleId: 'audit', mode: 'read_only' })).toMatchObject(custom);
    expect(resolveRole(roles, { roleId: null, role: ' Audit ' }))
      .toMatchObject({ id: 'audit', defaultEffort: 'high' });
  });
});
