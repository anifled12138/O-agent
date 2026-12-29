import type { GitFileDiff } from '@harness/api-contracts';

export const MESSAGE_PAGE = 12;
export const DIFF_PAGE = 400;

export function messageWindow<T>(messages: readonly T[], limit = MESSAGE_PAGE) {
  const hidden = Math.max(0, messages.length - limit);
  return { hidden, visible: messages.slice(hidden) };
}

// Count across hunks so a single giant hunk cannot bypass the DOM budget.
export function diffWindow(hunks: GitFileDiff['hunks'], limit = DIFF_PAGE) {
  const visible: GitFileDiff['hunks'] = [];
  let total = 0;
  for (const hunk of hunks) {
    const remaining = limit - total;
    if (remaining > 0) {
      visible.push(hunk.lines.length <= remaining
        ? hunk
        : { ...hunk, lines: hunk.lines.slice(0, remaining) });
    }
    total += hunk.lines.length;
  }
  return { visible, total, hidden: Math.max(total - limit, 0) };
}
