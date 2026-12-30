import { it, expect, vi } from 'vitest';
import { Microkernel } from '../src/microkernel.js';

it('reacts to late host services and revocation without duplicate setups',async () => {
  const k = new Microkernel('services');
  let calls = 0;
  try {
    await k.mountPlugin({id:'consumer', name:'consumer', requires:['service:foo'], setup() { calls++; }});
    const host = k.rootScope.fork('host');
    k.provideService(host,'foo',{});
    await vi.waitFor(() => expect(k.getPluginState('consumer')).toBe('mounted'));
    await host.dispose();
    await vi.waitFor(() => expect(k.getPluginState('consumer')).toBe('suspended'));
    k.provideService(k.rootScope,'foo',{});
    await vi.waitFor(() => expect(k.getPluginState('consumer')).toBe('mounted'));
    expect(calls).toBe(2);
  } finally { await k.shutdown(); }
});

it('records failed resumes once and counts observer failures independently', async () => {
  const k = new Microkernel('failure');
  try {
    const setup = vi.fn(() => { throw new Error('offline'); });
    await k.mountPlugin({ id: 'late', name: 'late', requires: ['service:input'], setup });
    k.services.subscribe(k.rootScope, () => { throw Error('bad observer'); });
    k.provideService(k.rootScope, 'input', {});
    await vi.waitFor(() => expect(k.listPluginStates()).toContainEqual(expect.objectContaining({
      id: 'late', state: 'failed', lastError: 'Error: offline',
    })));
    k.provideService(k.rootScope, 'another', {});
    await k.mountPlugin({ id: 'other', name: 'other', setup() {} });
    expect(setup).toHaveBeenCalledTimes(1);
    expect(k.services.observerFailures).toBe(2);
  } finally { await k.shutdown(); }
});
