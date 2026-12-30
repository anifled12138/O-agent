import { memo, useEffect, useRef, useSyncExternalStore } from 'react';
import type { ChatMessageItem } from '../api';
import { extensionRuntime } from './runtime';
import type { MessageDecoratorInstance, MessageDecoratorRegistration } from './types';

function DecoratorHost({
  decorator,
  message,
  dark,
}: {
  decorator: MessageDecoratorRegistration;
  message: ChatMessageItem;
  dark: boolean;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const instanceRef = useRef<MessageDecoratorInstance | null>(null);
  const latestMessageRef = useRef(message);
  latestMessageRef.current = message;

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const ctrl = new AbortController();
    let cleanupFn: (() => void) | undefined;
    try {
      const result = decorator.mount({
        message: latestMessageRef.current,
        container,
        signal: ctrl.signal,
        dark,
      });
      if (typeof result === 'function') {
        cleanupFn = result;
      } else if (result && typeof result === 'object') {
        instanceRef.current = result;
        cleanupFn = result.dispose;
      }
    } catch (err) {
      console.error(`[OpenUI MessageDecorator] mount error in ${decorator.extensionId}:`, err);
    }
    return () => {
      ctrl.abort();
      instanceRef.current = null;
      try {
        cleanupFn?.();
      } catch (err) {
        console.warn(`[OpenUI MessageDecorator] cleanup error in ${decorator.extensionId}:`, err);
      }
      container.replaceChildren();
    };
  }, [decorator, message.id, dark]);

  useEffect(() => {
    try {
      instanceRef.current?.update?.(message);
    } catch (err) {
      console.warn(`[OpenUI MessageDecorator] update error in ${decorator.extensionId}:`, err);
    }
  }, [message]);

  return <div ref={containerRef} data-oa-msg-decorator={decorator.key} />;
}

/**
 * Declarative message decorator host rendered inside ChatMessageCard.
 * Works uniformly for both persisted MessageHistory cards and live streaming messages.
 */
export const MessageDecorators = memo(function MessageDecorators({
  message,
  position,
  dark = false,
}: {
  message: ChatMessageItem;
  position: 'before-content' | 'after-content';
  dark?: boolean;
}) {
  const snapshot = useSyncExternalStore(
    extensionRuntime.registry.subscribe,
    extensionRuntime.registry.getSnapshot,
    extensionRuntime.registry.getSnapshot,
  );
  const matching = snapshot.messageDecorators.filter(
    (d) => d.position === position && (!d.match || safeMatch(d.match, message)),
  );
  if (matching.length === 0) return null;

  return (
    <div data-oa-msg-decorators={position} className="space-y-1.5">
      {matching.map((d) => (
        <DecoratorHost key={d.key} decorator={d} message={message} dark={dark} />
      ))}
    </div>
  );
});

function safeMatch(fn: (m: ChatMessageItem) => boolean, message: ChatMessageItem): boolean {
  try {
    return Boolean(fn(message));
  } catch {
    return false;
  }
}
