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
