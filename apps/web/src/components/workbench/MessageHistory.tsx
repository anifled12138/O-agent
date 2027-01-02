import { memo, useEffect, useLayoutEffect, useRef, useState, type ComponentProps, type RefObject } from 'react';
import { ChatMessageCard } from '../ChatMessageCard';
import { MESSAGE_PAGE, messageWindow } from './renderWindow';

type CardProps = ComponentProps<typeof ChatMessageCard>;
type HistoryProps = Omit<CardProps, 'message' | 'isStreaming'> & {
  messages: CardProps['message'][];
  scrollRef: RefObject<HTMLDivElement | null>;
  jumpTarget?: { id: string; nonce: number } | null;
};

export const MessageHistory = memo(function MessageHistory({ messages, scrollRef, jumpTarget, ...actions }: HistoryProps) {
  const [limit, setLimit] = useState(MESSAGE_PAGE);
  const [flashId, setFlashId] = useState<string | null>(null);
  const anchor = useRef<{ top: number; height: number } | null>(null);
  const { hidden, visible } = messageWindow(messages, limit);

  function loadEarlier() {
    const el = scrollRef.current;
    if (el) anchor.current = { top: el.scrollTop, height: el.scrollHeight };
    setLimit(count => count + MESSAGE_PAGE);
  }

  useLayoutEffect(() => {
    const el = scrollRef.current;
    const previous = anchor.current;
    if (el && previous) el.scrollTop = previous.top + el.scrollHeight - previous.height;
    anchor.current = null;
  }, [limit, scrollRef]);

  useEffect(() => {
    if (!jumpTarget) return;
    const idx = messages.findIndex((m) => m.id === jumpTarget.id);
    if (idx < 0) return;
    const neededFromEnd = messages.length - idx;
    if (neededFromEnd > limit) {
      setLimit(neededFromEnd + 10);
      return;
    }
    const container = scrollRef.current;
    const target = container?.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(jumpTarget.id)}"]`);
    if (target) {
      target.scrollIntoView({ behavior: 'smooth', block: 'start' });
      setFlashId(jumpTarget.id);
      const t = setTimeout(() => setFlashId((cur) => (cur === jumpTarget.id ? null : cur)), 1400);
      return () => clearTimeout(t);
    }
  }, [jumpTarget, limit, messages, scrollRef]);

  return (
    <>
      {hidden > 0 && (
        <button type="button" onClick={loadEarlier}
          className="block mx-auto rounded-lg px-3 py-1.5 text-xs text-zinc-500 hover:text-zinc-900 hover:bg-zinc-100 dark:text-zinc-400 dark:hover:text-zinc-100 dark:hover:bg-zinc-800/80 transition">
          加载更早消息 ({hidden})
        </button>
      )}
      {visible.map((message) => (
        <div
          key={message.id}
          data-message-id={message.id}
          data-user-query-id={message.role === 'user' ? message.id : undefined}
          className={`scroll-mt-6 rounded-2xl transition-shadow duration-300 ${
            flashId === message.id ? 'ring-2 ring-zinc-400/70 dark:ring-zinc-500/70' : ''
          }`}
        >
          <ChatMessageCard message={message} {...actions} {...(message.intermediate ? { onFork: undefined, onSaveNote: undefined } : {})} />
        </div>
      ))}
    </>
  );
});
