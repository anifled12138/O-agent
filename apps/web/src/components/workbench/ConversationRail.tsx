import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import type { ChatMessageItem } from '../../api';

export interface RailUserQuery {
  id: string;
  index: number;
  text: string;
  createdAt: string;
  timestampMs: number;
}

export interface RailSegment {
  kind: 'cluster' | 'single';
  id: string;
  title: string;
  subtitle: string;
  items: RailUserQuery[];
}

const RECENT_INDIVIDUAL_COUNT = 12;
const DIRECT_DISPLAY_THRESHOLD = 16;
const GAP_SPLIT_MS = 30 * 60 * 1000;
const MAX_CLUSTER_SIZE = 16;

function formatHHMM(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function formatSegmentSubtitle(items: RailUserQuery[]): string {
  const first = items[0];
  const last = items[items.length - 1];
  const d1 = new Date(first.createdAt);
  const d2 = new Date(last.createdAt);
  if (Number.isNaN(d1.getTime()) || Number.isNaN(d2.getTime())) {
    return `${items.length} turns`;
  }
  const weekdays = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  const dateLabel = `${d1.getMonth() + 1}月${d1.getDate()}日${weekdays[d1.getDay()]}`;
  const startClock = formatHHMM(first.createdAt);
  const endClock = formatHHMM(last.createdAt);
  const timeRange = startClock === endClock ? startClock : `${startClock} - ${endClock}`;
  return `${dateLabel}, ${timeRange} | ${items.length} turns`;
}

function compactQueryText(content: string): string {
  return content.replace(/\s+/g, ' ').trim() || '(附件或空消息)';
}

function buildClusterTitle(items: RailUserQuery[]): string {
  const first = items[0]?.text ?? '';
  return first.length > 56 ? `${first.slice(0, 56)}…` : first;
}

/**
 * Partition user queries into a compact vertical rail:
 * - Recent turns (latest 12, or all if <= 16): 1 user query = 1 individual dot
 * - Older turns: grouped into pill clusters by natural time gap (>30 min) or balanced chunks
 */
export function buildConversationRailSegments(messages: ChatMessageItem[]): RailSegment[] {
  const userQueries: RailUserQuery[] = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m.role !== 'user') continue;
    const ms = Date.parse(m.createdAt);
    userQueries.push({
      id: m.id,
      index: i,
      text: compactQueryText(m.content),
      createdAt: m.createdAt,
      timestampMs: Number.isNaN(ms) ? i : ms,
    });
  }
  if (userQueries.length <= 1) return [];

  if (userQueries.length <= DIRECT_DISPLAY_THRESHOLD) {
    return userQueries.map((item) => ({
      kind: 'single',
      id: item.id,
      title: item.text,
      subtitle: formatHHMM(item.createdAt),
      items: [item],
    }));
  }

  const splitAt = userQueries.length - RECENT_INDIVIDUAL_COUNT;
  const older = userQueries.slice(0, splitAt);
  const recent = userQueries.slice(splitAt);

  const rawGroups: RailUserQuery[][] = [];
  let current: RailUserQuery[] = [];
  for (const item of older) {
    const prev = current[current.length - 1];
    if (prev && item.timestampMs - prev.timestampMs > GAP_SPLIT_MS) {
      rawGroups.push(current);
      current = [item];
    } else {
      current.push(item);
    }
  }
  if (current.length > 0) rawGroups.push(current);

  const clusters: RailSegment[] = [];
  for (const group of rawGroups) {
    if (group.length <= MAX_CLUSTER_SIZE) {
      clusters.push({
        kind: 'cluster',
        id: `cluster:${group[0].id}`,
        title: buildClusterTitle(group),
        subtitle: formatSegmentSubtitle(group),
        items: group,
      });
    } else {
      const bucketCount = Math.ceil(group.length / MAX_CLUSTER_SIZE);
      const bucketSize = Math.ceil(group.length / bucketCount);
      for (let start = 0; start < group.length; start += bucketSize) {
        const slice = group.slice(start, start + bucketSize);
        clusters.push({
          kind: 'cluster',
          id: `cluster:${slice[0].id}`,
          title: buildClusterTitle(slice),
          subtitle: formatSegmentSubtitle(slice),
          items: slice,
        });
      }
    }
  }

  const recentSingles: RailSegment[] = recent.map((item) => ({
    kind: 'single',
    id: item.id,
    title: item.text,
    subtitle: formatHHMM(item.createdAt),
    items: [item],
  }));

  return [...clusters, ...recentSingles];
}

