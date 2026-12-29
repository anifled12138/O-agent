import { memo, useLayoutEffect, useRef, useState, type ComponentProps, type RefObject } from 'react';
import { ChatMessageCard } from '../ChatMessageCard';
import { MESSAGE_PAGE, messageWindow } from './renderWindow';

type CardProps = ComponentProps<typeof ChatMessageCard>;
type HistoryProps = Omit<CardProps, 'message' | 'isStreaming'> & {
  messages: CardProps['message'][];
  scrollRef: RefObject<HTMLDivElement | null>;
};

export const MessageHistory = memo(function MessageHistory({ messages, scrollRef, ...actions }: HistoryProps) {
  const [limit, setLimit] = useState(MESSAGE_PAGE);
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

  return (
    <>
      {hidden > 0 && (
        <button type="button" onClick={loadEarlier}
          className="block mx-auto rounded-lg px-3 py-2 text-xs text-indigo-600 hover:bg-indigo-500/10 dark:text-indigo-300">
          加载更早消息（还有 {hidden} 条）
        </button>
      )}
      {visible.map(message => <ChatMessageCard key={message.id} message={message} {...actions} />)}
    </>
  );
});
