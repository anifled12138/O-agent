import { createElement, createRef } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { GitDiffHunk } from '@harness/api-contracts';
import type { ChatMessageItem } from '../src/api';
import { MessageHistory } from '../src/components/workbench/MessageHistory';
import { DIFF_PAGE, MESSAGE_PAGE, diffWindow, messageWindow } from '../src/components/workbench/renderWindow';
import { appendMessage, mapRunStatusToSessionStatus } from '../src/state/sessionTimeline';

const messages: ChatMessageItem[] = Array.from({ length: 600 }, (_, index) => ({
  id: String(index),
  sessionId: 'long-session',
  role: index % 2 === 0 ? 'user' : 'assistant',
  content: 'message-' + index + '-end',
  createdAt: '2026-01-01T00:00:00Z',
  toolCalls: [],
}));

describe('progressive message rendering', () => {
  it('walks back to the first of 600 messages without gaps or duplicates', () => {
    expect(messageWindow([])).toEqual({ hidden: 0, visible: [] });
    let page = messageWindow(messages);
    expect(page.visible).toHaveLength(MESSAGE_PAGE);
    expect(page.visible.at(-1)).toBe(messages.at(-1));
    while (page.hidden > 0) {
      const next = messageWindow(messages, page.visible.length + MESSAGE_PAGE);
      expect(next.hidden).toBeLessThan(page.hidden);
      expect(next.visible.slice(-page.visible.length)).toEqual(page.visible);
      page = next;
    }
    expect(page.visible).toEqual(messages);
    expect(messageWindow(messages.slice(0, 5)).visible).toHaveLength(5);
  });

  it('mounts only the latest page of a 500-message history including markdown cards', () => {
    const html = renderToStaticMarkup(createElement(MessageHistory, {
      messages: messages.slice(0, 500), scrollRef: createRef<HTMLDivElement>(),
    }));
    expect(html.match(/message-\d+-end/g)).toHaveLength(MESSAGE_PAGE);
    expect(html).toContain('加载更早消息');
    expect(html).toContain('message-499-end');
    expect(html).not.toContain('message-0-end');
  });

  it('preserves message identity on replay and keeps pause and failure states explicit', () => {
    expect(appendMessage(messages, { ...messages[0] })).toBe(messages);
    const next = appendMessage(messages, { ...messages[0], id: 'new' });
    expect(next).toHaveLength(601);
    expect(messageWindow(next).visible.at(-1)?.id).toBe('new');
    expect(messages).toHaveLength(600);
    for (const status of ['budget_exhausted', 'interrupted', 'waiting_user', 'waiting_approval', 'waiting_async']) {
      expect(mapRunStatusToSessionStatus(status)).toBe(status);
    }
    expect(mapRunStatusToSessionStatus('failed')).toBe('error');
    expect(mapRunStatusToSessionStatus('completed')).toBe('idle');
  });
});

function hunk(id: string, count: number): GitDiffHunk {
  return {
    id, header: id, oldStart: 1, oldLines: 0, newStart: 1, newLines: count,
    lines: Array.from({ length: count }, (_, i) => ({ kind: 'add', content: String(i), newLine: i + 1 })),
  };
}

it('applies one diff budget across hunk boundaries and restores every line on expand', () => {
  const hunks = [hunk('a', 300), hunk('b', 700), hunk('c', 2)];
  const first = diffWindow(hunks);
  expect(first.total).toBe(1002);
  expect(first.visible.map(h => h.lines.length)).toEqual([300, 100]);
  expect(first.visible[0]).toBe(hunks[0]);
  expect(diffWindow(hunks, DIFF_PAGE * 2).hidden).toBe(202);
  expect(diffWindow(hunks, Infinity).visible).toEqual(hunks);
  expect(diffWindow([hunk('boundary', 400)]).hidden).toBe(0);
  expect(diffWindow([hunks[1]]).visible[0].lines).toHaveLength(DIFF_PAGE);
  expect(hunks[1].lines).toHaveLength(700);
});
