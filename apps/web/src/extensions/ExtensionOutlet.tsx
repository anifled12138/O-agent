import { memo, useEffect, useRef, useSyncExternalStore } from 'react';
import type { ClientExtensionRegion } from '@harness/api-contracts';
import { extensionRuntime } from './runtime';
import type { OutletPosition, RegionMountRegistration } from './types';

function MountHostNode({
  mount,
  dark,
}: {
  mount: RegionMountRegistration;
  dark: boolean;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const ctrl = new AbortController();
    let cleanup: void | (() => void);
    try {
      cleanup = mount.render({ container, signal: ctrl.signal, dark });
    } catch (err) {
      console.error(`[OpenUI ExtensionOutlet] mount error in ${mount.extensionId}:`, err);
    }
    return () => {
      ctrl.abort();
      try {
        if (typeof cleanup === 'function') cleanup();
      } catch (err) {
        console.warn(`[OpenUI ExtensionOutlet] cleanup error in ${mount.extensionId}:`, err);
      }
      container.replaceChildren();
    };
  }, [mount, dark]);

  return (
    <div
      ref={containerRef}
      data-oa-mount-key={mount.key}
      data-oa-extension={mount.extensionId}
      className="contents"
    />
  );
}

/**
 * React-managed Extension Outlet for any semantic `data-oa-region`.
 * Handles React 19 StrictMode, route transitions, and sidebar remounts cleanly without DOM drift.
 */
export const ExtensionOutlet = memo(function ExtensionOutlet({
  region,
  position = 'after',
  dark = false,
  className = 'contents',
}: {
  region: ClientExtensionRegion;
  position?: OutletPosition;
  dark?: boolean;
  className?: string;
}) {
  const snapshot = useSyncExternalStore(
    extensionRuntime.registry.subscribe,
    extensionRuntime.registry.getSnapshot,
    extensionRuntime.registry.getSnapshot,
  );
  const matching = snapshot.mounts.filter((m) => m.region === region && m.position === position);
  if (matching.length === 0) return null;

  return (
    <div data-oa-outlet={`${region}:${position}`} className={className}>
      {matching.map((m) => (
        <MountHostNode key={m.key} mount={m} dark={dark} />
      ))}
    </div>
  );
});

/**
 * Renders a single imperative container (for extension Settings tabs & Sidebar pages).
 */
export function ImperativeExtensionView({
  renderKey,
  render,
  className = 'flex-1 min-h-0',
}: {
  renderKey: string;
  render: (container: HTMLElement, signal: AbortSignal) => void | (() => void);
  className?: string;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const ctrl = new AbortController();
    let cleanup: void | (() => void);
    try {
      cleanup = render(container, ctrl.signal);
    } catch (err) {
      console.error(`[OpenUI ImperativeExtensionView] render error for ${renderKey}:`, err);
    }
    return () => {
      ctrl.abort();
      try {
        if (typeof cleanup === 'function') cleanup();
      } catch (err) {
        console.warn(`[OpenUI ImperativeExtensionView] cleanup error for ${renderKey}:`, err);
      }
      container.replaceChildren();
    };
  }, [renderKey, render]);

  return <div ref={containerRef} data-oa-extension-view={renderKey} className={className} />;
}
