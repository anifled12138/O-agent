import { createRequire } from 'node:module';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { createSupervisor, createQuitGuard, readRuntime, runtimeStatus } =
  createRequire(import.meta.url)('../supervisor.cjs');

describe('embedded server lifecycle', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('relaunches after crashes, caps delays and stops until manual retry', async () => {
    const launch = vi.fn(async () => undefined);
    const onStatus = vi.fn();
    const onFailure = vi.fn();
    const supervisor = createSupervisor({ launch, onFailure, onStatus });
    await supervisor.start();
    const crash = Error('server exited');
    for (const delay of [1000, 2000, 4000, 8000, 16000, 30000]) {
      const count = launch.mock.calls.length;
      supervisor.crashed(crash);
      supervisor.crashed(crash);
      expect(onStatus).toHaveBeenLastCalledWith('restarting');
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(launch).toHaveBeenCalledTimes(count);
      await vi.advanceTimersByTimeAsync(1);
      expect(launch).toHaveBeenCalledTimes(count + 1);
      expect(supervisor.phase).toBe('online');
    }
    supervisor.crashed(crash);
    expect(onFailure).toHaveBeenCalledWith(crash);
    expect(supervisor.phase).toBe('failed');
    await vi.advanceTimersByTimeAsync(90_000);
    expect(launch).toHaveBeenCalledTimes(7);
    await supervisor.start();
    expect(supervisor.phase).toBe('online');
    expect(launch).toHaveBeenCalledTimes(8);
  });

  it('counts failed startups, resets after a healthy minute and cancels pending restarts on quit', async () => {
    const launch = vi.fn().mockRejectedValueOnce(Error('health check failed')).mockResolvedValue(undefined);
    const supervisor = createSupervisor({ launch, onFailure: vi.fn(), onStatus: vi.fn() });
    await supervisor.start();
    expect(supervisor.phase).toBe('restarting');
    await vi.advanceTimersByTimeAsync(61_000);
    supervisor.crashed(Error('exit'));
    await vi.advanceTimersByTimeAsync(1000);
    expect(launch).toHaveBeenCalledTimes(3);
    supervisor.crashed(Error('exit'));
    supervisor.stop();
    await vi.runAllTimersAsync();
    expect(launch).toHaveBeenCalledTimes(3);
    expect(supervisor.phase).toBe('stopped');
  });

  it('does not publish online when shutdown races startup', async () => {
    const onStatus = vi.fn();
    const supervisor = createSupervisor({ launch: async () => undefined, onStatus, onFailure: vi.fn() });
    const pending = supervisor.start();
    supervisor.stop();
    await pending;
    expect(onStatus).not.toHaveBeenCalledWith('online');
  });
});

function guard(smoke = false) {
  const hooks = {
    smoke,
    hasChild: () => true,
    read: vi.fn().mockResolvedValue({ activeTaskIds: ['run'], status: 'busy' }),
    confirm: vi.fn().mockResolvedValue(false),
    shutdown: vi.fn(),
    quit: vi.fn(),
    report: vi.fn(),
  };
  const event = { preventDefault: vi.fn() };
  const beforeQuit = createQuitGuard(hooks);
  return { ...hooks, event, attempt: () => beforeQuit(event) };
}

it('coalesces quit requests and keeps the server running until confirmed', async () => {
  const g = guard();
  await Promise.all([g.attempt(), g.attempt()]);
  expect(g.event.preventDefault).toHaveBeenCalledTimes(2);
  expect(g.confirm).toHaveBeenCalledTimes(1);
  expect(g.shutdown).not.toHaveBeenCalled();
  expect(g.quit).not.toHaveBeenCalled();
  g.confirm.mockResolvedValue(true);
  await g.attempt();
  await g.attempt();
  expect(g.shutdown).toHaveBeenCalledTimes(1);
  expect(g.quit).toHaveBeenCalledTimes(1);
});

it('allows idle shutdown, prompts on uncertain health and bypasses all prompts in smoke mode', async () => {
  const g = guard();
  g.read.mockRejectedValueOnce(Error('timeout'));
  await g.attempt();
  expect(g.shutdown).not.toHaveBeenCalled();
  g.read.mockResolvedValue({ activeTaskIds: [], status: 'online' });
  await g.attempt();
  expect(g.confirm).toHaveBeenCalledTimes(1);
  expect(g.shutdown).toHaveBeenCalledOnce();
  const smoke = guard(true);
  await smoke.attempt();
  expect(smoke.event.preventDefault).not.toHaveBeenCalled();
  expect(smoke.read).not.toHaveBeenCalled();
  expect(smoke.shutdown).toHaveBeenCalledOnce();
});

it('reads live runtime task IDs and rejects incomplete health responses', async () => {
  const runtime = { kind: 'local', status: 'online', activeTaskIds: ['task'] };
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({ ok: true, runtime }))
    .mockResolvedValueOnce(Response.json({ ok: true, runtime: { kind: 'local' } }));
  vi.stubGlobal('fetch', fetch);
  try {
    expect(runtimeStatus(await readRuntime(8787))).toBe('Running');
    expect(fetch).toHaveBeenCalledWith('http://127.0.0.1:8787/api/v2/health', expect.anything());
    expect(runtimeStatus({ ...runtime, activeTaskIds: [] })).toBe('Online');
    await expect(readRuntime(8787)).rejects.toThrow();
  } finally {
    vi.unstubAllGlobals();
  }
});
