import { expect, it } from 'vitest';
import { discoverVerificationCommands } from '../src/index.js';
import { discoverVerificationCommands as runtimeDiscovery } from '@harness/runtime';

it('exposes the same discovery implementation as the runtime', () => {
  expect(discoverVerificationCommands).toBe(runtimeDiscovery);
});
