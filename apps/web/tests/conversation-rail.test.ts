import { describe, expect, it } from 'vitest';
import type { ChatMessageItem } from '../src/api';
import { buildConversationRailSegments } from '../src/components/workbench/ConversationRail';

function makeUserMsg(index: number, iso: string, content: string): ChatMessageItem {
  return {
    id: `u_${index}`,
    sessionId: 'sess_1',
    role: 'user',
    content,
    toolCalls: [],
    createdAt: iso,
  };
}

function makeAssistantMsg(index: number, iso: string): ChatMessageItem {
  return {
    id: `a_${index}`,
    sessionId: 'sess_1',
    role: 'assistant',
    content: 'ok',
    toolCalls: [],
    createdAt: iso,
  };
}

describe('ConversationRail buildConversationRailSegments', () => {
  it('returns empty when 0 or 1 user query exists', () => {
    expect(buildConversationRailSegments([])).toEqual([]);
    expect(buildConversationRailSegments([makeUserMsg(0, '2026-12-29T10:00:00Z', 'hello')])).toEqual([]);
  });

  it('renders 1 dot per user query when user queries <= 16', () => {
    const msgs: ChatMessageItem[] = [];
    for (let i = 0; i < 10; i++) {
      const iso = new Date(Date.parse('2026-12-29T10:00:00Z') + i * 60_000).toISOString();
      msgs.push(makeUserMsg(i, iso, `query ${i}`), makeAssistantMsg(i, iso));
    }
    const segs = buildConversationRailSegments(msgs);
    expect(segs).toHaveLength(10);
    expect(segs.every((s) => s.kind === 'single')).toBe(true);
    expect(segs[0].id).toBe('u_0');
    expect(segs[9].id).toBe('u_9');
  });

  it('groups older queries into pill clusters while keeping latest 12 individual dots', () => {
    const msgs: ChatMessageItem[] = [];
    const base = Date.parse('2026-12-29T08:00:00Z');
    // 20 older queries across 2 time-separated sessions + 12 recent queries = 32 user queries
    for (let i = 0; i < 10; i++) {
      const iso = new Date(base + i * 60_000).toISOString();
      msgs.push(makeUserMsg(i, iso, `morning query ${i}`), makeAssistantMsg(i, iso));
    }
    for (let i = 10; i < 20; i++) {
      const iso = new Date(base + 3 * 3600_000 + (i - 10) * 60_000).toISOString();
      msgs.push(makeUserMsg(i, iso, `afternoon query ${i}`), makeAssistantMsg(i, iso));
    }
    for (let i = 20; i < 32; i++) {
      const iso = new Date(base + 4 * 3600_000 + (i - 20) * 60_000).toISOString();
      msgs.push(makeUserMsg(i, iso, `recent query ${i}`), makeAssistantMsg(i, iso));
    }

    const segs = buildConversationRailSegments(msgs);
    const clusters = segs.filter((s) => s.kind === 'cluster');
    const singles = segs.filter((s) => s.kind === 'single');
    expect(clusters).toHaveLength(2);
    expect(clusters[0].items).toHaveLength(10);
    expect(clusters[1].items).toHaveLength(10);
    expect(clusters[0].subtitle).not.toContain('·');
    expect(singles).toHaveLength(12);
    expect(singles[0].id).toBe('u_20');
    expect(singles[11].id).toBe('u_31');
  });
});