export const ConversationRail = memo(function ConversationRail({
  messages,
  scrollRef,
  onJumpToMessage,
}: {
  messages: ChatMessageItem[];
  scrollRef: RefObject<HTMLDivElement | null>;
  onJumpToMessage: (messageId: string) => void;
}) {
  const segments = useMemo(() => buildConversationRailSegments(messages), [messages]);
  const [activeMessageId, setActiveMessageId] = useState<string | null>(null);
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [hoverAnchorY, setHoverAnchorY] = useState<number>(0);
  const [popoverTop, setPopoverTop] = useState<number>(0);
  const navRef = useRef<HTMLElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const lastUserId = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === 'user') return messages[i].id;
    }
    return null;
  }, [messages]);

  useEffect(() => {
    const container = scrollRef.current;
    if (!container || segments.length === 0) return;

    let rafId = 0;
    const syncActive = () => {
      rafId = 0;
      const nodes = container.querySelectorAll<HTMLElement>('[data-user-query-id]');
      if (nodes.length === 0) {
        setActiveMessageId(lastUserId);
        return;
      }
      const containerRect = container.getBoundingClientRect();
      const anchorY = containerRect.top + Math.min(180, containerRect.height * 0.28);
      let candidate = nodes[0].dataset.userQueryId ?? null;
      for (const el of nodes) {
        const top = el.getBoundingClientRect().top;
        if (top <= anchorY) {
          candidate = el.dataset.userQueryId ?? candidate;
        } else {
          break;
        }
      }
      if (container.scrollHeight - container.scrollTop - container.clientHeight < 60 && lastUserId) {
        candidate = lastUserId;
      }
      setActiveMessageId(candidate);
    };

    const onScroll = () => {
      if (!rafId) rafId = window.requestAnimationFrame(syncActive);
    };

    syncActive();
    container.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      container.removeEventListener('scroll', onScroll);
      if (rafId) window.cancelAnimationFrame(rafId);
    };
  }, [scrollRef, segments.length, lastUserId, messages.length]);

  useEffect(() => {
    return () => {
      if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
    };
  }, []);

  const hoveredSegment = segments.find((seg) => seg.id === hoveredId) ?? null;

  // Align the floating popover vertically with the hovered dot while clamping inside the stage viewport
  useLayoutEffect(() => {
    if (!hoveredSegment || !navRef.current || !popoverRef.current) return;
    const navRect = navRef.current.getBoundingClientRect();
    const popHeight = popoverRef.current.offsetHeight;
    const hostRect =
      scrollRef.current?.getBoundingClientRect() ??
      ({ top: 12, bottom: window.innerHeight - 12 } as DOMRect);
    const margin = 12;
    let desiredTop = hoverAnchorY - popHeight / 2;
    const minTop = hostRect.top + margin - navRect.top;
    const maxTop = hostRect.bottom - margin - popHeight - navRect.top;
    if (maxTop >= minTop) {
      desiredTop = Math.max(minTop, Math.min(maxTop, desiredTop));
    } else {
      desiredTop = minTop;
    }
    setPopoverTop(desiredTop);
  }, [hoveredSegment, hoverAnchorY, scrollRef]);

  if (segments.length === 0) return null;

  const activeSegmentId =
    segments.find((seg) => seg.items.some((it) => it.id === (activeMessageId ?? lastUserId)))?.id ??
    segments[segments.length - 1]?.id;

  function openHover(id: string, targetEl?: HTMLElement | null) {
    if (closeTimerRef.current) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    if (targetEl && navRef.current) {
      const navRect = navRef.current.getBoundingClientRect();
      const btnRect = targetEl.getBoundingClientRect();
      setHoverAnchorY(btnRect.top + btnRect.height / 2 - navRect.top);
    }
    setHoveredId(id);
  }

  function scheduleClose() {
    if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
    closeTimerRef.current = setTimeout(() => {
      setHoveredId(null);
      closeTimerRef.current = null;
    }, 150);
  }

  return (
    <nav
      ref={navRef}
      aria-label="对话消息时间轴导航"
      className="hidden md:flex items-center absolute left-2.5 top-1/2 -translate-y-1/2 z-20 select-none"
      onMouseLeave={scheduleClose}
    >
      {/* Vertical dots & pill capsules */}
      <div className="flex flex-col items-center gap-1.5 py-2 px-1.5 rounded-full bg-white/75 dark:bg-zinc-900/75 backdrop-blur-xs">
        {segments.map((seg) => {
          const isActive = seg.id === activeSegmentId;
          const isHovered = seg.id === hoveredId;
          const isCluster = seg.kind === 'cluster';
          return (
            <button
              key={seg.id}
              type="button"
              aria-label={isCluster ? `${seg.title} (${seg.items.length} 条消息)` : seg.title}
              onMouseEnter={(e) => openHover(seg.id, e.currentTarget)}
              onFocus={(e) => openHover(seg.id, e.currentTarget)}
              onClick={() => {
                onJumpToMessage(seg.items[0].id);
                setHoveredId(null);
              }}
              className="group relative flex items-center justify-center w-3.5 py-0.5 cursor-pointer focus:outline-none"
            >
              <span
                className={`block rounded-full transition-all duration-150 ${
                  isCluster
                    ? isActive || isHovered
                      ? 'w-1.5 h-5 bg-zinc-700 dark:bg-zinc-200'
                      : 'w-1 h-4 bg-zinc-300 dark:bg-zinc-600 group-hover:bg-zinc-500 dark:group-hover:bg-zinc-400'
                    : isActive
                      ? 'w-2 h-2 bg-zinc-900 dark:bg-zinc-100 shadow-2xs'
                      : isHovered
                        ? 'w-2 h-2 bg-zinc-600 dark:bg-zinc-300'
                        : 'w-1.5 h-1.5 bg-zinc-300 dark:bg-zinc-600 group-hover:bg-zinc-500 dark:group-hover:bg-zinc-400'
                }`}
              />
            </button>
          );
        })}
      </div>

      {/* Floating Preview Card aligned to hovered dot Y with hover bridge */}
      {hoveredSegment && (
        <div
          ref={popoverRef}
          style={{ top: `${popoverTop}px` }}
          onMouseEnter={() => openHover(hoveredSegment.id)}
          onMouseLeave={scheduleClose}
          className="absolute left-full pl-2.5 z-30 transition-[top] duration-100 ease-out"
        >
          <div className="w-80 max-w-[min(22rem,calc(100vw-4rem))] rounded-2xl border border-zinc-200/90 dark:border-zinc-700/80 bg-white/95 dark:bg-[#18181d]/95 backdrop-blur-md shadow-xl p-3.5 text-left">
            {hoveredSegment.kind === 'cluster' ? (
              <div className="space-y-2.5">
                <div className="space-y-0.5">
                  <div className="text-[13px] font-semibold leading-snug text-zinc-900 dark:text-zinc-100 line-clamp-2">
                    {hoveredSegment.title}
                  </div>
                  <div className="text-[11px] text-zinc-400 dark:text-zinc-500 tabular-nums">
                    {hoveredSegment.subtitle}
                  </div>
                </div>
                <div className="max-h-64 overflow-y-auto space-y-0.5 pr-0.5">
                  {hoveredSegment.items.map((item) => {
                    const active = item.id === activeMessageId;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => {
                          onJumpToMessage(item.id);
                          setHoveredId(null);
                        }}
                        className={`w-full flex items-baseline gap-2.5 px-2 py-1.5 rounded-lg text-left text-xs transition ${
                          active
                            ? 'bg-zinc-100 dark:bg-zinc-800 text-zinc-950 dark:text-zinc-50 font-medium'
                            : 'text-zinc-700 dark:text-zinc-300 hover:bg-zinc-100/80 dark:hover:bg-zinc-800/70'
                        }`}
                      >
                        <span className="shrink-0 font-mono text-[11px] text-zinc-400 dark:text-zinc-500 tabular-nums">
                          {formatHHMM(item.createdAt)}
                        </span>
                        <span className="truncate">{item.text}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => {
                  onJumpToMessage(hoveredSegment.items[0].id);
                  setHoveredId(null);
                }}
                className="w-full flex items-baseline gap-2.5 text-left text-xs text-zinc-800 dark:text-zinc-200 hover:text-zinc-950 dark:hover:text-white transition"
              >
                <span className="shrink-0 font-mono text-[11px] text-zinc-400 dark:text-zinc-500 tabular-nums">
                  {hoveredSegment.subtitle}
                </span>
                <span className="line-clamp-2 leading-relaxed">{hoveredSegment.title}</span>
              </button>
            )}
          </div>
        </div>
      )}
    </nav>
  );
});
