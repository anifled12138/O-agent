import { describe, expect, it } from 'vitest';
import { ExtensionScope } from '../src/extensions/scope';
import { createEmptyBucket, ExtensionContributionRegistry } from '../src/extensions/registry';

describe('Open UI Extension Runtime primitives', () => {
  it('disposes ExtensionScope resources deterministically in LIFO order and aborts signal', () => {
    const scope = new ExtensionScope();
    const order: string[] = [];

    scope.onDispose(() => order.push('first'));
    const cancelMid = scope.onDispose(() => order.push('canceled'));
    scope.onDispose(() => order.push('last'));
    cancelMid();

    expect(scope.signal.aborted).toBe(false);
    scope.dispose();
    expect(scope.signal.aborted).toBe(true);
    expect(scope.isDisposed).toBe(true);
    expect(order).toEqual(['last', 'first']);

    // Idempotent second dispose
    scope.dispose();
    expect(order).toEqual(['last', 'first']);
  });

  it('commits extension contribution buckets atomically and preserves active contributions until replaced', () => {
    const registry = new ExtensionContributionRegistry();
    let notifications = 0;
    const unsubscribe = registry.subscribe(() => {
      notifications += 1;
    });

    const bucketV1 = createEmptyBucket();
    bucketV1.mounts.push({
      key: 'ext.demo:mount:1',
      extensionId: 'ext.demo',
      region: 'topbar-actions',
      position: 'after',
      order: 1,
      render: () => {},
    });
    bucketV1.slashCommands.push({
      key: 'ext.demo:slash:hi',
      extensionId: 'ext.demo',
      id: 'hi',
      command: '/hi',
      label: '打招呼',
      description: 'v1',
      run: () => {},
    });

    registry.commitBucket('ext.demo', bucketV1);
    expect(notifications).toBe(1);
    expect(registry.getSnapshot().mounts).toHaveLength(1);
    expect(registry.getSnapshot().slashCommands[0].description).toBe('v1');

    // Simulate atomic v2 commit swapping out v1 cleanly
    const bucketV2 = createEmptyBucket();
    bucketV2.slashCommands.push({
      key: 'ext.demo:slash:hi',
      extensionId: 'ext.demo',
      id: 'hi',
      command: '/hi',
      label: '打招呼',
      description: 'v2',
      run: () => {},
    });
    registry.commitBucket('ext.demo', bucketV2);
    expect(registry.getSnapshot().mounts).toHaveLength(0);
    expect(registry.getSnapshot().slashCommands).toHaveLength(1);
    expect(registry.getSnapshot().slashCommands[0].description).toBe('v2');

    registry.removeExtension('ext.demo');
    expect(registry.getSnapshot().slashCommands).toHaveLength(0);
    unsubscribe();
  });
});
