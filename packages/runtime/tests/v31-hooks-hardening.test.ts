import { describe, expect, it, vi } from 'vitest';
import { redactDiagnostic, RuntimeHookRegistry, type BeforeToolCallResult } from '../src/hooks.js';

const ctx = {
  sessionId: 's', runId: 'r', workspaceDir: '.', stepIndex: 1,
  toolCall: { id: 'call', name: 'read', arguments: { path: 'original' } },
};

it.each([
  'whsec_example-123', 'AIza1234567890', 'xoxb-example_123', 'ghp_example-123',
  'github_pat_example-123', 'glpat-example_123', '--api-key=secret', '--token="secret"',
  "--auth = 'two words'", '--authorization=value', '--api_key=value',
  '--secret=value', '--password="two words"',
])('redacts %s while preserving diagnostic context', credential => {
  expect(redactDiagnostic(`read failed: ${credential}, retry --verbose`))
    .toBe('read failed: [redacted], retry --verbose');
});

describe.each([false, true])('beforeToolCall with failClosed=%s', failClosed => {
  const invalidArgs = 'Invalid modifiedArgs in beforeToolCall hook';
  it.each([
    [{ action: 'drop' }, 'Invalid beforeToolCall hook result'],
    [{ action: 'modify', modifiedArgs: [] }, invalidArgs],
    [{ action: 'modify' }, invalidArgs],
    [{ action: 'modify', modifiedArgs: null }, invalidArgs],
    [{ action: 'modify', modifiedArgs: 'bad' }, invalidArgs],
  ] as const)('reports malformed result %j', async (result, errorMessage) => {
    const onFailure = vi.fn();
    const hooks = new RuntimeHookRegistry(onFailure);
    hooks.register({ id: 'invalid', failClosed, beforeToolCall: () => result as unknown as BeforeToolCallResult });
    const next = vi.fn(() => ({ action: 'allow' } as const));
    hooks.register({ id: 'next', beforeToolCall: next });
    if (failClosed) {
      await expect(hooks.runBeforeToolCall(ctx)).rejects.toThrow(errorMessage);
      expect(next).not.toHaveBeenCalled();
    } else {
      await expect(hooks.runBeforeToolCall(ctx)).resolves.toEqual({ allowed: true, args: ctx.toolCall.arguments });
      expect(next).toHaveBeenCalledWith(expect.objectContaining({ toolCall: ctx.toolCall }));
    }
    expect(onFailure).toHaveBeenCalledTimes(1);
    expect(onFailure).toHaveBeenCalledWith(expect.objectContaining({
      hookId: 'invalid', stage: 'beforeToolCall', failClosed, timedOut: false, errorMessage,
    }));
  });
});

it('passes modified arguments to later hooks and the caller', async () => {
  const onFailure = vi.fn();
  const hooks = new RuntimeHookRegistry(onFailure);
  const args = { path: 'updated' };
  hooks.register({ id: 'modify', beforeToolCall: () => ({ action: 'modify', modifiedArgs: args }) });
  const observe = vi.fn(() => ({}));
  hooks.register({ id: 'observe', beforeToolCall: observe });
  await expect(hooks.runBeforeToolCall(ctx)).resolves.toEqual({ allowed: true, args });
  expect(observe).toHaveBeenCalledWith(expect.objectContaining({ toolCall: { ...ctx.toolCall, arguments: args } }));
  expect(ctx.toolCall.arguments).toEqual({ path: 'original' });
  expect(onFailure).not.toHaveBeenCalled();
});

it('returns a policy denial without invoking later hooks or reporting failure', async () => {
  const onFailure = vi.fn();
  const hooks = new RuntimeHookRegistry(onFailure);
  const next = vi.fn();
  hooks.register({ id: 'policy', beforeToolCall: () => ({ action: 'deny', reason: 'restricted' }) });
  hooks.register({ id: 'next', beforeToolCall: next });
  await expect(hooks.runBeforeToolCall(ctx)).resolves.toEqual({
    allowed: false, reason: 'restricted', args: ctx.toolCall.arguments,
  });
  expect(next).not.toHaveBeenCalled();
  expect(onFailure).not.toHaveBeenCalled();
});
